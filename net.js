// This file is part of g0v/OpenTransLive.
// Licensed under the GNU AGPL v3.0
// See LICENSE for details.
//
// Service worker network proxy for the overlay. Chrome's Local Network
// Access / Private Network Access checks block page-world (youtube.com)
// requests to http://localhost ("Permission was denied for this request to
// access the loopback address space"), so overlay.js cannot fetch the local
// server itself. Requests from this extension context are not subject to
// that check (same reason the popup can reach the local bridge).
// Protocol (via settings_bridge.js port "otl-net"):
//   {kind:'fetch', reqId, url, method, headers, body}
//     -> {kind:'fetch-result', reqId, ok, status, body} | {kind:'fetch-result', reqId, error}
//   {kind:'stream-open', streamId, url}   SSE over fetch+ReadableStream
//     -> {kind:'stream-event', streamId, event, data} | {kind:'stream-end', streamId}
//   {kind:'stream-close', streamId}       abort the stream

// Also the whole service worker of the view-only edition (build_viewer.py).

importScripts('shared.js');

// Chrome does not inject content scripts into tabs that were already open
// when the extension is installed or reloaded, so the overlay would be
// missing there until a page refresh. Inject it now. Not on chrome_update:
// the scripts in open tabs are still alive then.
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason !== 'install' && reason !== 'update') return;
  const tabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
  for (const tab of tabs) {
    const target = { tabId: tab.id };
    chrome.scripting.executeScript({ target, files: ['shared.js', 'settings_bridge.js'] })
      .then(() => chrome.scripting.executeScript({ target, files: ['overlay.js'], world: 'MAIN' }))
      .catch(err => console.warn('[otl] inject', tab.id, err));
  }
});

// Any script on a youtube.com page can reach this proxy through settings_bridge,
// so it only fetches the configured server (or GETs the subtitle URL), never an arbitrary URL with the
// extension's host permissions.
async function isServerUrl(url, method = 'GET') {
  const { serverUrl, viewUrl } = await chrome.storage.local.get({ serverUrl: OTL_DEFAULTS.serverUrl, viewUrl: '' });
  try {
    const { origin } = new URL(url);
    return origin === new URL(serverUrl).origin
      || (method === 'GET' && !!viewUrl && origin === new URL(viewUrl).origin);
  } catch {
    return false;
  }
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'otl-net') return;
  const controllers = new Map();   // streamId -> AbortController

  port.onMessage.addListener(async msg => {
    if (msg.kind === 'fetch') {
      const method = msg.method || 'GET';
      if (!['GET', 'POST'].includes(method) || !(await isServerUrl(msg.url, method))) {
        port.postMessage({ kind: 'fetch-result', reqId: msg.reqId, error: 'blocked: not the configured server' });
        return;
      }
      try {
        const r = await fetch(msg.url, {
          method,
          headers: msg.headers || {},
          body: msg.body ?? undefined,
          credentials: 'omit',
        });
        const body = await r.text();
        port.postMessage({ kind: 'fetch-result', reqId: msg.reqId, ok: r.ok, status: r.status, body });
      } catch (err) {
        port.postMessage({ kind: 'fetch-result', reqId: msg.reqId, error: String(err) });
      }
    } else if (msg.kind === 'stream-open') {
      if (!(await isServerUrl(msg.url))) {
        port.postMessage({ kind: 'stream-end', streamId: msg.streamId });
        return;
      }
      const controller = new AbortController();
      controllers.set(msg.streamId, controller);
      try {
        const r = await fetch(msg.url, {
          headers: { Accept: 'text/event-stream' },
          credentials: 'omit',
          signal: controller.signal,
        });
        if (!r.ok || !r.body) throw new Error(`stream HTTP ${r.status}`);
        const reader = r.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const raw = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            let event = 'message';
            let data = '';
            for (const line of raw.split('\n')) {
              if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('data:')) data += (data ? '\n' : '') + line.slice(5).trim();
            }
            if (data) port.postMessage({ kind: 'stream-event', streamId: msg.streamId, event, data });
          }
        }
        if (!controller.signal.aborted) {
          port.postMessage({ kind: 'stream-end', streamId: msg.streamId });
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          port.postMessage({ kind: 'stream-end', streamId: msg.streamId });
        }
      } finally {
        controllers.delete(msg.streamId);
      }
    } else if (msg.kind === 'stream-close') {
      controllers.get(msg.streamId)?.abort();
    }
  });

  port.onDisconnect.addListener(() => {
    controllers.forEach(c => c.abort());
    controllers.clear();
  });
});

// View-only edition: it has no popup, so the toolbar icon turns subtitles
// on and off. The full extension's icon opens the popup and its badge shows
// the recording state.
if (!chrome.tabCapture) {
  const readShowLog = async () =>
    (await chrome.storage.local.get({ showLog: OTL_DEFAULTS.showLog })).showLog;
  // Badge text does not survive a browser restart, so set it on every start too.
  const showBadge = async () => chrome.action.setBadgeText({ text: (await readShowLog()) ? '' : 'OFF' });
  chrome.action.onClicked.addListener(async () => {
    await chrome.storage.local.set({ showLog: !(await readShowLog()) });
    showBadge();
  });
  showBadge();
}
