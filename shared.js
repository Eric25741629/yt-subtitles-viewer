// This file is part of g0v/OpenTransLive.
// Licensed under the GNU AGPL v3.0
// See LICENSE for details.
//
// Shared by popup, options, settings_bridge (isolated world) and background.
// overlay.js runs in the MAIN world and cannot load this file.
const OTL_DEFAULTS = {
  serverUrl: 'https://translate.infinite25741629.uk',
  bridgeUrl: 'http://127.0.0.1:8767',
  apiKey: '',
  lang: '',
  offsetSecs: 0,
  showLog: true,
  viewUrl: '',
  viewOn: true,   // false = keep viewUrl but show serverUrl
};

// Normalize a pasted subtitle URL: /txt, /rt and /yt links become
// <origin>/txt/<room>; a bare origin stays as is (room = current video).
// '' for blank input, null when it is not such a URL.
function otlViewUrl(text) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(/^[a-z][\w+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (!/^https?:$/.test(u.protocol) || /(^|\.)(youtube\.com|youtu\.be)$/.test(u.hostname)) return null;
    if (u.pathname === '/') return u.origin;
    const room = (u.pathname.match(/^\/(?:txt|rt|yt)\/([^/]+)\/?$/) || [])[1];
    return room ? `${u.origin}/txt/${room}` : null;
  } catch {
    return null;
  }
}

// True when the translation backend runs on this machine (bridge + localhost).
// Anything else (e.g. https://tl.example.com) is a remote server: no local
// bridge, API key required, tab capture only.
function otlIsLocalServer(url) {
  const hostOf = text => {
    try { return new URL(text).hostname; } catch { return ''; }
  };
  const raw = String(url || '').trim();
  const host = hostOf(raw) || hostOf(`http://${raw}`);
  return host === 'localhost' || host === '127.0.0.1';
}

function otlVideoIdOf(text) {
  if (!text) return null;
  let id = null;
  try {
    const u = new URL(text);
    if (/^(www\.|m\.)?youtube\.com$/.test(u.hostname)) {
      id = u.pathname === '/watch'
        ? u.searchParams.get('v')
        : (u.pathname.match(/^\/(?:live|shorts|embed)\/([\w-]{11})/) || [])[1];
    } else if (u.hostname === 'youtu.be') {
      id = (u.pathname.match(/^\/([\w-]{11})/) || [])[1];
    }
  } catch {
    id = String(text).trim();
  }
  return /^[\w-]{11}$/.test(id || '') ? id : null;
}
