// This file is part of g0v/OpenTransLive.
// Licensed under the GNU AGPL v3.0
// See LICENSE for details.
//
// Isolated-world bridge between the MAIN-world overlay and the extension
// contexts it cannot reach directly:
// - settings: reads chrome.storage (options page) and pushes values to the
//   MAIN world via postMessage (answers requests, re-pushes on change).
// - network: page-world fetch/EventSource to http://localhost is blocked by
//   Chrome's Local/Private Network Access checks, so OTL_NET_FETCH /
//   OTL_STREAM_* requests are forwarded over a runtime port to the
//   background service worker (net.js), which performs them.
(() => {
  const DEFAULTS = { serverUrl: OTL_DEFAULTS.serverUrl, lang: OTL_DEFAULTS.lang, offsetSecs: OTL_DEFAULTS.offsetSecs, showLog: OTL_DEFAULTS.showLog, viewUrl: OTL_DEFAULTS.viewUrl, viewOn: OTL_DEFAULTS.viewOn };

  // The view-only edition (build_viewer.py) is the one that cannot capture.
  const VIEWER = !chrome.runtime.getManifest().permissions.includes('tabCapture');

  function push() {
    chrome.storage.local.get(DEFAULTS, items => {
      window.postMessage({
        type: 'OTL_SETTINGS',
        settings: {
          server: items.serverUrl,
          lang: items.lang,
          offsetSecs: items.offsetSecs,
          showLog: items.showLog,
          viewUrl: items.viewUrl,
          viewOn: items.viewOn,
          viewer: VIEWER,
        },
      }, location.origin);
    });
  }

  let port = null;
  function ensurePort() {
    if (port) return port;
    port = chrome.runtime.connect({ name: 'otl-net' });
    port.onMessage.addListener(msg => {
      if (msg.kind === 'fetch-result') {
        window.postMessage({
          type: 'OTL_NET_FETCH_RESULT', reqId: msg.reqId,
          ok: msg.ok, status: msg.status, body: msg.body, error: msg.error,
        }, location.origin);
      } else if (msg.kind === 'stream-event') {
        window.postMessage({
          type: 'OTL_STREAM_EVENT', streamId: msg.streamId,
          event: msg.event, data: msg.data,
        }, location.origin);
      } else if (msg.kind === 'stream-end') {
        window.postMessage({ type: 'OTL_STREAM_END', streamId: msg.streamId }, location.origin);
      }
    });
    port.onDisconnect.addListener(() => { port = null; });
    return port;
  }

  function sendToWorker(msg) {
    try {
      ensurePort().postMessage(msg);
    } catch {
      port = null;
      ensurePort().postMessage(msg);
    }
  }

  addEventListener('message', e => {
    // Cross-world postMessage sources never === this world's window; the
    // origin check is the filter (see overlay.js).
    if (e.origin !== location.origin || !e.data || typeof e.data !== 'object') return;
    const d = e.data;
    if (d.type === 'OTL_REQUEST_SETTINGS') push();
    else if (d.type === 'OTL_NET_FETCH') {
      sendToWorker({
        kind: 'fetch', reqId: d.reqId, url: d.url,
        method: d.method, headers: d.headers, body: d.body,
      });
    } else if (d.type === 'OTL_STREAM_OPEN') {
      sendToWorker({ kind: 'stream-open', streamId: d.streamId, url: d.url });
    } else if (d.type === 'OTL_STREAM_CLOSE') {
      sendToWorker({ kind: 'stream-close', streamId: d.streamId });
    } else if (d.type === 'OTL_SET_SOURCE') {
      // Page scripts can send this too: only a flag, never a URL.
      chrome.storage.local.set({ viewOn: d.viewOn === true });
    }
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && Object.keys(changes).some(k => k in DEFAULTS)) push();
  });
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.kind === 'get-video-time') {
      const video = document.querySelector('video');
      const currentTime = video && Number.isFinite(video.currentTime) ? video.currentTime : null;
      sendResponse({ currentTime });
    }
  });
  // Tell the overlay whether this tab is the one being tab-captured (see
  // CAPTURE_LIVE in overlay.js).
  // ponytail: 2 s poll; push from background on start/stop if lag matters.
  let lastLive = null;
  function pollCapture() {
    chrome.runtime.sendMessage({ kind: 'tab-capture-status' }).then(r => {
      const live = !!(r?.active && r.here);
      if (live !== lastLive) {
        lastLive = live;
        window.postMessage({ type: 'OTL_CAPTURE', live }, location.origin);
      }
    }).catch(() => {});
  }
  setInterval(pollCapture, 2000);
  pollCapture();
  push();
  ensurePort();
})();
