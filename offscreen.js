'use strict';
// Send to GridPlayer: "Chrome as fetcher" bridge (offscreen document).
//
// Some live-stream CDNs only answer Chrome's own network stack, so the local
// helper cannot fetch the stream's chunklists/segments itself. Instead it
// queues each request; this page long-polls the helper on 127.0.0.1, fetches
// the URL with Chrome's fetch() (extension host permissions: no CORS, no
// cookies) and posts the bytes back. The helper then serves them to GridPlayer.
//
// Handshake: the extension puts a random 32-hex key in the gridplayer: link
// (#gp_bridge=<key>) and sends the same key here. The helper listens on the
// first free port in 47811-47830; this page asks every port in that range for
// /bridge/hello?key=<key> until one says yes, then runs a few pollers on it.

const GP_BRIDGE_PORTS = (() => { const a = []; for (let p = 47811; p <= 47830; p++) a.push(p); return a; })();
const GP_BRIDGE_WORKERS = 4;
const GP_BRIDGE_FIND_MS = 45000;
const GP_FETCH_TIMEOUT_MS = 10000;
const gpBridges = new Map();   // key -> { port, stopped }

function gpBridgeUrlAllowed(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && /\.live\.mmcdn\.com$/i.test(u.hostname);
  } catch (e) { return false; }
}

const gpSleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function gpFetchWithTimeout(url, opts, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, Object.assign({}, opts, { signal: ctl.signal })); }
  finally { clearTimeout(t); }
}

async function gpBridgeFindPort(key, deadlineMs) {
  const until = Date.now() + (deadlineMs || GP_BRIDGE_FIND_MS);
  while (Date.now() < until) {
    const hits = await Promise.all(GP_BRIDGE_PORTS.map(async (p) => {
      try {
        const r = await gpFetchWithTimeout('http://127.0.0.1:' + p + '/bridge/hello?key=' + key, { cache: 'no-store' }, 1500);
        return r.status === 200 ? p : null;
      } catch (e) { return null; }
    }));
    const port = hits.find((p) => p != null);
    if (port) return port;
    await gpSleep(700);
  }
  return null;
}

// Fetch one job with Chrome and post the answer back.
async function gpBridgeRunJob(key, port, job) {
  let status = 0, ctype = '', crange = '', finalUrl = '', err = '';
  let body = new ArrayBuffer(0);
  if (!job || typeof job.url !== 'string' || !gpBridgeUrlAllowed(job.url)) {
    status = 403; err = 'url not allowed';
  } else {
    try {
      const headers = {};
      if (job.range) headers.Range = String(job.range);
      const r = await gpFetchWithTimeout(job.url, { credentials: 'omit', cache: 'no-store', headers }, GP_FETCH_TIMEOUT_MS);
      status = r.status;
      ctype = r.headers.get('content-type') || '';
      crange = r.headers.get('content-range') || '';
      finalUrl = r.url || '';
      body = await r.arrayBuffer();
    } catch (e) {
      status = 0; err = String(e && e.name || 'error').slice(0, 40);
    }
  }
  await gpFetchWithTimeout('http://127.0.0.1:' + port + '/bridge/result/' + job.id + '?key=' + key, {
    method: 'POST',
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-GP-Status': String(status),
      'X-GP-Content-Type': ctype,
      'X-GP-Content-Range': crange,
      'X-GP-Url': finalUrl,
      'X-GP-Error': err
    },
    body
  }, 15000);
  return status;
}

async function gpBridgeWorker(key, port) {
  let fails = 0;
  while (gpBridges.has(key)) {
    try {
      const r = await gpFetchWithTimeout('http://127.0.0.1:' + port + '/bridge/next?key=' + key, { cache: 'no-store' }, 30000);
      fails = 0;
      if (r.status === 204) continue;
      if (r.status === 403 || r.status === 404) { gpBridges.delete(key); return; }   // another helper now owns the port
      if (r.status !== 200) { await gpSleep(500); continue; }
      const job = await r.json();
      await gpBridgeRunJob(key, port, job);
    } catch (e) {
      // helper gone (GridPlayer closed): stop after a few tries
      if (++fails >= 5) { gpBridges.delete(key); return; }
      await gpSleep(1000);
    }
  }
}

async function gpBridgeAdd(key) {
  if (!/^[a-f0-9]{32}$/.test(key || '') || gpBridges.has(key)) return false;
  gpBridges.set(key, { port: null });
  const port = await gpBridgeFindPort(key);
  if (!port) { gpBridges.delete(key); return false; }
  gpBridges.get(key).port = port;
  for (let i = 0; i < GP_BRIDGE_WORKERS; i++) gpBridgeWorker(key, port);
  return true;
}

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.type === 'gp-bridge-add' && msg.target === 'offscreen') {
      gpBridgeAdd(msg.key);
      sendResponse({ ok: true, bridges: gpBridges.size });
      return false;
    }
    if (msg && msg.type === 'gp-bridge-ping' && msg.target === 'offscreen') {
      sendResponse({ ok: true, bridges: gpBridges.size });
      return false;
    }
    return false;
  });
}
