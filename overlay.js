// This file is part of g0v/OpenTransLive.
// Licensed under the GNU AGPL v3.0
// See LICENSE for details.
//
// Floating, auto-scrolling translation log on youtube.com. A line shows once the
// player reaches it (player.getCurrentTime() + stream_start_time, as in
// templates/yt.html). With a subtitle URL set in the popup, the log shows that
// URL's text instead, polled every 2 s.
// Runs in the page's MAIN world so it can call #movie_player.getCurrentTime().
(() => {
  // A reloaded extension re-injects this file into open tabs (net.js
  // onInstalled); the MAIN-world copy from before the reload is still alive
  // but its bridge is dead, so tear it down first.
  window.__otlOverlayStop?.();
  let dead = false;
  // Settings come from the options page via settings_bridge.js (isolated
  // world -> postMessage), since the MAIN world cannot read chrome.storage.
  // Defaults match the old hardcoded values until the first message arrives.
  let SERVER = 'http://localhost:5000';
  const TRANSLATION_GAP = '⋯';  // a committed line whose translation failed, as in yt.html
  let LANG = '';          // '' = first translated language the server sends
  // Measured: commits arrive as the player's segment end is reached, so no delay is needed by default.
  // Raise OFFSET (options page) if text runs ahead of speech (yt.html defaults to 2, which holds partials back 2 s).
  let OFFSET_SECS = 0;
  let SHOW_LOG = true;
  let SAVED_URL = '';     // subtitle URL from the popup, also while local is selected
  let VIEWER = false;     // view-only edition: no source switch, hidden until a video has subtitles
  let VIEW_URL = '';      // '' = use SERVER; else <origin>/txt/<room>, or a bare origin for the current video
  // True while this tab's own audio is being tab-captured: what is heard is
  // what is playing, so lines show on arrival (ordered by epoch) instead of
  // waiting for a wall-clock-derived position that pause/seek/ads skew.
  let CAPTURE_LIVE = false;
  const STALE_MS = 40000;   // server heartbeats well inside this

  function applySettings(s) {
    VIEWER = s.viewer === true;
    if (typeof s.showLog === 'boolean') SHOW_LOG = s.showLog;
    if (typeof s.server === 'string' && s.server.trim()) {
      const srv = s.server.trim().replace(/\/+$/, '');
      SAVED_URL = s.viewUrl || '';
      const view = s.viewOn ? SAVED_URL : '';
      if (srv && (srv !== SERVER || view !== VIEW_URL)) {
        SERVER = srv;
        VIEW_URL = view;
        if (state) {
          state.stream?.close();
          state = null;
          switchVideo();
        }
      }
    }
    renderSource();
    if (typeof s.lang === 'string') LANG = s.lang;
    if (Number.isFinite(Number(s.offsetSecs))) OFFSET_SECS = Number(s.offsetSecs);
    if (VIEWER) switchVideo();   // turned on or off from the toolbar
  }
  // Network layer: page-world requests to http://localhost are blocked by
  // Chrome's Local/Private Network Access checks, so every request goes
  // through settings_bridge.js -> net.js (see there). netFetch
  // resolves {ok, status, body}; NetStream mimics the EventSource surface
  // used below (addEventListener / onerror / close).
  let netSeq = 0;
  const netPending = new Map();
  const netStreams = new Map();
  class NetStream {
    constructor(url) {
      this._id = ++netSeq;
      this._listeners = {};
      this.onerror = null;
      netStreams.set(this._id, this);
      window.postMessage({ type: 'OTL_STREAM_OPEN', streamId: this._id, url }, location.origin);
    }
    addEventListener(name, fn) {
      (this._listeners[name] ??= []).push(fn);
    }
    _dispatch(name, data) {
      (this._listeners[name] || []).forEach(fn => { try { fn({ data }); } catch {} });
    }
    _fail() { try { this.onerror?.(); } catch {} }
    close() {
      if (netStreams.delete(this._id)) {
        window.postMessage({ type: 'OTL_STREAM_CLOSE', streamId: this._id }, location.origin);
      }
    }
  }
  function netFetch(url, { method = 'GET', headers = {}, body = null } = {}) {
    const reqId = ++netSeq;
    return new Promise((resolve, reject) => {
      netPending.set(reqId, { resolve, reject });
      setTimeout(() => {
        if (netPending.delete(reqId)) reject(new Error('net timeout'));
      }, 15000);
      window.postMessage({ type: 'OTL_NET_FETCH', reqId, url, method, headers, body }, location.origin);
    });
  }
  async function netJson(url, opts) {
    const r = await netFetch(url, opts);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return JSON.parse(r.body);
  }

  addEventListener('message', e => {
    if (dead) return;
    // No e.source === window check: MAIN and isolated worlds have different
    // window wrappers, so cross-world postMessage sources never compare
    // equal. Origin + payload shape checks are the filter here.
    if (e.origin !== location.origin || !e.data || typeof e.data !== 'object') return;
    const d = e.data;
    if (d.type === 'OTL_SETTINGS' && d.settings) {
      applySettings(d.settings);
    } else if (d.type === 'OTL_CAPTURE') {
      CAPTURE_LIVE = !!d.live;
    } else if (d.type === 'OTL_NET_FETCH_RESULT') {
      const p = netPending.get(d.reqId);
      if (!p) return;
      netPending.delete(d.reqId);
      if (d.error) p.reject(new Error(d.error));
      else p.resolve({ ok: d.ok, status: d.status, body: d.body });
    } else if (d.type === 'OTL_STREAM_EVENT') {
      netStreams.get(d.streamId)?._dispatch(d.event, d.data);
    } else if (d.type === 'OTL_STREAM_END') {
      const s = netStreams.get(d.streamId);
      if (s) {
        netStreams.delete(d.streamId);
        s._fail();
      }
    }
  });

  let state = null;         // per video: {id, startTime, segments, partial, stream}

  // Floating transcript log: drag the title bar, resize from the corner, "–" collapses.
  // Auto-scrolls unless you have scrolled up to read; scroll back to the bottom to resume.
  const LOG_KEY = 'otlOverlayLog';
  const saved = JSON.parse(localStorage.getItem(LOG_KEY) || '{}');
  const panel = document.createElement('div');
  panel.style.cssText = 'position:fixed;z-index:2147483000;display:none;flex-direction:column;'
    + `left:${Math.min(saved.left ?? 20, innerWidth - 120)}px;top:${Math.min(saved.top ?? 80, innerHeight - 40)}px;`
    + `width:${saved.width ?? 380}px;height:${saved.height >= 120 ? saved.height : 420}px;`
    + 'min-width:200px;min-height:32px;resize:both;overflow:hidden;border-radius:8px;'
    + 'background:rgba(15,15,15,.88);color:#fff;font:14px/1.45 sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.5);';
  const bar = document.createElement('div');
  bar.style.cssText = 'display:flex;align-items:center;gap:8px;padding:4px 8px;cursor:move;user-select:none;'
    + 'background:rgba(255,255,255,.08);font-size:12px;flex:none;';
  const title = document.createElement('span');
  title.textContent = '翻譯紀錄';
  title.style.flex = '1';
  const fold = document.createElement('button');
  fold.type = 'button';
  fold.style.cssText = 'all:unset;cursor:pointer;padding:0 6px;font-size:16px;';
  // Server status for viewers: is it transcribing, and how far behind the speech.
  const statusEl = document.createElement('span');
  statusEl.style.cssText = 'opacity:.75;white-space:nowrap;font-variant-numeric:tabular-nums;';
  // Shows which source is selected; click to switch.
  const sourceEl = document.createElement('span');
  sourceEl.style.cssText = 'display:flex;flex:none;border:1px solid #8ab4f8;border-radius:4px;overflow:hidden;';
  const sourceBtns = [['本地', false], ['網址', true]].map(([label, useUrl]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.addEventListener('click', () => {
      if (useUrl && !SAVED_URL) { statusEl.textContent = '請先點工具列圖示貼上網址'; return; }
      window.postMessage({ type: 'OTL_SET_SOURCE', viewOn: useUrl }, location.origin);
    });
    return b;
  });
  sourceEl.append(...sourceBtns);
  function renderSource() {
    sourceEl.style.display = VIEWER ? 'none' : 'flex';
    sourceBtns.forEach((b, i) => {
      const on = !!VIEW_URL === !!i;
      b.setAttribute('aria-pressed', on);
      b.style.cssText = 'all:unset;cursor:pointer;padding:0 6px;white-space:nowrap;'
        + (on ? 'background:#8ab4f8;color:#000;font-weight:600;' : 'color:#8ab4f8;');
    });
    sourceBtns[0].title = SERVER;
    sourceBtns[1].title = SAVED_URL || '尚未設定網址';
  }
  renderSource();
  bar.append(title, statusEl, sourceEl, fold);
  const logEl = document.createElement('div');
  logEl.style.cssText = 'flex:1;overflow-y:auto;overflow-anchor:none;padding:6px 10px;';
  // Older-page affordance at the top of the log; row sync keeps it first.
  const loadMoreBtn = document.createElement('button');
  loadMoreBtn.type = 'button';
  loadMoreBtn.textContent = '↑ 載入更早紀錄';
  loadMoreBtn.style.cssText = 'all:unset;display:none;cursor:pointer;width:100%;text-align:center;'
    + 'color:#8ab4f8;font-size:12px;padding:2px 0 8px;';
  loadMoreBtn.addEventListener('click', () => loadOlder());
  logEl.append(loadMoreBtn);
  // Shown while reading history and new lines arrive beyond the window.
  const newBtn = document.createElement('button');
  newBtn.type = 'button';
  newBtn.textContent = '最新翻譯 ↓';
  newBtn.style.cssText = 'all:unset;position:absolute;right:10px;bottom:10px;z-index:2;display:none;'
    + 'cursor:pointer;padding:4px 10px;border-radius:12px;background:rgba(138,180,248,.9);color:#000;font-size:12px;';
  newBtn.addEventListener('click', () => jumpLatest());
  panel.append(bar, logEl, newBtn);

  // A hidden or bar-only panel measures ~0-32 px; never keep that as the
  // expanded height, or "+" would reopen to just the bar.
  const MIN_OPEN_H = 120;
  const openHeight = h => (h >= MIN_OPEN_H ? h : saved.height >= MIN_OPEN_H ? saved.height : 420);
  const savePanel = () => localStorage.setItem(LOG_KEY, JSON.stringify({
    left: parseFloat(panel.style.left), top: parseFloat(panel.style.top), collapsed: !!saved.collapsed,
    width: panel.offsetWidth, height: saved.collapsed ? openHeight(0) : openHeight(panel.offsetHeight),
  }));
  const setCollapsed = c => {
    if (!c && saved.collapsed) panel.style.height = `${openHeight(0)}px`;
    if (c && !saved.collapsed) saved.height = openHeight(panel.offsetHeight);
    saved.collapsed = c;
    logEl.style.display = c ? 'none' : '';
    panel.style.resize = c ? 'none' : 'both';
    if (c) panel.style.height = 'auto';
    fold.textContent = c ? '+' : '–';
  };
  setCollapsed(!!saved.collapsed);
  fold.addEventListener('click', () => { setCollapsed(!saved.collapsed); savePanel(); });
  bar.addEventListener('pointerdown', e => {
    if (e.target.closest('button')) return;
    const dx = e.clientX - panel.offsetLeft, dy = e.clientY - panel.offsetTop;
    const move = ev => {
      panel.style.left = `${Math.max(0, Math.min(innerWidth - 60, ev.clientX - dx))}px`;
      panel.style.top = `${Math.max(0, Math.min(innerHeight - 30, ev.clientY - dy))}px`;
    };
    const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); savePanel(); };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
  });
  new ResizeObserver(() => { if (!saved.collapsed) savePanel(); }).observe(panel);

  // Position-space helpers: segments from the new feed timeline carry
  // position_start/position_end (media seconds); legacy segments fall back
  // to start_time - startTime when the origin is known, else no position.
  function effPosStart(seg) {
    if (!seg) return null;
    if (CAPTURE_LIVE) {
      const st = Number(seg.start_time);
      return Number.isFinite(st) ? st : null;
    }
    if (typeof seg.position_start === 'number' && Number.isFinite(seg.position_start)) {
      return seg.position_start;
    }
    if (state && state.startTime != null && seg.start_time != null && seg.start_time !== '') {
      const st = Number(seg.start_time);
      if (Number.isFinite(st)) return st - state.startTime;
    }
    return null;
  }

  // Other servers are view only (live_server/app/tunnel_guard.py): nothing to steer there.
  const isLocal = () => /^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(SERVER);

  function maybeRequestFeedSeek(s, targetPos) {
    if (!s || s !== state || !isLocal()) return;
    const target = Number(targetPos);
    if (!Number.isFinite(target)) return;
    // Register a priority point on every jump (see yt.html): the region may
    // be covered but still waiting in the translation backlog.
    const nowMs = Date.now();
    if (nowMs - (s.lastFeedSeekMs || 0) < 5000) return;
    if (s.lastFeedSeekPos != null && Math.abs(target - s.lastFeedSeekPos) < 5) return;
    s.lastFeedSeekMs = nowMs;
    s.lastFeedSeekPos = target;
    netFetch(`${SERVER}/api/session/${encodeURIComponent(s.id)}/feed/seek`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-OpenTransLive-Client': '1' },
      body: JSON.stringify({ position: target }),
    }).then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); }).catch(() => {});
  }

  const clock = t => new Date(t * 1000).toLocaleTimeString('zh-TW', { hour12: false });
  const posClock = sec => {
    const s = Math.max(0, Math.floor(sec || 0));
    const pad = n => String(n).padStart(2, '0');
    return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
  };
  function logLine(seg, isPartial) {
    const row = document.createElement('div');
    row.style.cssText = 'margin:0 0 8px;' + (isPartial ? 'opacity:.6;' : '');
    const time = document.createElement('span');
    time.style.cssText = 'color:#8ab4f8;font-size:11px;margin-right:6px;';
    time.textContent = Number.isFinite(seg.position_start) ? posClock(seg.position_start) : clock(seg.start_time);
    const zh = document.createElement('span');
    zh.textContent = textFor(seg) || TRANSLATION_GAP;
    const src = document.createElement('div');
    src.style.cssText = 'color:#aaa;font-size:12px;';
    src.textContent = seg.result?.corrected || seg.text || '';
    row.append(time, zh, src);
    return row;
  }

  // Incremental, windowed log rendering. The DOM never holds more than
  // LOG_MAX_ROWS rows: initially the newest LOG_PAGE lines, older pages load
  // on scroll-to-top or via the load-more button, and rows only enter/leave
  // the DOM when the window actually changes (segments stay in memory).
  const LOG_PAGE = 40;
  const LOG_MAX_ROWS = 160;
  let logRows = new Map();   // start_time -> {el, seg}
  let logOrder = [];         // start_times currently in the DOM, in order
  let followTail = true;     // true = stick to the newest lines
  let winStart = null;       // anchored window (start_time, inclusive) when not following
  let winEnd = null;
  let lastLines = [];        // lines as of the last sync (scroll/load handlers read this)
  let lastPos = NaN;
  let partialRow = null;
  let partialSeg = null;

  function resetLog() {
    logRows = new Map();
    logOrder = [];
    followTail = true;
    winStart = winEnd = null;
    lastLines = [];
    lastPos = NaN;
    partialRow = null;
    partialSeg = null;
    logEl.replaceChildren(loadMoreBtn);
    loadMoreBtn.style.display = 'none';
    newBtn.style.display = 'none';
  }

  function logWindow(lines) {
    if (followTail || winStart == null) {
      return { startIdx: Math.max(0, lines.length - LOG_PAGE), endIdx: lines.length };
    }
    let startIdx = lines.findIndex(x => x.start_time === winStart);
    let endIdx = winEnd == null ? lines.length
      : lines.findIndex(x => x.start_time === winEnd) + 1;
    if (startIdx < 0 || endIdx < startIdx) {
      // Anchors fell out of the filtered lines (e.g. after a seek back).
      return { startIdx: Math.max(0, lines.length - LOG_PAGE), endIdx: lines.length };
    }
    if (endIdx - startIdx > LOG_MAX_ROWS) startIdx = endIdx - LOG_MAX_ROWS;
    return { startIdx, endIdx };
  }

  function syncLog(nowPos) {
    if (!state) return;
    lastPos = nowPos;
    // Lines up to the player's position, so rewinding a live stream doesn't show what's ahead.
    // Sort by media position: batch segments arrive out of order (epoch
    // order is not position order).
    const lines = state.segments.filter(x => {
      const eff = effPosStart(x);
      return eff !== null && eff + OFFSET_SECS <= nowPos;
    }).sort((a, b) => {
      const ea = effPosStart(a) ?? -Infinity;
      const eb = effPosStart(b) ?? -Infinity;
      if (ea !== eb) return ea - eb;
      const ta = Number.isFinite(Number(a.start_time)) ? Number(a.start_time) : -Infinity;
      const tb = Number.isFinite(Number(b.start_time)) ? Number(b.start_time) : -Infinity;
      return ta - tb;
    });
    lastLines = lines;
    const { startIdx, endIdx } = logWindow(lines);
    const desired = lines.slice(startIdx, endIdx);
    const desiredStarts = new Set(desired.map(x => x.start_time));
    for (const st of logOrder) {
      if (!desiredStarts.has(st)) {
        logRows.get(st)?.el.remove();
        logRows.delete(st);
      }
    }
    logOrder = desired.map(x => x.start_time);
    // Walk backwards so each inserted/moved row lands before its successor.
    let ref = partialRow;
    for (let i = desired.length - 1; i >= 0; i--) {
      const seg = desired[i];
      const st = seg.start_time;
      let entry = logRows.get(st);
      if (!entry) {
        const el = logLine(seg, false);
        entry = { el, seg };
        logRows.set(st, entry);
      } else if (entry.seg !== seg) {
        const el = logLine(seg, false);
        entry.el.replaceWith(el);
        entry.el = el;
        entry.seg = seg;
      }
      if (entry.el.parentElement !== logEl || entry.el.nextSibling !== ref) {
        logEl.insertBefore(entry.el, ref);
      }
      ref = entry.el;
    }
    const partialEff = state.partial ? effPosStart(state.partial) : null;
    const p = followTail && state.partial && partialEff !== null
      && partialEff + OFFSET_SECS <= nowPos ? state.partial : null;
    if (p) {
      if (!partialRow || partialSeg !== p) {
        const el = logLine(p, true);
        if (partialRow) partialRow.replaceWith(el); else logEl.appendChild(el);
        partialRow = el;
        partialSeg = p;
      }
      partialRow.style.display = '';
      if (logEl.lastElementChild !== partialRow) logEl.appendChild(partialRow);
    } else {
      if (partialRow) partialRow.style.display = 'none';
      partialSeg = null;
    }
    loadMoreBtn.style.display = startIdx > 0 ? '' : 'none';
    newBtn.style.display = !followTail && endIdx < lines.length ? '' : 'none';
    if (followTail) logEl.scrollTop = logEl.scrollHeight;
  }

  function renderLog(nowPos) {
    syncLog(nowPos);
  }

  function anchorCurrentWindow() {
    if (!logOrder.length) return;
    winStart = logOrder[0];
    winEnd = logOrder[logOrder.length - 1];
  }

  function loadOlder() {
    if (!state || !logOrder.length || !lastLines.length) return;
    const firstIdx = lastLines.findIndex(x => x.start_time === logOrder[0]);
    if (firstIdx <= 0) return;
    const lastIdx = lastLines.findIndex(x => x.start_time === logOrder[logOrder.length - 1]);
    let newEnd = lastIdx >= 0 ? lastIdx + 1 : firstIdx + logOrder.length;
    const newStart = Math.max(0, firstIdx - LOG_PAGE);
    if (newEnd - newStart > LOG_MAX_ROWS) newEnd = newStart + LOG_MAX_ROWS;
    winStart = lastLines[newStart].start_time;
    winEnd = lastLines[newEnd - 1].start_time;
    followTail = false;
    const h0 = logEl.scrollHeight;
    const t0 = logEl.scrollTop;
    syncLog(lastPos);
    logEl.scrollTop = t0 + (logEl.scrollHeight - h0);
  }

  function jumpLatest() {
    followTail = true;
    winStart = winEnd = null;
    syncLog(lastPos);
    logEl.scrollTop = logEl.scrollHeight;
  }

  let scrollBusy = false;
  logEl.addEventListener('scroll', () => {
    if (scrollBusy) return;
    const atBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 40;
    if (atBottom) {
      if (!followTail) {
        followTail = true;
        winStart = winEnd = null;
        syncLog(lastPos);
      }
      return;
    }
    if (followTail) {
      anchorCurrentWindow();
      followTail = false;
    }
    if (logEl.scrollTop < 48 && logOrder.length && lastLines.length) {
      const idx = lastLines.findIndex(x => x.start_time === logOrder[0]);
      if (idx > 0) {
        scrollBusy = true;
        loadOlder();
        requestAnimationFrame(() => { scrollBusy = false; });
      }
    }
  }, { passive: true });

  const videoId = () => (location.pathname === '/watch' && new URLSearchParams(location.search).get('v'))
    || (location.pathname.match(/^\/live\/([\w-]{11})/) || [])[1] || null;

  function textFor(seg) {
    const tr = seg.result?.translated || {};
    const lang = LANG || Object.keys(tr)[0];
    return (lang && tr[lang]) || '';
  }

  function upsert(seg) {
    state.ver++;
    const list = state.segments;
    const i = list.findIndex(s => s.start_time === seg.start_time);
    if (i === -1) { list.push(seg); list.sort((a, b) => a.start_time - b.start_time); } else list[i] = seg;
    // ponytail: the log keeps the last 2000 lines; full history is in the panel's SRT export.
    if (list.length > 2000) list.splice(0, list.length - 2000);
  }

  function fetchHistory(s, nowEpoch, nowPos) {
    if (!s || s !== state || s.fetchInFlight) return;
    let epochTarget = Number(nowEpoch);
    const posTarget = nowPos == null ? NaN : Number(nowPos);
    if (!Number.isFinite(epochTarget) && Number.isFinite(posTarget)) epochTarget = posTarget;
    if (!Number.isFinite(epochTarget) && !Number.isFinite(posTarget)) return;
    const wallNow = Date.now();
    if (s.lastFetchAt && wallNow - s.lastFetchAt < 5000) return;
    s.fetchInFlight = true;
    s.lastFetchAt = wallNow;
    const posParams = Number.isFinite(posTarget)
      ? `&pos_from=${posTarget - 240}&pos_to=${posTarget + 90}` : '';
    netJson(`${SERVER}/api/session/${encodeURIComponent(s.id)}/segments?from=${epochTarget - 240}&to=${epochTarget + 90}&limit=300${posParams}`)
      .then(d => {
        if (s !== state) return;
        (d?.segments || []).forEach(upsert);
      })
      .catch(err => console.warn('[overlay] segments', err))
      .finally(() => { s.fetchInFlight = false; });
  }

  const STT_LABEL = { transcribing: '轉錄中', idle: '待機 (沒有收到音訊)', offline: '未在轉錄' };
  let clockOffset = null;   // server clock minus ours (ms), from GET /api/time
  async function measureClock() {
    let best = null;
    for (let i = 0; i < 3; i += 1) {
      try {
        const sent = Date.now();
        const { t } = await netJson(`${SERVER}/api/time`);
        const rtt = Date.now() - sent;
        if (Number.isFinite(t) && (!best || rtt < best.rtt)) best = { rtt, offset: t - (sent + rtt / 2) };
      } catch { /* latency stays hidden */ }
    }
    if (best) clockOffset = best.offset;
  }

  function showStatus(s, stt) {
    if (s !== state) return;
    if (stt) s.stt = stt;
    const parts = [s.connected ? STT_LABEL[s.stt] || '已連線' : '連線中…'];
    if (s.latencySecs != null && s.stt === 'transcribing') parts.push(`延遲約 ${s.latencySecs} 秒`);
    statusEl.textContent = parts.join(' · ');
  }

  // Every commit: show its delay since the speech and report it as shown (t4,
  // see app/latency.py). Position-gated lines may appear a little later.
  function noteUpdate(s, d) {
    s.connected = true;
    const t = d.timing;
    if (t && !d.partial && clockOffset !== null) {
      const now = Date.now() + clockOffset;
      const from = Number.isFinite(t.t0) ? t.t0 : t.t1;
      if (Number.isFinite(from)) s.latencySecs = ((now - from) / 1000).toFixed(1);
      if (Number.isFinite(d.start_time)) {
        netFetch(`${SERVER}/api/session/${encodeURIComponent(s.id)}/display-latency`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ start_time: d.start_time, shown_ms: Math.round(now) }),
        }).catch(() => {});
      }
    }
    showStatus(s, 'transcribing');
  }

  function connect(s) {
    if (s !== state) return;
    const es = s.stream = new NetStream(`${SERVER}/api/session/${encodeURIComponent(s.id)}/stream?snapshot=1`);
    let last = Date.now();
    const on = (name, fn) => es.addEventListener(name, e => {
      last = Date.now();
      try { fn(JSON.parse(e.data)); } catch (err) { console.warn('[overlay]', name, err); }
    });
    if (clockOffset === null) measureClock();
    on('heartbeat', d => { s.connected = true; showStatus(s, d?.stt); });
    on('transcription_update', d => {
      s.ver++;
      if (d.partial) s.partial = d;
      else { s.partial = null; upsert(d); }
      noteUpdate(s, d);
    });
    on('segment_updated', d => {
      if (!d?.segment) return;
      upsert(d.segment);
      const closes = d.segment.closes_through;
      if (closes != null && s.partial && s.partial.start_time <= closes) s.partial = null;
    });
    on('segment_deleted', d => {
      s.ver++;
      s.segments = s.segments.filter(x => x.start_time !== d?.start_time);
    });
    on('segment_snapshot', d => {
      (d?.segments || []).forEach(upsert);
      s.partial = (d?.partial && typeof d.partial === 'object') ? d.partial : null;
      s.ver++;
    });
    const retry = () => {
      s.connected = false;
      showStatus(s);
      clearInterval(watchdog);
      es.close();
      if (s === state) setTimeout(() => connect(s), 3000);
    };
    // Snapshot on every connect resyncs state, so a plain reconnect is enough.
    es.onerror = retry;
    const watchdog = setInterval(() => { if (Date.now() - last > STALE_MS) retry(); }, 5000);
  }

  async function loadStartTime(s) {
    while (s === state && s.startTime == null) {
      try {
        const d = await netJson(`${SERVER}/api/session/${encodeURIComponent(s.id)}/start_time`);
        s.startTime = d.stream_start_time;
      } catch (err) { console.warn('[overlay] start_time', err); }
      if (s.startTime == null) await new Promise(r => setTimeout(r, 30000));
    }
  }

  function switchVideo() {
    const id = VIEWER && !SHOW_LOG ? null : videoId();   // off = no connection either
    if (state?.id === id) return;
    state?.stream?.close();
    state = id ? {
      id, startTime: null, segments: [], partial: null, stream: null, ver: 0,
      prevNow: null, prevWallMs: null, lastFetchAt: 0, fetchInFlight: false,
      lastPubPos: null, lastPubWallMs: 0, lastPubPlaying: null, lastPubRate: null,
      lastFeedSeekMs: 0, lastFeedSeekPos: null,
    } : null;
    resetLog();
    panel.style.display = 'none';
    if (state && VIEW_URL) pollView(state);
    else if (state) { connect(state); loadStartTime(state); }
  }

  // Subtitle URL mode: /txt is plain text, newest block first, translation
  // line then source line. Polled because Cloudflare quick tunnels buffer SSE.
  async function pollView(s) {
    const url = /\/txt\//.test(VIEW_URL) ? VIEW_URL : `${VIEW_URL}/txt/${encodeURIComponent(s.id)}`;
    statusEl.textContent = '連線中…';
    while (s === state) {
      let status = '已連線';
      try {
        const r = await netFetch(url);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        s.viewText = r.body.trim();
      } catch (err) {
        status = `網址連不到 (${err.message})`;
      }
      if (s !== state) return;
      statusEl.textContent = status;
      await new Promise(r => setTimeout(r, 2000));
    }
  }

  function renderView() {
    const changed = state.viewText !== undefined && state.viewText !== state.viewShown;
    // Scrolled up to read: leave the rows alone until back at the bottom.
    if (!followTail) { newBtn.style.display = changed ? '' : 'none'; return; }
    if (changed) {
      state.viewShown = state.viewText;
      logEl.replaceChildren(loadMoreBtn, ...state.viewText.split(/\r?\n\r?\n/).reverse().map(block => {
        const [zh, ...rest] = block.split(/\r?\n/);
        const row = document.createElement('div');
        row.style.cssText = 'margin:0 0 8px;';
        const src = document.createElement('div');
        src.style.cssText = 'color:#aaa;font-size:12px;';
        src.textContent = rest.join('\n');
        row.append(zh, src);
        return row;
      }));
    }
    logEl.scrollTop = logEl.scrollHeight;
  }

  function render() {
    const player = document.getElementById('movie_player');
    // Segments carrying media positions render even before the origin
    // (stream_start_time) is known; epoch-only segments still need it.
    const hasPositionSegs = !!state && state.segments.some(s => Number.isFinite(s.position_start));
    // Fullscreen hides everything outside the fullscreen element, so the log moves in with it.
    const host = document.fullscreenElement || document.body;
    if (VIEWER && !state?.segments.length && !state?.partial) { panel.style.display = 'none'; return; }
    if (state && VIEW_URL) {
      title.textContent = '翻譯紀錄';
      if (panel.parentElement !== host) host.appendChild(panel);
      panel.style.display = SHOW_LOG ? 'flex' : 'none';
      renderView();
      return;
    }
    if (!state || (state.startTime == null && !hasPositionSegs && !CAPTURE_LIVE) || typeof player?.getCurrentTime !== 'function') {
      // On a video page with nothing from the backend yet, keep the log
      // visible with a hint instead of hiding it, so the overlay is findable.
      const idle = !!state && SHOW_LOG;
      if (idle && panel.parentElement !== host) host.appendChild(panel);
      title.textContent = idle ? '翻譯紀錄 · 尚無字幕,點工具列按鈕傳送此影片' : '翻譯紀錄';
      panel.style.display = idle ? 'flex' : 'none';
      return;
    }
    title.textContent = '翻譯紀錄';
    if (panel.parentElement !== host) host.appendChild(panel);
    panel.style.display = SHOW_LOG ? 'flex' : 'none';
    const posNow = Number(player.getCurrentTime());
    const now = Number.isFinite(posNow) && state.startTime != null ? posNow + state.startTime : NaN;
    const wallNow = Date.now();
    if (state.prevPos != null && state.prevWallMs != null && Number.isFinite(posNow)) {
      const wallDelta = Math.max(0, (wallNow - state.prevWallMs) / 1000);
      // Seek handling is for position-synced feeds; tab capture hears the seek itself.
      if (!CAPTURE_LIVE && Math.abs(posNow - state.prevPos) > 2.5 + wallDelta * 2) {
        fetchHistory(state, Number.isFinite(now) ? now : posNow, posNow);
        maybeRequestFeedSeek(state, posNow);
      }
    }
    state.prevPos = posNow;
    state.prevWallMs = wallNow;
    // Tab capture: no position gate (effPosStart is the epoch there).
    const gatePos = CAPTURE_LIVE ? Infinity : posNow;
    renderLog(gatePos);
  }

  function publishPlayhead() {
    if (!state || state.startTime == null || !isLocal()) return;
    const player = document.getElementById('movie_player');
    if (!player || typeof player.getCurrentTime !== 'function') return;
    let pos;
    try { pos = player.getCurrentTime(); } catch { return; }
    if (typeof pos !== 'number' || !Number.isFinite(pos)) return;
    let rate = 1;
    try {
      rate = (typeof player.getPlaybackRate === 'function' ? player.getPlaybackRate() : 1) || 1;
    } catch { rate = 1; }
    if (typeof rate !== 'number' || !Number.isFinite(rate)) rate = 1;
    let playing = true;
    try {
      if (typeof player.getPlayerState === 'function') playing = player.getPlayerState() === 1;
      else playing = !document.querySelector('video')?.paused;
    } catch {
      try { playing = !document.querySelector('video')?.paused; } catch { playing = true; }
    }
    const wallNow = Date.now();
    let shouldPublish = state.lastPubPos == null
      || playing !== state.lastPubPlaying
      || rate !== state.lastPubRate
      || wallNow - state.lastPubWallMs >= 5000;
    if (!shouldPublish && state.lastPubPos != null) {
      const elapsed = Math.max(0, (wallNow - state.lastPubWallMs) / 1000);
      const extrapolated = state.lastPubPos + (state.lastPubPlaying ? elapsed * state.lastPubRate : 0);
      shouldPublish = Math.abs(pos - extrapolated) > 0.5;
    }
    if (!shouldPublish) return;
    state.lastPubPos = pos;
    state.lastPubWallMs = wallNow;
    state.lastPubPlaying = playing;
    state.lastPubRate = rate;
    netFetch(`${SERVER}/api/session/${encodeURIComponent(state.id)}/playhead`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'X-OpenTransLive-Client': '1' },
      body: JSON.stringify({ position: pos, rate, playing, client_id: 'overlay-' + state.id }),
    }).then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); })
      .catch(err => console.warn('[overlay] playhead', err));
  }

  document.addEventListener('yt-navigate-finish', switchVideo);
  window.postMessage({ type: 'OTL_REQUEST_SETTINGS' }, location.origin);
  switchVideo();
  const timers = [setInterval(render, 200), setInterval(publishPlayhead, 1000)];
  window.__otlOverlayStop = () => {
    dead = true;
    timers.forEach(clearInterval);
    document.removeEventListener('yt-navigate-finish', switchVideo);
    state?.stream?.close();
    state = null;
    panel.remove();
  };
})();
