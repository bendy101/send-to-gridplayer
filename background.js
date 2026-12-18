// MV3 only allows importScripts() during the initial service-worker
// evaluation. Loading the table lazily on click throws, isYtdlpPassThrough
// then returns false, and a sniffed m3u8/mp4 is sent instead of the page.
try { importScripts('ytdlp-sites.js'); } catch (e) {
  console.error('GridPlayer: failed to load yt-dlp site table:', e);
  self.isYtdlpSupportedUrl = function () { return false; };
}

const MENU_ID = 'send-to-gridplayer';
const MENU_TITLE_SEND = 'Open in GridPlayer';
const MENU_TITLE_SOURCE = 'Open Source Page';
const MAX_PER_TAB = 20;

// ---------- context menu ----------
function createMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: MENU_TITLE_SEND,
      contexts: ['page', 'link', 'video', 'audio', 'selection', 'frame']
    }, () => {
      // Only ONE item, so Chrome never puts the extension into a submenu.
      // Its title switches to "Open Source Page" on our own playlist tabs
      // (see the end of this file).
      void chrome.runtime.lastError;
      refreshSourceMenu();
    });
  });
}
chrome.runtime.onInstalled.addListener(createMenu);
chrome.runtime.onStartup.addListener(createMenu);

// ---------- stream classification ----------
const CT_STREAM = /mpegurl|dash\+xml/i;
const CT_VIDEO = /^(video\/(mp4|webm|x-matroska))/i;

function pathOf(url) {
  try { return new URL(url).pathname.toLowerCase(); } catch (e) { return ''; }
}

// Returns 'hls' | 'dash' | 'video' | null for a URL (no headers).
function typeFromUrl(url) {
  if (!/^https?:/i.test(url)) return null;
  const p = pathOf(url);
  if (/\.m3u8?$/.test(p) || /\.m3u8(\?|$)/i.test(url)) return 'hls';
  if (/\.mpd$/.test(p)) return 'dash';
  if (/\.(mp4|m4v|webm|mkv)$/.test(p)) return 'video';
  return null;
}

function classify(url, contentType) {
  if (contentType) {
    const ct = String(contentType).split(';')[0].trim();
    if (/mpegurl/i.test(ct)) return 'hls';
    if (/dash\+xml/i.test(ct)) return 'dash';
    // Honour video/* even when the path has a non-standard extension (.mp6, no ext).
    if (CT_VIDEO.test(ct) || /^video\/(mp4|webm|x-matroska|quicktime|x-m4v)/i.test(ct)) return 'video';
  }
  const t = typeFromUrl(url);
  if (t) return t;
  if (/\/api\/playlist\/master\//i.test(url)) return 'hls';
  return null;
}

// ---------- per-tab store (mirrored to storage.session for SW restarts) ----------
const tabs = new Map();      // tabId -> [{url, type, time}]
let loaded = false;
const loadP = (async () => {
  try {
    const all = await chrome.storage.session.get(null);
    for (const [k, v] of Object.entries(all)) {
      if (k.startsWith('tab:') && !tabs.has(+k.slice(4))) tabs.set(+k.slice(4), v);
    }
  } catch (e) { /* storage.session unavailable: memory only */ }
  loaded = true;
})();

function persist(tabId) {
  const key = 'tab:' + tabId;
  const list = tabs.get(tabId);
  const p = list && list.length ? chrome.storage.session.set({ [key]: list })
                                 : chrome.storage.session.remove(key);
  p.catch(() => {});
}

function updateBadge(tabId) {
  const n = (tabs.get(tabId) || []).length;
  chrome.action.setBadgeText({ tabId, text: n ? String(n) : '' }).catch(() => {});
}

function clearTab(tabId) {
  tabs.delete(tabId);
  persist(tabId);
  updateBadge(tabId);
}

function addStream(tabId, url, type) {
  url = url.split('#')[0];             // keep query: session tokens matter
  let list = tabs.get(tabId);
  if (!list) { list = []; tabs.set(tabId, list); }
  const existing = list.find((s) => s.url === url);
  if (existing) { existing.time = Date.now(); }
  else {
    list.push({ url, type, time: Date.now() });
    if (list.length > MAX_PER_TAB) list.sort((a, b) => a.time - b.time), list.splice(0, list.length - MAX_PER_TAB);
  }
  persist(tabId);
  updateBadge(tabId);
}

// New top-level page load: forget the old page's streams.
chrome.webRequest.onBeforeRequest.addListener(
  (d) => { if (d.tabId >= 0) clearTab(d.tabId); },
  { urls: ['<all_urls>'], types: ['main_frame'] }
);

chrome.webRequest.onResponseStarted.addListener(
  (d) => {
    if (d.tabId < 0) return;
    if (d.statusCode && (d.statusCode < 200 || d.statusCode >= 300)) return;
    let ct = '';
    for (const h of d.responseHeaders || []) {
      if (h.name.toLowerCase() === 'content-type') { ct = h.value || ''; break; }
    }
    const type = classify(d.url, ct);
    if (!type) return;
    // Lower-priority plain video: skip tiny/ad-ish things? keep simple, accept.
    addStream(d.tabId, d.url, type);
  },
  { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other', 'object'] },
  ['responseHeaders']
);

chrome.tabs.onRemoved.addListener((tabId) => clearTab(tabId));

// ---------- choosing what to send ----------
function looksLikeStream(url) {
  return !!url && typeFromUrl(url) !== null;
}

// Variant (single-track) HLS playlists: often video-only or audio-only.
const HLS_VARIANT = /chunklist|[_\-\/](video|audio)[_\-\.]|\/(video|audio)\/|_v\d+|_a\d+|track/i;

// Resolver/page token URLs (llhls.m3u8?token=...) are single-use: the first GET
// works, later ones 403. Never fetch one speculatively.
function isTokenUrl(url) {
  return /[?&]token=/i.test(url || '');
}

function isMmcdnHost(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h === 'mmcdn.com' || h.endsWith('.mmcdn.com');
  } catch (e) { return false; }
}

// Room slug from .../origin.<slug>.<id>/...  Never a generic path segment.
function mmcdnSlug(url) {
  if (!isMmcdnHost(url)) return null;
  try {
    const m = /\/origin\.([A-Za-z0-9_]{2,40})\.[A-Za-z0-9]{8,}(?:\/|$)/i.exec(new URL(url).pathname);
    if (!m) return null;
    if (/^(livesession|live|session|stream|streams|origin|edge|v1|playlist|chunklist|index|master|llhls|hls|media|video|audio|default|token|tokens|api|static|thumb|ri)$/i.test(m[1])) return null;
    return m[1];
  } catch (e) { return null; }
}

function chooseHls(hls) {
  // hls: newest first.
  const fresh = hls.filter((s) => !isTokenUrl(s.url));
  const master = fresh.find((s) => !HLS_VARIANT.test(pathOf(s.url)));
  if (master) return master.url;
  // A sniffed mmcdn token master is always pre-consumed (the page player
  // already fetched it). Pass it through anyway: the helper will mint a
  // fresh token and write a local playlist with audio + video. This also
  // covers non-Chaturbate pages that only have an mmcdn sniff.
  const tokenMaster = hls.find((s) => isTokenUrl(s.url) && mmcdnSlug(s.url));
  if (tokenMaster) return tokenMaster.url;
  const vids = fresh.filter((s) => /video/i.test(pathOf(s.url)));
  if (vids.length) return vids[0].url;
  if (fresh.length) return fresh[0].url;
  return hls.length ? hls[0].url : null;
}

function pickBest(list) {
  if (!list || !list.length) return null;
  const byTime = (a, b) => b.time - a.time;
  const hls = list.filter((s) => s.type === 'hls').sort(byTime);
  if (hls.length) return chooseHls(hls);
  const dash = list.filter((s) => s.type === 'dash').sort(byTime);
  if (dash.length) return dash[0].url;
  const vid = list.filter((s) => s.type === 'video').sort(byTime);
  return vid.length ? vid[0].url : null;
}

// Fetch non-token HLS candidates and return the newest real master playlist
// (#EXT-X-STREAM-INF), so GridPlayer gets audio and video together.
// Token URLs are skipped: fetching them would burn the token.
async function findMasterPlaylist(list) {
  const hls = (list || [])
    .filter((s) => s.type === 'hls' && !isTokenUrl(s.url))
    .sort((a, b) => b.time - a.time)
    .slice(0, 8);
  for (const s of hls) {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 3000);
      const r = await fetch(s.url, { signal: ctl.signal, credentials: 'include' });
      clearTimeout(t);
      if (!r.ok) continue;
      const txt = (await r.text()).slice(0, 20000);
      if (/#EXT-X-STREAM-INF/i.test(txt)) return s.url;
    } catch (e) { /* try next */ }
  }
  return null;
}

function kindOf(url, tabId) {
  const fromUrl = classify(url, '');
  if (fromUrl) return fromUrl;
  const hit = (tabs.get(tabId) || []).find((s) => s.url === url);
  return hit ? hit.type : null;
}

function kindLabel(kind) {
  if (kind === 'hls') return 'HLS stream URL';
  if (kind === 'dash') return 'DASH stream URL';
  if (kind === 'video') return 'video URL';
  return 'URL';
}

function isHttpUrl(url) {
  return !!url && /^https?:/i.test(url);
}

function sameDocument(a, b) {
  if (!a || !b) return false;
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    ua.hash = '';
    ub.hash = '';
    return ua.href === ub.href;
  } catch (e) {
    return a === b;
  }
}

// Strip leading/trailing punctuation and unmatched wrappers from a matched URL.
function trimUrlPunct(url) {
  if (!url) return url;
  url = url.replace(/^[<(\[{'"“‘«]+/, '');
  url = url.replace(/[.,;:!?]+$/g, '');
  const pairs = { ')': '(', ']': '[', '}': '{', '>': '<', "'": "'", '"': '"', '”': '“', '’': '‘', '»': '«' };
  while (url.length) {
    const last = url[url.length - 1];
    const open = pairs[last];
    if (!open) break;
    const body = url.slice(0, -1);
    const opens = body.split(open).length - 1;
    const closes = url.split(last).length - 1;
    if (closes > opens) url = body;
    else break;
  }
  return url;
}

// First URL in selected text: http(s), www., or a bare domain.tld/path.
function urlFromSelection(text) {
  if (!text) return null;
  const raw = String(text).trim();
  if (!raw) return null;

  const http = raw.match(/https?:\/\/[^\s<>"'`]+/i);
  if (http) {
    const u = trimUrlPunct(http[0]);
    if (isHttpUrl(u)) return u;
  }

  const www = raw.match(/(?:^|\s)(www\.[^\s<>"'`]+)/i);
  if (www) {
    const u = trimUrlPunct(www[1]);
    if (u) return 'https://' + u.replace(/^https?:\/\//i, '');
  }

  const bare = raw.match(/(?:^|\s)((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?:\/[^\s<>"'`]*)?)/i);
  if (bare) {
    const u = trimUrlPunct(bare[1]);
    if (u && !/@/.test(u)) return 'https://' + u;
  }
  return null;
}

// ---------- X / Twitter: native yt-dlp, but missing from the site table ----------
// The generated table's host index has no x.com / twitter.com key (the
// pattern uses (?:twitter|x)\.com), so tweet URLs were not recognised as
// yt-dlp pages and a sniffed video.twimg.com segment (.m4s) was sent.
// Tweet status URLs are treated as yt-dlp pass-through: plain page URL.
const X_HOST = /^(?:[a-z0-9-]+\.)?(?:x|twitter)\.com$/i;

function isXHostUrl(url) {
  if (!isHttpUrl(url)) return false;
  try { return X_HOST.test(new URL(url).hostname); } catch (e) { return false; }
}

// Any X/Twitter status URL -> "https://x.com/<user>/status/<id>" (drops
// /video/N, /photo/N, /analytics, query, hash). Null if not a status URL.
function xStatusUrl(url) {
  if (!isXHostUrl(url)) return null;
  let u;
  try { u = new URL(url); } catch (e) { return null; }
  const m = /^\/(?:(i\/web|i)|([A-Za-z0-9_]{1,20}))\/status(?:es)?\/(\d+)(?:\/|$)/.exec(u.pathname);
  if (!m) return null;
  const user = m[2] || 'i';
  if (/^(?:home|explore|search|notifications|messages|settings|compose|hashtag)$/i.test(user)) return null;
  return 'https://x.com/' + user + '/status/' + m[3];
}

function isXTab(parts) {
  return isXHostUrl(parts.tabUrl) || isXHostUrl(parts.pageUrl) || isXHostUrl(parts.frameUrl);
}

// Link the user explicitly right-clicked that leads off X (an external
// site linked in a tweet): keep the normal link behaviour for it.
function isXExternalLink(url) {
  if (!isHttpUrl(url) || isXHostUrl(url)) return false;
  try { return !/(^|\.)t\.co$/i.test(new URL(url).hostname); } catch (e) { return false; }
}

// On an X/Twitter tab: the tweet status link under/nearest the cursor
// (content.js), else a clicked status link, else the tab's own status
// page, else the tab URL. Never a sniffed twimg segment. Null = not an X
// tab, or an explicit external link / selection (leave normal logic).
function xTargetForClick(parts) {
  if (!isXTab(parts)) return null;
  if (parts.hadSelection && parts.selectionUrl) return null;
  if (isXExternalLink(parts.chromeLink)) return null;
  const st = xStatusUrl(parts.tweetStatus) ||
    xStatusUrl(parts.chromeLink) ||
    xStatusUrl(parts.csLink) ||
    xStatusUrl(parts.tabUrl) ||
    xStatusUrl(parts.pageUrl) ||
    xStatusUrl(parts.frameUrl);
  if (st) return { url: st, onPage: true, resolvable: true, noUrlInSelection: !!parts.hadSelection };
  const tab = parts.tabUrl || parts.pageUrl || null;
  if (isXHostUrl(tab)) return { url: tab, siteOnly: true, noUrlInSelection: !!parts.hadSelection };
  return null;
}

// The top-level yt-dlp/Streamlink watch or room page, if we are on one.
// tabUrl first: a subframe click may report an /embed/ pageUrl that the
// site table does not list, while the tab is still the supported watch URL.
function ytdlpContextPage(pageUrl, frameUrl, tabUrl) {
  if (tabUrl && isYtdlpPassThrough(tabUrl)) return tabUrl;
  if (pageUrl && isYtdlpPassThrough(pageUrl)) return pageUrl;
  if (frameUrl && isYtdlpPassThrough(frameUrl)) return frameUrl;
  return null;
}

function isUsablePageLink(url, pageUrl, frameUrl, tabUrl) {
  if (!isHttpUrl(url)) return false;
  if (pageUrl && sameDocument(url, pageUrl)) return false;
  if (frameUrl && sameDocument(url, frameUrl)) return false;
  if (tabUrl && sameDocument(url, tabUrl)) return false;
  const watch = ytdlpContextPage(pageUrl, frameUrl, tabUrl);
  if (watch) {
    // A player fallback or download <a href="...mp4"> must not beat the page.
    if (looksLikeStream(url)) return false;
    // Only a link to a *different* supported page (a thumbnail) wins.
    if (!isYtdlpPassThrough(url)) return false;
  }
  return true;
}

async function askContentContext(tabId, frameId) {
  const empty = { href: null, onLink: false, onMedia: false, mediaSrc: null };
  try {
    const opts = {};
    if (typeof frameId === 'number' && frameId >= 0) opts.frameId = frameId;
    const resp = await chrome.tabs.sendMessage(tabId, { type: 'gridplayer-get-context' }, opts);
    if (resp && typeof resp === 'object') return resp;
  } catch (e) {
    // Content script missing (tab opened before reload, or a restricted page).
  }
  return empty;
}

function ensureYtdlpSites() {
  if (typeof isYtdlpSupportedUrl === 'function') return;
  // Late importScripts is forbidden in MV3; the table is loaded at the
  // top of this file. If that failed, treat every URL as unsupported.
  self.isYtdlpSupportedUrl = function () { return false; };
}

function isChaturbateFamilyUrl(url) {
  try { return CB_HOST.test(new URL(url).hostname); } catch (e) { return false; }
}

function isStripchatFamilyUrl(url) {
  try { return SC_HOST.test(new URL(url).hostname); } catch (e) { return false; }
}

// True when GridPlayer can be given this page/link as-is (its own yt-dlp /
// Streamlink resolver). Chaturbate and Stripchat/xhamsterlive rooms still
// go through resolveSite (canonical CB URL, Stripchat helper). Listings on
// those hosts must not count as a room just because yt-dlp's pattern is broad.
function isYtdlpPassThrough(url) {
  if (!isHttpUrl(url)) return false;
  if (chaturbateRoomFromUrl(url) || stripchatRoomFromUrl(url)) return true;
  if (isChaturbateFamilyUrl(url) || isStripchatFamilyUrl(url)) return false;
  if (xStatusUrl(url)) return true;   // X/Twitter tweets (not indexed by the table)
  ensureYtdlpSites();
  try {
    return typeof isYtdlpSupportedUrl === 'function' && isYtdlpSupportedUrl(url);
  } catch (e) {
    return false;
  }
}


function originReferer(url) {
  try { return new URL(url).origin + '/'; } catch (e) { return null; }
}

// Marker the helper strips before talking to the origin. GridPlayer itself
// is not given this URL: tryOpenProtocol wraps it, the helper proxies.
function withGpReferer(url, referer) {
  if (!isHttpUrl(url) || !isHttpUrl(referer)) return url;
  try {
    const hash = url.indexOf('#');
    const base = hash < 0 ? url : url.slice(0, hash);
    let frag = hash < 0 ? '' : url.slice(hash + 1);
    frag = frag.replace(/(?:^|&)gp_referer=[^&]*/g, '').replace(/^&/, '');
    const marker = 'gp_referer=' + encodeURIComponent(new URL(referer).origin + '/');
    return base + '#' + (frag ? frag + '&' : '') + marker;
  } catch (e) { return url; }
}

// Source page for a sniffed/direct stream, carried in the URL fragment as
// #gp_source=<encoded page URL> (same &-separated style as gp_referer). The
// helpers pass it through; if the stream is later opened in a Chrome tab,
// the extension reads it back for "Open Source Page".
function withGpSource(url, sourcePageUrl) {
  if (!isHttpUrl(url) || !isCleanHttpUrl(sourcePageUrl)) return url;
  if (stripGpSource(url).split('#')[0] === sourcePageUrl.split('#')[0]) return url;
  try {
    const hash = url.indexOf('#');
    const base = hash < 0 ? url : url.slice(0, hash);
    let frag = hash < 0 ? '' : url.slice(hash + 1);
    frag = frag.replace(/(?:^|&)gp_source=[^&]*/g, '').replace(/^&+/, '').replace(/&+$/, '');
    const marker = 'gp_source=' + encodeURIComponent(sourcePageUrl);
    return base + '#' + (frag ? frag + '&' : '') + marker;
  } catch (e) { return url; }
}

function stripGpSource(url) {
  if (!url) return url;
  const hash = url.indexOf('#');
  if (hash < 0) return url;
  const base = url.slice(0, hash);
  let frag = url.slice(hash + 1).replace(/(?:^|&)gp_source=[^&]*/g, '').replace(/^&+/, '').replace(/&+$/, '');
  return frag ? base + '#' + frag : base;
}

// Remove every gp_* marker (gp_source, gp_referer, gp_audio, gp_diag, ...) from
// a URL's fragment: what the user sees / copies, never the helper-only extras.
function stripGpAll(url) {
  if (!url) return url;
  const hash = url.indexOf('#');
  if (hash < 0) return url;
  const base = url.slice(0, hash);
  const frag = url.slice(hash + 1).replace(/(?:^|&)gp_[a-z_]+=[^&]*/gi, '').replace(/^&+/, '').replace(/&+$/, '');
  return frag ? base + '#' + frag : base;
}

// Append key=<encoded value> to a URL's fragment (replacing an existing key).
function withGpParam(url, key, value) {
  if (!isHttpUrl(url) || value == null || value === '') return url;
  const hash = url.indexOf('#');
  const base = hash < 0 ? url : url.slice(0, hash);
  let frag = hash < 0 ? '' : url.slice(hash + 1);
  frag = frag.replace(new RegExp('(?:^|&)' + key + '=[^&]*', 'g'), '').replace(/^&+/, '').replace(/&+$/, '');
  return base + '#' + (frag ? frag + '&' : '') + key + '=' + encodeURIComponent(String(value));
}

function isCleanHttpUrl(url) {
  if (!url || typeof url !== 'string') return false;
  if (!/^https?:\/\/[^\s\x00-\x1f\x7f]+$/i.test(url)) return false;
  try { const u = new URL(url); return u.protocol === 'http:' || u.protocol === 'https:'; } catch (e) { return false; }
}

// Page URL a resolved target came from, for gp_source. Pure.
function sourcePageForTarget(resolved, info, tab) {
  info = info || {}; tab = tab || {};
  resolved = resolved || {};
  const usable = (u) => isCleanHttpUrl(u) && !looksLikeStream(u) &&
    isUsablePageLink(u, info.pageUrl, info.frameUrl, tab.url);
  // 1. The video page link directly under the mouse cursor.
  const cursor = [];
  if (resolved.sourcePageUrl) cursor.push(resolved.sourcePageUrl);
  if (resolved.linkUrl) cursor.push(resolved.linkUrl);
  if (isHttpUrl(info.linkUrl)) cursor.push(info.linkUrl);
  if (resolved.onLink && resolved.url) cursor.push(resolved.url);
  for (const c of cursor) {
    if (usable(c)) return c;
  }
  // 2. Otherwise the page the resolved URL was taken from, if it is a page.
  if (isCleanHttpUrl(resolved.url) && !looksLikeStream(resolved.url)) {
    return resolved.url;
  }
  // 3. Otherwise the main page.
  for (const c of [info.pageUrl, info.frameUrl, tab.url]) {
    if (isCleanHttpUrl(c)) return c;
  }
  return null;
}

function stripGpReferer(url) {
  if (!url) return url;
  const hash = url.indexOf('#');
  if (hash < 0) return url;
  const base = url.slice(0, hash);
  let frag = url.slice(hash + 1).replace(/(?:^|&)gp_referer=[^&]*/g, '').replace(/^&/, '');
  return frag ? base + '#' + frag : base;
}

function isLoopbackUrl(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1';
  } catch (e) { return false; }
}

// Special / whitelist routes must never go through the Referer proxy.
function isSpecialOrYtdlpUrl(url) {
  if (!isHttpUrl(url)) return false;
  if (chaturbateRoomFromUrl(url) || stripchatRoomFromUrl(url)) return true;
  if (isTokenUrl(url) && mmcdnSlug(url)) return true;
  return isYtdlpPassThrough(url);
}

// How GridPlayer is given this URL. The Referer proxy is a last resort:
// yt-dlp/Streamlink pages, Chaturbate rooms, Stripchat/xhamsterlive rooms,
// mmcdn token masters, and sniffed media that play without a Referer are
// sent as-is (1.10.0 behaviour).
function chooseOpenRoute(target, opts) {
  opts = opts || {};
  const copyUrl = stripGpReferer(target);
  if (!isHttpUrl(copyUrl)) return { route: 'none', openUrl: target, copyUrl: target };
  if (chaturbateRoomFromUrl(copyUrl)) {
    return { route: 'chaturbate', openUrl: copyUrl, copyUrl };
  }
  if (stripchatRoomFromUrl(copyUrl)) {
    return { route: 'stripchat', openUrl: copyUrl, copyUrl };
  }
  // 1.11.13: video chunklist + audio chunklist picked in Chrome (gp_audio=...):
  // the helper builds a one-variant master from them on loopback.
  if (isMmcdnHost(copyUrl) && !isTokenUrl(copyUrl) && /\.m3u8/i.test(pathOf(copyUrl)) &&
      /[#&]gp_(?:audio|bw)=/i.test(target)) {
    return { route: 'cbpair', openUrl: target, copyUrl: stripGpAll(target) };
  }
  if (isTokenUrl(copyUrl) && mmcdnSlug(copyUrl)) {
    return { route: 'mmcdn', openUrl: copyUrl, copyUrl };
  }
  if (isYtdlpPassThrough(copyUrl)) {
    return { route: 'ytdlp', openUrl: copyUrl, copyUrl };
  }
  const referer = opts.referer;
  if (opts.needsReferer && isHttpUrl(referer) && (looksLikeStream(copyUrl) || opts.onMedia)) {
    return { route: 'referer-proxy', openUrl: withGpReferer(copyUrl, referer), copyUrl };
  }
  if (looksLikeStream(copyUrl) || opts.onMedia) {
    return { route: 'sniffed', openUrl: copyUrl, copyUrl };
  }
  return { route: 'page', openUrl: copyUrl, copyUrl };
}

function shouldProbeReferer(url, referer) {
  if (!isHttpUrl(url) || !isHttpUrl(referer)) return false;
  if (isSpecialOrYtdlpUrl(url) || isLoopbackUrl(url) || isTokenUrl(url) || isMmcdnHost(url)) return false;
  return looksLikeStream(url);
}

// Cheap Range GET with no Referer. 2xx means the file plays as-is;
// 401/403/404 means try the Referer proxy. Never called on token URLs.
async function mediaNeedsReferer(url, referer) {
  if (!shouldProbeReferer(url, referer)) return false;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 3000);
  try {
    const r = await fetch(url, {
      method: 'GET',
      signal: ctl.signal,
      redirect: 'follow',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: { Range: 'bytes=0-1023', Accept: '*/*' }
    });
    if (r.status >= 200 && r.status < 300) return false;
    if (r.status === 401 || r.status === 403 || r.status === 404) return true;
    return false;
  } catch (e) {
    return false;
  } finally {
    clearTimeout(t);
  }
}

// Pull a direct media URL out of a click-to-play player page (video.src = "...").
// Prefer a real .mp4 over odd extensions used by bot-trap branches.
function pickMediaFromPlayerHtml(html) {
  if (!html) return null;
  const found = [];
  const re = /(?:video|player)?\.src\s*=\s*['"](https?:[^'"]+)['"]/gi;
  let m;
  while ((m = re.exec(html))) found.push(m[1]);
  const srcRe = /<source\b[^>]*\bsrc=["'](https?:[^"']+)["']/gi;
  while ((m = srcRe.exec(html))) found.push(m[1]);
  if (!found.length) return null;
  const real = found.filter((u) => /\.(mp4|m4v|webm|mkv)(\?|$)/i.test(u));
  return real.length ? real[real.length - 1] : found[found.length - 1];
}

// Same-origin click-to-play: an iframe (or this frame) points at
// loading_video.php / play.php?idd=&vv=. Fetch play.php in the page's
// origin so the request carries a Referer (a background fetch would not).
async function findPlayerMediaInTab(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        function paramsFrom(href) {
          try {
            const u = new URL(href, location.href);
            const idd = u.searchParams.get('idd');
            const vv = u.searchParams.get('vv');
            if (idd && /(?:loading_video|play)\.php$/i.test(u.pathname)) {
              return { idd, vv, origin: u.origin };
            }
          } catch (e) { /* ignore */ }
          return null;
        }
        function pick(html) {
          if (!html) return null;
          const found = [];
          const re = /(?:video|player)?\.src\s*=\s*['"](https?:[^'"]+)['"]/gi;
          let m;
          while ((m = re.exec(html))) found.push(m[1]);
          const real = found.filter((u) => /\.(mp4|m4v|webm|mkv)(\?|$)/i.test(u));
          return real.length ? real[real.length - 1] : (found[found.length - 1] || null);
        }
        // Only the click-to-play player page, not a random <video> in an ad frame.
        // The cursor's own media is handled via srcUrl / mediaSrc.
        let p = paramsFrom(location.href);
        if (!p) {
          const iframes = document.querySelectorAll('iframe[src]');
          for (const f of iframes) {
            p = paramsFrom(f.getAttribute('src') || f.src);
            if (p) break;
          }
        }
        if (!p) return { url: null };
        const play = p.origin + '/play.php?idd=' + encodeURIComponent(p.idd)
          + (p.vv ? '&vv=' + encodeURIComponent(p.vv) : '');
        return fetch(play, { credentials: 'include', headers: { Accept: 'text/html' } })
          .then((r) => r.ok ? r.text() : '')
          .then((html) => {
            const url = pick(html);
            return url ? { url, via: 'play' } : { url: null };
          })
          .catch(() => ({ url: null }));
      }
    });
    for (const row of results || []) {
      const r = row && row.result;
      if (r && r.url && /^https?:/i.test(r.url)) return r.url;
    }
  } catch (e) {
    console.warn('GridPlayer: player lookup failed:', e);
  }
  return null;
}

// Pure precedence (same order as 1.10.0, with two narrow additions):
// (a) selected URL, (b) link to a different document (on a yt-dlp watch
// page, only a different yt-dlp page, never a stream href), (c) yt-dlp /
// room page as-is (beats srcUrl / mediaSrc / sniffed), (d) media under
// the cursor, (e) sniffed stream, (f) last resort: play.php Referer media,
// (g) page URL.
function resolveTargetFromParts(p) {
  const hadSelection = !!p.hadSelection;
  const pageUrl = p.pageUrl || null;
  const frameUrl = p.frameUrl || null;
  if (hadSelection && p.selectionUrl) {
    return { url: p.selectionUrl, noUrlInSelection: false, resolvable: true };
  }
  const tabUrl = p.tabUrl || null;
  if (!p.bigPlayer && p.chromeLink && isUsablePageLink(p.chromeLink, pageUrl, frameUrl, tabUrl)) {
    return { url: p.chromeLink, onLink: true, resolvable: true, noUrlInSelection: hadSelection };
  }
  if (!p.bigPlayer && p.csLink && isUsablePageLink(p.csLink, pageUrl, frameUrl, tabUrl)) {
    return { url: p.csLink, onLink: true, resolvable: true, noUrlInSelection: hadSelection };
  }
  const watchPage = ytdlpContextPage(pageUrl, frameUrl, tabUrl);
  if (watchPage) {
    return { url: watchPage, onPage: true, resolvable: true, noUrlInSelection: hadSelection };
  }
  if (isHttpUrl(p.srcUrl) && looksLikeStream(p.srcUrl)) {
    return { url: p.srcUrl, onMedia: true, noUrlInSelection: hadSelection };
  }
  if (isHttpUrl(p.mediaSrc) && looksLikeStream(p.mediaSrc)) {
    return { url: p.mediaSrc, onMedia: true, noUrlInSelection: hadSelection };
  }
  if (p.sniffedUrl) {
    return { url: p.sniffedUrl, noUrlInSelection: hadSelection };
  }
  if (p.playerUrl) {
    return {
      url: p.playerUrl,
      onMedia: true,
      needsReferer: true,
      referer: originReferer(frameUrl || pageUrl),
      noUrlInSelection: hadSelection
    };
  }
  if (pageUrl) return { url: pageUrl, siteOnly: true, noUrlInSelection: hadSelection };
  if (p.tabUrl) return { url: p.tabUrl, siteOnly: true, noUrlInSelection: hadSelection };
  return { url: null, noUrlInSelection: hadSelection };
}

async function resolveTarget(info, tab) {
  const pageUrl = info.pageUrl || tab.url || null;
  const frameUrl = info.frameUrl || null;
  const hadSelection = !!(info.selectionText && String(info.selectionText).trim());
  const cs = await askContentContext(tab.id, info.frameId);
  const parts = {
    hadSelection,
    selectionUrl: hadSelection ? urlFromSelection(info.selectionText) : null,
    bigPlayer: !!cs.big,
    chromeLink: isHttpUrl(info.linkUrl) ? info.linkUrl : null,
    csLink: isHttpUrl(cs.href) ? cs.href : null,
    pageUrl,
    frameUrl,
    srcUrl: info.srcUrl || null,
    mediaSrc: isHttpUrl(cs.mediaSrc) ? cs.mediaSrc : null,
    tabUrl: tab.url || null,
    tweetStatus: isHttpUrl(cs.tweetStatus) ? cs.tweetStatus : null
  };

  // X/Twitter: always the tweet's status page (plain URL for yt-dlp).
  const xDecided = xTargetForClick(parts);
  if (xDecided) return xDecided;

  // 1.11.18: Chaturbate special mode off -> plain room URL (cursor room link,
  // else the room page). Decided before sniffing, so a sniffed mmcdn stream
  // never wins over the room URL.
  if (!(await cbSpecialEnabled())) {
    const cbDecided = cbPlainRoomForClick(parts);
    if (cbDecided) return cbDecided;
  }

  // Cheap paths: no need to sniff or fetch play.php if an earlier rule already won.
  let decided = resolveTargetFromParts(parts);
  if (decided.url && (decided.resolvable || decided.onMedia)) return withCursorLink(decided, parts);

  const list = tabs.get(tab.id);
  parts.sniffedUrl = (await findMasterPlaylist(list)) || pickBest(list) || null;
  decided = resolveTargetFromParts(parts);
  if (decided.url && !decided.siteOnly) return withCursorLink(decided, parts);

  try {
    parts.playerUrl = await findPlayerMediaInTab(tab.id);
  } catch (e) { parts.playerUrl = null; }
  return withCursorLink(resolveTargetFromParts(parts), parts);
}

// Remember the video page link under the cursor, for #gp_source=, even when
// the target itself ended up being a stream (thumbnail hover preview etc.).
// Chrome's info.linkUrl counts whenever it is a usable page link. The link
// found by content.js (ancestors / point / nearby card link) only counts
// when the click is not on the big main player, so a main-player click
// never picks up an unrelated link.
function withCursorLink(decided, parts) {
  if (!decided || typeof decided !== 'object') return decided;
  const usable = (u) => !!u && !looksLikeStream(u) &&
    isUsablePageLink(u, parts.pageUrl, parts.frameUrl, parts.tabUrl);
  let link = null;
  if (usable(parts.chromeLink)) link = parts.chromeLink;
  else if (!parts.bigPlayer && usable(parts.csLink)) link = parts.csLink;
  if (link) decided = Object.assign({}, decided, { linkUrl: link });
  return decided;
}

// Injected into the page: fire the custom protocol via a hidden iframe.
function fireProtocol(protoUrl) {
  const frame = document.createElement('iframe');
  frame.style.display = 'none';
  frame.src = protoUrl;
  (document.documentElement || document.body).appendChild(frame);
  setTimeout(() => frame.remove(), 2000);
}

// Injected into the page: copy text using the user-gesture from the context menu.
function copyTextInPage(text) {
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0';
    (document.body || document.documentElement).appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) {}
    ta.remove();
    return ok;
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    return navigator.clipboard.writeText(text).then(() => true, () => fallback());
  }
  return fallback();
}

async function copyToClipboard(tabId, text) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: copyTextInPage,
      args: [text]
    });
    return !!(results && results[0] && results[0].result);
  } catch (e) {
    console.error('GridPlayer: clipboard copy failed:', e);
    return false;
  }
}

async function tryOpenProtocol(tabId, target) {
  const protoUrl = 'gridplayer:' + encodeURIComponent(target);
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: fireProtocol,
      args: [protoUrl]
    });
    return true;
  } catch (e) {
    console.error('GridPlayer: protocol open failed (clipboard still copied):', e);
    return false;
  }
}

function flashStatus(tabId, title) {
  chrome.action.setTitle({ tabId, title }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#2e7d32' }).catch(() => {});
  chrome.action.setBadgeText({ tabId, text: 'OK' }).catch(() => {});
  setTimeout(() => {
    updateBadge(tabId);
    chrome.action.setTitle({ tabId, title: 'Send to GridPlayer' }).catch(() => {});
  }, 2500);
}

function notify(tabId, message, title) {
  flashStatus(tabId, title || message);
  try {
    chrome.notifications.create({
      type: 'basic',
      iconUrl: 'icon128.png',
      title: title || 'Send to GridPlayer',
      message
    }, () => {
      void chrome.runtime.lastError;
    });
  } catch (e) { /* notifications unavailable */ }
}

// ---------- 1.11.18: Chaturbate special mode (room lookup + master + bridge) ----------
// Normal Chaturbate room links play in GridPlayer's own yt-dlp again, so the
// special system (look the room up in Chrome, fetch the token master once,
// pass #gp_master=/#gp_bridge= to the helper, Chrome bridge in offscreen.js)
// is OFF by default. The code stays in place. Effective value:
//   the stored setting "cbSpecialMode" (options page) if set, else CB_SPECIAL_MODE.
// Changes apply immediately (storage.onChanged), no extension reload needed.
const CB_SPECIAL_MODE = false;
let cbSpecialMode = CB_SPECIAL_MODE;
let cbSpecialLoaded = null;

async function loadCbSpecialSetting() {
  for (const name of ['sync', 'local']) {
    const s = storageArea(name);
    if (!s) continue;
    try {
      const o = await s.get('cbSpecialMode');
      if ('cbSpecialMode' in o) return o.cbSpecialMode === true;
    } catch (e) { /* try next */ }
  }
  return CB_SPECIAL_MODE;
}

function ensureCbSpecialLoaded() {
  if (!cbSpecialLoaded) cbSpecialLoaded = loadCbSpecialSetting().then((v) => { cbSpecialMode = v; });
  return cbSpecialLoaded;
}

async function cbSpecialEnabled() {
  await ensureCbSpecialLoaded();
  return cbSpecialMode;
}

// Offscreen bridge document left over from special mode: close it so nothing
// keeps polling the helper while special mode is off.
async function cbCloseOffscreenIfIdle() {
  try {
    if (chrome.offscreen && chrome.offscreen.hasDocument && chrome.offscreen.closeDocument &&
        await chrome.offscreen.hasDocument()) {
      await chrome.offscreen.closeDocument();
    }
  } catch (e) { /* none open */ }
}

try {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (!changes || !changes.cbSpecialMode) return;
    if (areaName !== 'sync' && areaName !== 'local') return;
    const c = changes.cbSpecialMode;
    const apply = (v) => {
      cbSpecialMode = v;
      cbSpecialLoaded = Promise.resolve(v);
      if (!v) cbCloseOffscreenIfIdle();
    };
    if (areaName === 'local') {
      const sy = storageArea('sync');
      if (sy) {
        sy.get('cbSpecialMode').then((o) => {
          if (!('cbSpecialMode' in o)) apply(c.newValue === true);
        }).catch(() => apply(c.newValue === true));
        return;
      }
    }
    apply(c.newValue === true);
  });
} catch (e) { /* storage events unavailable */ }

// Special mode off: pick the Chaturbate room to send as a plain room URL.
// 1. the room link under the cursor (thumbnail on a listing),
// 2. otherwise the tab/page URL if it is a room page.
// Returns { url: 'https://chaturbate.com/<room>/', ... } or null (not a
// Chaturbate room click: normal logic). Pure.
function cbPlainRoomForClick(parts) {
  parts = parts || {};
  if (parts.hadSelection && parts.selectionUrl) return null;
  const room = (u) => { const s = u ? chaturbateRoomFromUrl(u) : null; return s ? canonicalChaturbateRoomUrl(s) : null; };
  let hit = room(parts.chromeLink);
  if (!hit && !parts.bigPlayer) hit = room(parts.csLink);
  if (!hit) hit = room(parts.tabUrl) || room(parts.pageUrl) || room(parts.frameUrl);
  if (!hit) return null;
  return { url: hit, onPage: true, resolvable: true, noUrlInSelection: !!parts.hadSelection };
}

// ---------- site resolvers (chaturbate family) ----------
// uncams.com rooms are Chaturbate rooms: the room slug is the same on both
// sites, and Chaturbate's edge endpoint returns the HLS master playlist.
const CB_HOST = /(^|\.)(chaturbate\.(com|eu|global)|uncams\.com)$/i;
const CB_NOT_ROOMS = new Set([
  'tag', 'tags', 'login', 'signup', 'auth', 'accounts', 'api', 'affiliates', 'apps',
  'contest', 'followed-cams', 'my_collection', 'privacy', 'terms', 'support', 'help',
  'search', 'categories', 'category', 'live', 'new', 'popular', 'blog', 'tipping',
  'security', 'press', 'sitemap', 'dmca', 'contact', 'about', 'cams', 'models',
  'female-cams', 'male-cams', 'couple-cams', 'trans-cams', 'fullvideo', 'b'
]);

function chaturbateRoomFromUrl(url) {
  let u;
  try { u = new URL(url); } catch (e) { return null; }
  if (!/^https?:$/.test(u.protocol) || !CB_HOST.test(u.hostname)) return null;
  const segs = u.pathname.split('/').filter(Boolean);
  if (segs.length !== 1) return null;
  const slug = segs[0];
  if (!/^[A-Za-z0-9_]{2,40}$/.test(slug) || CB_NOT_ROOMS.has(slug.toLowerCase())) return null;
  return slug;
}

// Canonical room URL that GridPlayer's own yt-dlp resolver plays (with a
// quality menu). uncams.com / chaturbate.eu / .global rooms share the slug.
function canonicalChaturbateRoomUrl(slug) {
  return 'https://chaturbate.com/' + encodeURIComponent(slug) + '/';
}

// 1.11.12: resolve a room to a fresh HLS master from inside Chrome, so
// GridPlayer's yt-dlp does not have to call Chaturbate (rate-limited).
// Order: api/chatvideocontext/<room>/ (GET, what the web player uses), then
// get_edge_hls_url_ajax/ (POST). Runs in the active tab when that tab is on a
// Chaturbate-family host (same-origin, real cookies), otherwise from the
// service worker with credentials. Returns { url } | { status } | null.
const CB_OFFLINE = new Set(['offline', 'private', 'away', 'password protected', 'hidden']);

// Injected into the page. Self-contained. Returns { hit, tries }: tries is a
// short per-endpoint record for diagnostics (never contains URLs or tokens).
async function cbFetchStreamInPage(slug) {
  const tries = [];
  const pick = (j) => {
    if (!j || typeof j !== 'object') return null;
    const u = j.hls_source || j.url;
    if (typeof u === 'string' && /^https?:\/\//i.test(u)) return { url: u };
    const st = j.room_status;
    if (typeof st === 'string' && st && st !== 'public') return { status: st };
    return null;
  };
  const note = (ep, r, j, hit, err) => {
    tries.push({
      ep, st: r ? r.status : 0,
      rs: j && typeof j.room_status === 'string' ? j.room_status.slice(0, 20) : '',
      hit: hit ? (hit.url ? 'url' : 'status') : '',
      err: err ? String(err).slice(0, 40) : ''
    });
  };
  try {
    const r = await fetch('/api/chatvideocontext/' + encodeURIComponent(slug) + '/', {
      credentials: 'include', headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }
    });
    let j = null, hit = null, perr = '';
    if (r.ok) { try { j = await r.json(); hit = pick(j); } catch (e) { perr = 'json'; } }
    note('ctx', r, j, hit, perr);
    if (hit) return { hit, tries };
  } catch (e) { note('ctx', null, null, null, e && e.name || 'err'); }
  try {
    const m = /(?:^|;\s*)csrftoken=([^;]+)/.exec(document.cookie || '');
    const headers = {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Requested-With': 'XMLHttpRequest',
      'Accept': 'application/json'
    };
    if (m) headers['X-CSRFToken'] = decodeURIComponent(m[1]);
    const r = await fetch('/get_edge_hls_url_ajax/', {
      method: 'POST', credentials: 'include', headers,
      body: 'room_slug=' + encodeURIComponent(slug)
    });
    let j = null, hit = null, perr = '';
    if (r.ok) { try { j = await r.json(); hit = pick(j); } catch (e) { perr = 'json'; } }
    note('ajax' + (m ? '+csrf' : ''), r, j, hit, perr);
    if (hit) return { hit, tries };
  } catch (e) { note('ajax', null, null, null, e && e.name || 'err'); }
  return { hit: null, tries };
}

function cbPickStream(j) {
  if (!j || typeof j !== 'object') return null;
  const u = j.hls_source || j.url;
  if (typeof u === 'string' && /^https?:\/\//i.test(u)) return { url: u };
  const st = j.room_status;
  if (typeof st === 'string' && st && st !== 'public') return { status: st };
  return null;
}

async function cbFetchStreamFromWorker(slug) {
  const base = 'https://chaturbate.com/';
  const tries = [];
  const note = (ep, r, j, hit, err) => tries.push({
    ep, st: r ? r.status : 0,
    rs: j && typeof j.room_status === 'string' ? j.room_status.slice(0, 20) : '',
    hit: hit ? (hit.url ? 'url' : 'status') : '',
    err: err ? String(err).slice(0, 40) : ''
  });
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 6000);
    const r = await fetch(base + 'api/chatvideocontext/' + encodeURIComponent(slug) + '/', {
      credentials: 'include', signal: ctl.signal,
      headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }
    });
    clearTimeout(t);
    let j = null, hit = null, perr = '';
    if (r.ok) { try { j = await r.json(); hit = cbPickStream(j); } catch (e) { perr = 'json'; } }
    note('ctx', r, j, hit, perr);
    if (hit) return { hit, tries };
  } catch (e) { note('ctx', null, null, null, e && e.name || 'err'); }
  try {
    let csrf = null;
    try {
      const c = chrome.cookies && await chrome.cookies.get({ url: base, name: 'csrftoken' });
      csrf = c && c.value;
    } catch (e) { /* no cookies permission */ }
    const headers = {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Requested-With': 'XMLHttpRequest',
      'Accept': 'application/json'
    };
    if (csrf) headers['X-CSRFToken'] = csrf;
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 6000);
    const r = await fetch(base + 'get_edge_hls_url_ajax/', {
      method: 'POST', credentials: 'include', headers, signal: ctl.signal,
      body: 'room_slug=' + encodeURIComponent(slug)
    });
    clearTimeout(t);
    let j = null, hit = null, perr = '';
    if (r.ok) { try { j = await r.json(); hit = cbPickStream(j); } catch (e) { perr = 'json'; } }
    note('ajax' + (csrf ? '+csrf' : ''), r, j, hit, perr);
    if (hit) return { hit, tries };
  } catch (e) { note('ajax', null, null, null, e && e.name || 'err'); }
  return { hit: null, tries };
}

// "tab ctx 200 public url; tab ajax+csrf 403" (diagnostic text, no URLs).
function cbFmtTries(where, tries) {
  if (!Array.isArray(tries) || !tries.length) return where + ' none';
  return tries.map((t) => [where, t.ep, t.st || 'ERR', t.rs, t.hit, t.err].filter(Boolean).join(' ')).join('; ');
}

async function resolveChaturbateStream(slug, tab, diag) {
  diag = diag || [];
  let hit = null;
  try {
    if (tab && tab.id != null && isChaturbateFamilyUrl(tab.url || '')) {
      const res = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: cbFetchStreamInPage,
        args: [slug]
      });
      const r = res && res[0] ? res[0].result : null;
      hit = r ? r.hit : null;
      diag.push(cbFmtTries('tab', r && r.tries));
    } else {
      diag.push('tab skipped (not a room site tab)');
    }
  } catch (e) { hit = null; diag.push('tab inject failed ' + String(e && e.message || e).slice(0, 60)); }
  if (!hit) {
    try {
      const r = await cbFetchStreamFromWorker(slug);
      hit = r.hit;
      diag.push(cbFmtTries('bg', r.tries));
    } catch (e) { hit = null; diag.push('bg failed ' + String(e && e.message || e).slice(0, 60)); }
  }
  if (hit && hit.status && !CB_OFFLINE.has(String(hit.status).toLowerCase())) {
    // Unknown status (e.g. age gate text): let the room URL path handle it.
    diag.push('status ' + String(hit.status).slice(0, 20) + ' -> room url');
    return null;
  }
  return hit || null;
}

function cbParseMaster(text, baseUrl) {
  if (typeof text !== 'string' || !/#EXT-X-STREAM-INF/i.test(text)) return null;
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const abs = (u) => { try { return new URL(u, baseUrl).href; } catch (e) { return null; } };
  const attr = (line, name) => {
    const m = new RegExp('(?:^|[,:])' + name + '=("([^"]*)"|[^,]*)', 'i').exec(line);
    return m ? (m[2] !== undefined ? m[2] : m[1]) : null;
  };
  let best = -1, bestBw = -1;
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!/^#EXT-X-STREAM-INF/i.test(lines[i])) continue;
    const next = lines[i + 1].trim();
    if (!next || next[0] === '#') continue;
    const bw = parseInt(attr(lines[i], 'BANDWIDTH'), 10) || 0;
    if (bw > bestBw) { best = i; bestBw = bw; }
  }
  if (best < 0) return null;
  const video = abs(lines[best + 1].trim());
  if (!video || !isHttpUrl(video)) return null;
  const out = { video, audio: null, bandwidth: bestBw > 0 ? bestBw : null,
    resolution: attr(lines[best], 'RESOLUTION'), codecs: attr(lines[best], 'CODECS'),
    frameRate: attr(lines[best], 'FRAME-RATE') };
  const group = attr(lines[best], 'AUDIO');
  if (group) {
    let pick = null;
    for (const l of lines) {
      if (!/^#EXT-X-MEDIA/i.test(l) || !/TYPE=AUDIO/i.test(l)) continue;
      if (attr(l, 'GROUP-ID') !== group) continue;
      const uri = attr(l, 'URI');
      if (!uri) continue;
      if (!pick || (/DEFAULT=YES/i.test(l) && !/DEFAULT=YES/i.test(pick.line))) pick = { line: l, uri };
    }
    if (pick) {
      const a = abs(pick.uri);
      if (a && isHttpUrl(a)) out.audio = a;
    }
  }
  return out;
}

// ---- 1.11.16: pass every quality to the helper ----
// Make every URI in the master absolute (variant lines and URI="..."), so the
// helper can rebuild it without knowing the master's URL.
function cbAbsoluteMaster(text, baseUrl) {
  if (typeof text !== 'string') return null;
  const abs = (u) => { try { return new URL(u.trim(), baseUrl).href; } catch (e) { return u; } };
  return text.replace(/\r\n?/g, '\n').split('\n').map((l) => {
    if (!l.trim()) return '';
    if (l[0] === '#') return l.replace(/URI="([^"]+)"/g, (m, u) => 'URI="' + abs(u) + '"');
    return abs(l);
  }).join('\n');
}

// UTF-8 -> base64url without padding (goes in the #gp_master= fragment).
function cbBase64Url(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x2000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x2000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ---- 1.11.13: fetch the (single-use) token master INSIDE Chrome ----
// 1.11.14: the token master is single-use, and a request made from the room
// tab (credentials 'include', cross-origin to the CDN) reaches the server and
// spends the token while the CORS check hides the answer (JS sees TypeError).
// So it is fetched exactly ONCE, from the service worker (host permissions,
// no CORS), without credentials. Never fetched from a tab, never retried.
async function cbFetchMasterOnce(masterUrl, diag, label) {
  diag = diag || [];
  label = label || 'master';
  let res;
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 8000);
    const r = await fetch(masterUrl, { credentials: 'omit', cache: 'no-store', signal: ctl.signal });
    clearTimeout(t);
    const text = await r.text();
    res = { st: r.status, ok: r.ok, text };
  } catch (e) {
    res = { st: 0, ok: false, err: String(e && e.name || 'err').slice(0, 40) };
  }
  const snip = (t) => t ? ' [' + t.replace(/\s+/g, ' ').slice(0, 60) + ']' : '';
  if (res.ok && res.text && /#EXTM3U/i.test(res.text)) {
    const pair = cbParseMaster(res.text, masterUrl);
    // 1.11.16: keep the whole master (all qualities + audio renditions), URIs made absolute.
    if (pair) pair.master = cbAbsoluteMaster(res.text, masterUrl);
    diag.push(label + ' bg ' + res.st + (pair ? ' parsed' : ' unparsed'));
    return { pair, reason: pair ? null : 'playlist not recognised' + snip(res.text) };
  }
  const why = res.st ? String(res.st) + snip(res.text) : (res.err || 'ERR');
  diag.push(label + ' bg ' + why);
  return { pair: null, reason: res.st ? 'HTTP ' + why : why };
}

// Fragment sent with the video chunklist; the helper builds the one-variant
// master from it. Pure.
function buildCbPairUrl(pair, room, diagText, bridgeKey) {
  let url = pair.video;
  if (pair.audio) url = withGpParam(url, 'gp_audio', pair.audio);
  if (isCleanHttpUrl(room)) url = withGpParam(url, 'gp_source', room);
  if (diagText) url = withGpParam(url, 'gp_diag', diagText);
  if (bridgeKey && /^[a-f0-9]{32}$/.test(bridgeKey)) url = withGpParam(url, 'gp_bridge', bridgeKey);
  // 1.11.16: the whole master, so GridPlayer lists every quality.
  if (pair.master && /^#EXTM3U/.test(pair.master.trim()) && pair.master.length < 24000) url = withGpParam(url, 'gp_master', cbBase64Url(pair.master));
  if (pair.bandwidth) url = withGpParam(url, 'gp_bw', pair.bandwidth);
  if (pair.resolution && /^\d{2,5}x\d{2,5}$/.test(pair.resolution)) url = withGpParam(url, 'gp_res', pair.resolution);
  if (pair.codecs && /^[A-Za-z0-9.,]{3,80}$/.test(pair.codecs)) url = withGpParam(url, 'gp_codecs', pair.codecs);
  if (pair.frameRate && /^\d{1,3}(\.\d{1,3})?$/.test(pair.frameRate)) url = withGpParam(url, 'gp_fps', pair.frameRate);
  return url;
}

// ---- 1.11.15: "Chrome as fetcher" bridge (see offscreen.js) ----
// The CDN only answers Chrome itself, so the helper asks Chrome to fetch the
// chunklists and segments. An offscreen document (it is not shut down like
// the service worker) long-polls the helper on 127.0.0.1:47811-47830; the
// random key in #gp_bridge= ties it to the helper instance just launched.
function cbNewBridgeKey() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

async function cbEnsureOffscreen() {
  if (!(await cbSpecialEnabled())) return false;
  if (!chrome.offscreen || !chrome.offscreen.createDocument) return false;
  try {
    if (chrome.offscreen.hasDocument && await chrome.offscreen.hasDocument()) return true;
  } catch (e) { /* older Chrome: just try to create */ }
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['WORKERS'],
      justification: 'Fetches live stream parts for the local GridPlayer helper'
    });
    return true;
  } catch (e) {
    return /single offscreen|only a single|already/i.test(String(e && e.message || e));
  }
}

// Start a bridge for `key`. Returns a short diag string.
async function cbStartBridge(key) {
  if (!(await cbSpecialEnabled())) return 'bridge: Chaturbate special mode off';
  if (!(await cbEnsureOffscreen())) return 'bridge unavailable (no offscreen document)';
  for (let i = 0; i < 10; i++) {
    try {
      const r = await chrome.runtime.sendMessage({ type: 'gp-bridge-add', target: 'offscreen', key });
      if (r && r.ok) return 'bridge started';
    } catch (e) { /* offscreen page still loading */ }
    await new Promise((res) => setTimeout(res, 150));
  }
  return 'bridge: offscreen document did not answer';
}

// Short summary for gp_diag / cbDiag. No URLs, no tokens.
function cbDiagText(diag, outcome) {
  const t = (diag || []).concat(outcome ? ['=> ' + outcome] : []).join(' | ');
  return t.length > 380 ? t.slice(0, 380) + '...' : t;
}

// Keep the last 20 entries in chrome.storage.local.cbDiag.
async function cbDiagSave(room, text) {
  try {
    const cur = (await chrome.storage.local.get('cbDiag')).cbDiag;
    const list = Array.isArray(cur) ? cur : [];
    list.push({ t: new Date().toISOString(), room: room || '', text });
    await chrome.storage.local.set({ cbDiag: list.slice(-20) });
  } catch (e) { /* storage unavailable */ }
}

// Unused by default. Kept so the old token-master fetch can be restored.
// Do not call this on a public room unless you intend to consume the token.
async function resolveChaturbateRoomViaAjax(slug) {
  try {
    const body = new URLSearchParams({ room_slug: slug });
    const resp = await fetch('https://chaturbate.com/get_edge_hls_url_ajax/', {
      method: 'POST',
      body,
      credentials: 'omit',
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
        'Accept': 'application/json'
      }
    });
    if (resp.ok) {
      const j = await resp.json();
      if (j && j.success && isHttpUrl(j.url)) return { url: j.url };
      if (j && j.room_status && j.room_status !== 'public') return { status: String(j.room_status) };
    }
  } catch (e) {
    console.warn('GridPlayer: chaturbate endpoint failed:', e);
  }
  return null;
}

async function resolveSite(url, tab) {
  const slug = chaturbateRoomFromUrl(url);
  if (slug && !(await cbSpecialEnabled())) {
    // 1.11.18: special mode off -> plain room page, like any yt-dlp site.
    return { url: canonicalChaturbateRoomUrl(slug) };
  }
  if (slug) {
    const room = canonicalChaturbateRoomUrl(slug);
    const diag = [];
    const hit = await resolveChaturbateStream(slug, tab, diag);
    if (hit && hit.url) {
      let r = await cbFetchMasterOnce(hit.url, diag, 'master');
      if (!r.pair) {
        // This token may already be spent: get a NEW one (redo the room lookup
        // once) and fetch that new master once. The old token is never retried.
        diag.push('retry: new token');
        const hit2 = await resolveChaturbateStream(slug, tab, diag);
        if (hit2 && hit2.url && hit2.url !== hit.url) {
          r = await cbFetchMasterOnce(hit2.url, diag, 'master2');
        } else if (hit2 && hit2.url) {
          diag.push('retry: same token again, not fetched');
        } else if (hit2 && hit2.status) {
          diag.push('retry: room ' + hit2.status);
        } else {
          diag.push('retry: no new stream');
        }
      }
      if (r.pair) {
        return { url: r.pair.video, cbStream: true, cbRoom: room, cbPair: r.pair, cbDiag: diag };
      }
      // Never hand on the (spent) raw token master or fall back to the room page.
      return { cbFailed: r.reason || 'unknown error', cbDiag: diag, cbRoom: room };
    }
    if (hit && hit.status) { diag.push('room ' + hit.status); return { status: hit.status, cbDiag: diag, cbRoom: room }; }
    // 1.11.14: the room page never plays in GridPlayer, so no room-page fallback.
    return { cbFailed: 'could not find the stream for this room', cbDiag: diag, cbRoom: room };
  }
  const sc = stripchatRoomFromUrl(url);
  if (sc) return resolveStripchatRoom(sc);
  return null;
}

// ---------- site resolver: Stripchat / xhamsterlive (same platform) ----------
// The room page is server-rendered with window.__PRELOADED_STATE__, which has
// the numeric stream name; the HLS master is public and un-tokenised:
//   https://edge-hls.<hlsStreamHost>/hls/<id>/master/<id>_auto.m3u8
// Its variants need Mouflon "psch/pkey" query params and list obfuscated
// segment URLs, which the GridPlayerOpen helper handles (plain GridPlayer
// cannot play the raw master).
const SC_HOST = /(^|\.)(stripchat\.(com|global|xxx|org)|xhamsterlive\.(com|xxx|org|global))$/i;
const SC_NOT_ROOMS = new Set([
  'men', 'trans', 'couples', 'girls', 'login', 'signup', 'about', 'terms', 'privacy',
  '2257', 'parental-control', 'api', 'favorites', 'top', 'tag', 'tags', 'search', 'new',
  'popular', 'cams', 'videos', 'vr', 'blog', 'support', 'help', 'contact', 'studios',
  'models', 'promo', 'user', 'profile', 'settings', 'my', 'cam2cam', 'feed', 'albums',
  'manifest.json', 'robots.txt', 'sitemap.xml'
]);

function stripchatRoomFromUrl(url) {
  let u;
  try { u = new URL(url); } catch (e) { return null; }
  if (!/^https?:$/.test(u.protocol) || !SC_HOST.test(u.hostname)) return null;
  const segs = u.pathname.split('/').filter(Boolean);
  if (segs.length !== 1) return null;
  const slug = segs[0];
  if (!/^[A-Za-z0-9_.-]{2,60}$/.test(slug) || SC_NOT_ROOMS.has(slug.toLowerCase())) return null;
  return { slug, origin: u.origin };
}

// Parse the JSON object literal starting at text[i] === '{' (string-aware).
function jsonObjectAt(text, i) {
  let depth = 0, inStr = false, esc = false;
  for (let j = i; j < text.length; j++) {
    const c = text[j];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return text.slice(i, j + 1);
  }
  return null;
}

// -> { url } | { status } | null
async function resolveStripchatRoom(room) {
  try {
    const resp = await fetch(room.origin + '/' + encodeURIComponent(room.slug), {
      credentials: 'omit',
      headers: { 'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8' }
    });
    if (!resp.ok) return null;
    const html = await resp.text();
    const sm = /__PRELOADED_STATE__\s*=\s*\{/.exec(html);
    if (!sm) return null;
    const b = sm.index + sm[0].length - 1;
    const state = JSON.parse(jsonObjectAt(html, b));
    const vc = state.viewCam || {};
    const model = (state.viewCamBase && state.viewCamBase.model) || vc.model || {};
    const id = String(vc.streamName || '').match(/^\d+$/) ? String(vc.streamName) : null;
    if (!id) return null;
    const status = String(model.status || '');
    if (status && status !== 'public') return { status };
    if (vc.isCamAvailable === false || model.isLive === false) return { status: 'offline' };
    // The helper fetches the HLS master; hand it the room page so the
    // loopback URL can be /stripchat/<room>.m3u8 (or /xhamsterlive/<room>.m3u8)
    // and the playlist can carry the source page as SESSION-DATA.
    return { url: room.origin + '/' + encodeURIComponent(room.slug) };
  } catch (e) {
    console.warn('GridPlayer: stripchat room lookup failed:', e);
    return null;
  }
}


// ---------- xHamster video pages: yt-dlp broken -> use the page's HLS master ----------
// Since 2026-12-07 yt-dlp's XHamster extractor fails ("Skipping format ...:
// invalid ciphertext", then "No video formats found"): xHamster changed how
// its stream URLs are scrambled. The video page HTML still carries the HLS
// master the browser preloads:
//   <link rel="preload" href="https://video-nss.xhcdn.com/<sig>,<exp>/media=hls4/multi=.../_TPL_.av1.mp4.m3u8" as="fetch">
// The same master with _TPL_.h264.mp4.m3u8 lists the H.264 renditions
// (MPEG-TS, H.264 + AAC), which is the safer codec for GridPlayer. Both play
// without a Referer. xHamsterLive (cams, Stripchat platform) is not matched.
const XH_VIDEO_HOST = /(^|\.)(xhamster\.(?:com|one|desi)|xhms\.pro|xhamster\d+\.(?:com|desi)|xhday\.com|xhvid\.com)$/i;

// -> video id (lower case) for an xHamster VIDEO page, else null.
function xhamsterVideoId(url) {
  let u;
  try { u = new URL(url); } catch (e) { return null; }
  if (!/^https?:$/.test(u.protocol) || !XH_VIDEO_HOST.test(u.hostname)) return null;
  let m = /^\/videos\/(?:[^/]*-)?([a-z0-9]+)\/?$/i.exec(u.pathname);
  if (m) return m[1].toLowerCase();
  m = /^\/movies\/([a-z0-9]+)\/[^/]*\.html$/i.exec(u.pathname);
  if (m) return m[1].toLowerCase();
  return null;
}

// yt-dlp / Streamlink pages that are currently broken and should be replaced
// by the stream the browser itself plays (or that the page advertises).
function isBrokenYtdlpPage(url) {
  return !!xhamsterVideoId(url);
}

const XH_CDN_HOST = /(^|\.)(xhcdn\.com|ahcdn\.com)$/i;
// .../media=hls4/multi=.../<a>/<b>/<c>/<quality|_TPL_>.<codec>.mp4.m3u8
const XH_HLS_FILE = /^(.*\/)(\d{3,4}p|_TPL_)\.(av1|h264)\.mp4\.m3u8$/i;

function xhHlsParts(url) {
  let u;
  try { u = new URL(url); } catch (e) { return null; }
  if (!XH_CDN_HOST.test(u.hostname)) return null;
  if (/\/prerolls?\//i.test(u.pathname) || /\/preview/i.test(u.pathname)) return null;
  if (!/\/media=hls\d*\//i.test(u.pathname)) return null;
  const m = XH_HLS_FILE.exec(u.pathname);
  if (!m) return null;
  return { dir: u.origin + m[1], quality: m[2].toLowerCase(), codec: m[3].toLowerCase() };
}

function xhMasterUrl(dir, codec) {
  return dir + '_TPL_.' + codec + '.mp4.m3u8';
}


function decodeHtmlAttr(s) {
  return String(s || '').replace(/&amp;/g, '&').replace(/&#38;/g, '&');
}

// -> { masters: [hls master urls], mp4s: [noscript progressive mp4 urls] }
function xhStreamsFromHtml(html) {
  const out = { masters: [], mp4s: [] };
  if (!html) return out;
  const linkRe = /<link\b[^>]*\brel=["']?preload["']?[^>]*>/gi;
  let m;
  while ((m = linkRe.exec(html))) {
    const h = /\bhref=["']([^"']+)["']/i.exec(m[0]);
    if (!h) continue;
    const url = decodeHtmlAttr(h[1]);
    const parts = xhHlsParts(url);
    if (parts && !out.masters.includes(url)) out.masters.push(url);
  }
  // Any other plain master in the HTML (attribute order differs).
  const anyRe = /https?:\/\/[a-z0-9.-]*(?:xhcdn|ahcdn)\.com\/[^\s"'<>\\]*\/_TPL_\.(?:av1|h264)\.mp4\.m3u8/gi;
  while ((m = anyRe.exec(html))) {
    const url = decodeHtmlAttr(m[0]);
    if (xhHlsParts(url) && !out.masters.includes(url)) out.masters.push(url);
  }
  for (const n of html.match(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi) || []) {
    const mp4Re = /https?:\/\/[a-z0-9.-]*(?:xhcdn|ahcdn)\.com\/[^\s"'<>\\]*\/(\d{3,4})p\.h264\.mp4/gi;
    let k;
    while ((k = mp4Re.exec(n))) {
      const url = decodeHtmlAttr(k[0]);
      if (!out.mp4s.some((x) => x.url === url)) out.mp4s.push({ url, height: +k[1] });
    }
  }
  out.mp4s.sort((a, b) => b.height - a.height);
  return out;
}

async function fetchTextWithTimeout(url, ms, opts) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, Object.assign({ signal: ctl.signal, redirect: 'follow' }, opts || {}));
    if (!r.ok) return null;
    return await r.text();
  } catch (e) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function xhIsMasterPlaylist(url) {
  const txt = await fetchTextWithTimeout(url, 4000, { credentials: 'omit' });
  return !!txt && /#EXT-X-STREAM-INF/i.test(txt);
}

// Prefer the H.264 master (same path, codec swapped); fall back to the
// advertised (AV1) master.
async function xhPreferH264Master(masterUrl) {
  const parts = xhHlsParts(masterUrl);
  if (!parts) return null;
  const h264 = xhMasterUrl(parts.dir, 'h264');
  if (await xhIsMasterPlaylist(h264)) return h264;
  const orig = xhMasterUrl(parts.dir, parts.codec);
  if (orig !== h264 && await xhIsMasterPlaylist(orig)) return orig;
  return null;
}

// Sniffed HLS playlists in this tab that belong to xHamster's own player
// (not preroll ads). Only used when the tab itself is the video page.
function xhSniffedMasters(list) {
  const out = [];
  for (const s of (list || []).slice().sort((a, b) => b.time - a.time)) {
    if (s.type !== 'hls') continue;
    const parts = xhHlsParts(s.url);
    if (!parts) continue;
    const master = xhMasterUrl(parts.dir, parts.codec);
    if (!out.includes(master)) out.push(master);
  }
  return out;
}

// -> { url, kind } | null
async function resolveXhamsterVideo(pageUrl, tab) {
  const candidates = [];
  const mp4s = [];

  // 1. Fetch the video page itself: its preload link is always for THIS
  //    video (a sniffed playlist in the tab could be from an earlier video
  //    if the site navigated without a full reload).
  const html = await fetchTextWithTimeout(pageUrl, 8000, {
    credentials: 'include',
    headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' }
  });
  const found = xhStreamsFromHtml(html);
  for (const h of found.masters) candidates.push(h);
  for (const x of found.mp4s) mp4s.push(x);

  // 2. Nothing in the fetched HTML: if this tab is that video page, read
  //    the preload link from the live DOM and the playlists webRequest saw.
  const sameTab = tab && xhamsterVideoId(tab.url) &&
    xhamsterVideoId(tab.url) === xhamsterVideoId(pageUrl);
  if (!candidates.length && sameTab) {
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => Array.from(document.querySelectorAll('link[rel="preload"][href]'))
          .map((l) => l.href).filter((h) => /_TPL_\.(av1|h264)\.mp4\.m3u8/i.test(h))
      });
      for (const row of res || []) {
        for (const h of (row && row.result) || []) {
          if (xhHlsParts(h) && !candidates.includes(h)) candidates.push(h);
        }
      }
    } catch (e) { /* no scripting access */ }
    for (const h of xhSniffedMasters(tabs.get(tab.id))) {
      if (!candidates.includes(h)) candidates.push(h);
    }
  }

  for (const c of candidates) {
    const best = await xhPreferH264Master(c);
    if (best) return { url: best, kind: 'hls' };
  }
  // 3. Last resort: the progressive MP4 in the page's <noscript> (max 480p).
  if (mp4s.length) return { url: mp4s[0].url, kind: 'video' };
  return null;
}

// ---------- generic fallback: sniff a link in a background tab ----------
const SNIFF_TIMEOUT_MS = 12000;
const VIDEO_GRACE_MS = 3000;
const ownedTabs = new Set();   // tab ids this extension opened (the only ones it may close)

async function getOption(name, def) {
  try {
    const o = await chrome.storage.local.get(name);
    return name in o ? o[name] : def;
  } catch (e) { return def; }
}

function bestFinished(list, startedAt) {
  if (!list || !list.length) return null;
  const hls = list.filter((s) => s.type === 'hls');
  if (hls.length) {
    const pick = pickBest(hls);
    // A lone variant may mean the master is still loading: give it a moment.
    const lone = HLS_VARIANT.test(pathOf(pick));
    if (!lone || Date.now() - Math.min(...hls.map((v) => v.time)) >= 1500) return pick;
    return null;
  }
  const dash = list.filter((s) => s.type === 'dash');
  if (dash.length) return pickBest(dash);
  const vids = list.filter((s) => s.type === 'video');
  if (vids.length && Date.now() - Math.min(...vids.map((v) => v.time)) >= VIDEO_GRACE_MS) {
    return pickBest(vids);
  }
  return null;
}

async function sniffViaBackgroundTab(url) {
  let created = null;
  try {
    created = await chrome.tabs.create({ url, active: false });
    ownedTabs.add(created.id);
    chrome.tabs.update(created.id, { muted: true }).catch(() => {});
    const startedAt = Date.now();
    while (Date.now() - startedAt < SNIFF_TIMEOUT_MS) {
      await new Promise((r) => setTimeout(r, 300));
      chrome.tabs.update(created.id, { muted: true }).catch(() => {});
      const hit = bestFinished(tabs.get(created.id), startedAt);
      if (hit) return hit;
    }
    // Last chance: a plain video seen but still inside the grace window.
    const list = tabs.get(created.id) || [];
    const vids = list.filter((s) => s.type === 'video');
    return vids.length ? pickBest(vids) : null;
  } catch (e) {
    console.error('GridPlayer: background sniff failed:', e);
    return null;
  } finally {
    if (created && ownedTabs.has(created.id)) {
      ownedTabs.delete(created.id);
      try { await chrome.tabs.remove(created.id); } catch (e) { /* already gone */ }
      clearTab(created.id);
    }
  }
}

function showResolving(tabId) {
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#ef6c00' }).catch(() => {});
  chrome.action.setBadgeText({ tabId, text: '…' }).catch(() => {});
  chrome.action.setTitle({ tabId, title: 'Resolving stream…' }).catch(() => {});
  try {
    chrome.notifications.create({
      type: 'basic', iconUrl: 'icon128.png',
      title: 'Send to GridPlayer', message: 'Resolving stream…'
    }, () => { void chrome.runtime.lastError; });
  } catch (e) {}
}

// Turn a page-ish URL into a stream when possible.
// Returns { url, resolvedKind?, note? }
async function upgradeToStream(resolved, tab) {
  const url = resolved.url;
  const out = { url, note: null, blocked: null };
  if (!resolved.resolvable && !resolved.siteOnly) return out;
  if (!isHttpUrl(url) || looksLikeStream(url)) return out;

  const site = await resolveSite(url, tab);
  if (site && site.cbFailed) {
    out.blocked = `Couldn't load stream: ${site.cbFailed}`;
    out.cbFailed = true;
    out.cbDiag = site.cbDiag; out.cbRoom = site.cbRoom;
    return out;
  }
  if (site && site.url) {
    out.url = site.url;
    // Chaturbate is a room page (GridPlayer/yt-dlp); Stripchat is an HLS master.
    out.kind = (chaturbateRoomFromUrl(site.url) || stripchatRoomFromUrl(site.url)) ? null : 'hls';
    if (site.cbStream) { out.cbStream = true; out.cbRoom = site.cbRoom; }
    if (site.cbDiag) { out.cbDiag = site.cbDiag; out.cbRoom = site.cbRoom; }
    if (site.cbPair) { out.cbPair = site.cbPair; out.url = site.cbPair.video; }
    return out;
  }
  if (site && site.status) {
    out.blocked = `Room is ${site.status}`;
    if (site.cbDiag) { out.cbDiag = site.cbDiag; out.cbRoom = site.cbRoom; }
    return out;
  }

  // Broken yt-dlp site (xHamster videos since 2026-12-07): send the HLS
  // master from the page instead of the page URL.
  if (isBrokenYtdlpPage(url)) {
    let hit = null;
    try { hit = await resolveXhamsterVideo(url, tab); } catch (e) {
      console.warn('GridPlayer: xHamster stream lookup failed:', e);
    }
    if (hit) {
      out.url = hit.url;
      out.kind = hit.kind;
      return out;
    }
    out.note = 'No xHamster stream found, sent page link';
  }

  // yt-dlp / Streamlink already know this page: send the URL as-is and do
  // not sniff it in a background tab (GridPlayer will resolve it).
  if (isYtdlpPassThrough(url)) {
    out.kind = null;
    return out;
  }

  if (resolved.siteOnly) return out;
  if (!(await getOption('resolveViaTab', true))) return out;

  showResolving(tab.id);
  const found = await sniffViaBackgroundTab(url);
  updateBadge(tab.id);
  if (found) { out.url = found; return out; }
  out.note = 'No stream found, sent link';
  return out;
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== MENU_ID) return;
  if (await tryOpenSourcePage(tab)) return;
  if (!tab || tab.id == null) return;
  if (!loaded) await loadP;

  const resolved = await resolveTarget(info, tab);
  if (!resolved.url) {
    if (resolved.noUrlInSelection) {
      notify(tab.id, 'No URL in selection', 'Send to GridPlayer');
    }
    return;
  }

  const up = await upgradeToStream(resolved, tab);
  if (up.blocked) {
    if (up.cbDiag) cbDiagSave(up.cbRoom, cbDiagText(up.cbDiag, 'blocked: ' + up.blocked));
    notify(tab.id, up.cbFailed ? up.blocked : `${up.blocked} - nothing to play`, 'Send to GridPlayer');
    return;
  }
  const target = up.url;
  const kind = up.kind || kindOf(target, tab.id);
  const copied = await copyToClipboard(tab.id, stripGpAll(target));

  // Local auto-open is optional (gridplayer: helper on Windows/macOS/Linux).
  // Never let a protocol failure block the clipboard path (already done).
  // Referer proxy only when a special/whitelist route does not apply and
  // the media host actually needs a Referer (play.php, or a failed no-Referer probe).
  const referer = resolved.referer || originReferer(info.frameUrl || info.pageUrl || tab.url);
  let needsReferer = !!resolved.needsReferer;
  if (!needsReferer) {
    try { needsReferer = await mediaNeedsReferer(target, referer); } catch (e) { needsReferer = false; }
  }
  let decided;
  let cbOutcome = null;
  if (up.cbPair) {
    // Master fetched in Chrome: video + audio chunklists go to the helper,
    // which builds the one-variant master on loopback.
    cbOutcome = "chunklist pair" + (up.cbPair.audio ? " +audio" : " video only") + (up.cbPair.master ? " all qualities" : "");
    // Chrome fetches the parts for the helper (the CDN refuses other clients).
    const bridgeKey = cbNewBridgeKey();
    up.cbDiag = up.cbDiag || [];
    up.cbDiag.push(await cbStartBridge(bridgeKey));
    const pairUrl = buildCbPairUrl(up.cbPair, up.cbRoom, cbDiagText(up.cbDiag, cbOutcome), bridgeKey);
    decided = chooseOpenRoute(pairUrl, {});
  } else {
    decided = chooseOpenRoute(target, {
      referer, needsReferer, onMedia: !!(resolved.onMedia || up.onMedia)
    });
  }
  // Sniffed/direct stream that is not the page itself: remember the page in
  // the fragment so "Open Source Page" works if the stream is opened in Chrome.
  let openUrl = decided.openUrl;
  if (decided.route === 'sniffed' || decided.route === 'referer-proxy') {
    openUrl = withGpSource(openUrl, sourcePageForTarget(resolved, info, tab));
  } else if (decided.route !== 'cbpair' && up.cbStream && /^https?:/i.test(openUrl)) {
    // Fresh room stream resolved in the browser: remember the room page
    // (the thumbnail's room, not the listing page).
    openUrl = withGpSource(openUrl, up.cbRoom);
  }
  if (up.cbDiag) {
    if (!cbOutcome) {
      cbOutcome = decided.route === 'mmcdn' ? 'raw token master (master fetch in Chrome failed)'
        : decided.route === 'chaturbate' ? 'room page (stream lookup failed)' : decided.route;
    }
    const text = cbDiagText(up.cbDiag, cbOutcome);
    cbDiagSave(up.cbRoom, text);
    if (decided.route !== 'cbpair') openUrl = withGpParam(openUrl, 'gp_diag', text);
  }
  let opened = false;
  try {
    const platform = await chrome.runtime.getPlatformInfo();
    if (platform && (platform.os === 'win' || platform.os === 'mac' || platform.os === 'linux')) {
      opened = await tryOpenProtocol(tab.id, openUrl);
    }
  } catch (e) {
    console.error('GridPlayer: platform/protocol step failed:', e);
  }

  const label = kindLabel(kind);
  const bits = [];
  bits.push(copied ? `Copied ${label}` : `Could not copy ${label}`);
  if (up.note) bits.push(up.note);
  if (opened) bits.push('Opening GridPlayer…');
  notify(tab.id, bits.join('. '), 'Send to GridPlayer');
});

// ---------- "Open Source Page" on our own loopback playlists ----------
// The helper writes `#EXT-X-SEND-TO-GRIDPLAYER:SOURCE=<page url>` right after
// #EXTM3U in the playlists it generates itself. When the active tab shows such
// a playlist on 127.0.0.1 (directly, or inside an HLS-player extension page
// that carries the URL), the single menu item's title becomes
// "Open Source Page" instead of "Open in GridPlayer", and clicking it opens
// the source page in that tab.
const SOURCE_MARKER = '#EXT-X-SEND-TO-GRIDPLAYER:SOURCE=';
const sourceByTab = new Map();   // tabId -> { tabUrl, sourceUrl }
let sourceRefreshSeq = 0;

// Local playlist URL for a tab URL, or null. Pure.
function extractLocalM3u8Url(tabUrl) {
  if (!tabUrl || typeof tabUrl !== 'string') return null;
  const direct = /^http:\/\/127\.0\.0\.1:\d+\/.*\.m3u8(?:[?#].*)?$/i;
  if (direct.test(tabUrl)) return tabUrl;
  // HLS player extension wrapper: chrome-extension://<id>/player.html#<url>
  // or ?src=<url>, raw or percent-encoded.
  if (!/^chrome-extension:\/\//i.test(tabUrl)) return null;
  const inner = /http:\/\/127\.0\.0\.1:\d+\/[^\s"'<>#&]*?\.m3u8(?:\?[^\s"'<>#&]*)?/i;
  let text = tabUrl;
  for (let i = 0; i < 3; i++) {
    const m = inner.exec(text);
    if (m) return m[0];
    let next;
    try { next = decodeURIComponent(text); } catch (e) { return null; }
    if (next === text) return null;
    text = next;
  }
  return null;
}

// Source page URL from a playlist's text, or null. Pure.
function parseSourceFromM3u8(text) {
  if (!text || typeof text !== 'string') return null;
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const l = line.trim();
    if (l.length <= SOURCE_MARKER.length || l.slice(0, SOURCE_MARKER.length) !== SOURCE_MARKER) continue;
    const url = l.slice(SOURCE_MARKER.length).trim();
    if (!/^https?:\/\/[^\s\x00-\x1f\x7f]+$/i.test(url)) return null;
    try { new URL(url); } catch (e) { return null; }
    return url;
  }
  return null;
}

// Source page from a #gp_source=<url> fragment, or null. Pure.
// Works on a direct tab URL and on chrome-extension:// HLS player wrappers
// whose hash/query carries the stream URL (raw or percent-encoded).
function extractSourceFromFragment(tabUrl) {
  if (!tabUrl || typeof tabUrl !== 'string') return null;
  const isWrapper = /^chrome-extension:\/\//i.test(tabUrl);
  if (!isWrapper && !/^https?:\/\//i.test(tabUrl)) return null;
  const re = /(?:^|[#&?])gp_source=([^&#\s]*)/i;
  let text = tabUrl;
  for (let i = 0; i < 4; i++) {
    const hash = text.indexOf('#');
    // Direct URLs: only look in the fragment. Wrappers: the stream URL may sit
    // in the wrapper's query, so scan the whole string.
    const scope = isWrapper ? text : (hash < 0 ? '' : text.slice(hash + 1));
    const m = re.exec(scope);
    if (m) {
      let v = m[1];
      try { v = decodeURIComponent(v); } catch (e) { return null; }
      return isCleanHttpUrl(v) ? v : null;
    }
    if (!isWrapper) return null;
    let next;
    try { next = decodeURIComponent(text); } catch (e) { return null; }
    if (next === text) return null;
    text = next;
  }
  return null;
}

async function fetchSourceUrl(m3u8Url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 2000);
  try {
    const res = await fetch(m3u8Url, { cache: 'no-store', signal: ctl.signal });
    if (!res.ok) return null;
    return parseSourceFromM3u8(await res.text());
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function setSourceMenuTitle(isSourcePage) {
  try {
    chrome.contextMenus.update(MENU_ID, { title: isSourcePage ? MENU_TITLE_SOURCE : MENU_TITLE_SEND },
      () => { void chrome.runtime.lastError; });
  } catch (e) { /* menu not created yet */ }
}

// Look at the active tab, fetch its playlist if it is one of ours (once per URL
// unless `force`), and set the menu item title.
async function refreshSourceMenu(force) {
  const seq = ++sourceRefreshSeq;
  let tab;
  try {
    const list = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    tab = list && list[0];
  } catch (e) { tab = null; }
  if (seq !== sourceRefreshSeq) return;
  if (!tab || tab.id == null) { setSourceMenuTitle(false); return; }
  const tabFull = tab.url || tab.pendingUrl || '';
  const fragSource = extractSourceFromFragment(tabFull);
  if (fragSource) {
    sourceByTab.set(tab.id, { tabUrl: tab.url, sourceUrl: fragSource });
    setSourceMenuTitle(true);
    return;
  }
  const local = extractLocalM3u8Url(tabFull);
  if (!local) {
    sourceByTab.delete(tab.id);
    setSourceMenuTitle(false);
    return;
  }
  let entry = sourceByTab.get(tab.id);
  if (force || !entry || entry.tabUrl !== tab.url) {
    const sourceUrl = await fetchSourceUrl(local);
    if (seq !== sourceRefreshSeq) return;
    entry = { tabUrl: tab.url, sourceUrl };
    sourceByTab.set(tab.id, entry);
  }
  setSourceMenuTitle(!!entry.sourceUrl);
}

chrome.tabs.onActivated.addListener(() => { refreshSourceMenu(); });
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url || changeInfo.status === 'complete') refreshSourceMenu(changeInfo.status === 'complete');
});
chrome.windows.onFocusChanged.addListener(() => { refreshSourceMenu(); });
chrome.tabs.onRemoved.addListener((tabId) => { sourceByTab.delete(tabId); });

// Called by the main menu click handler. Returns true if the click was handled
// as "Open Source Page"; false means run the normal Send to GridPlayer path.
async function tryOpenSourcePage(tab) {
  let t = tab;
  if (!t || t.id == null || !t.url) {
    try { t = (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0] || t; } catch (e) { /* keep t */ }
  }
  const tabUrl = (t && (t.url || t.pendingUrl)) || '';
  const fragSource = extractSourceFromFragment(tabUrl);
  if (fragSource) {
    if (t && t.id != null) chrome.tabs.update(t.id, { url: fragSource });
    else chrome.tabs.create({ url: fragSource });
    return true;
  }
  const local = extractLocalM3u8Url(tabUrl);
  if (!local) return false;
  let sourceUrl = null;
  const cached = t && t.id != null ? sourceByTab.get(t.id) : null;
  if (cached && cached.tabUrl === tabUrl && cached.sourceUrl) {
    sourceUrl = cached.sourceUrl;
  } else {
    // Service worker restarted (empty cache) or the tab changed: look again.
    sourceUrl = await fetchSourceUrl(local);
    if (t && t.id != null) sourceByTab.set(t.id, { tabUrl, sourceUrl });
  }
  if (!sourceUrl) return false;   // a local playlist we didn't make: normal send
  // Same-tab navigation; a new tab only if there is no tab to reuse.
  if (t && t.id != null) chrome.tabs.update(t.id, { url: sourceUrl });
  else chrome.tabs.create({ url: sourceUrl });
  return true;
}

// Service worker (re)start.
refreshSourceMenu();

// ---------- Auto-redirect extension stream links to their source page ----------
// Setting autoRedirectSource (default true) lives in chrome.storage.sync,
// mirrored to storage.local as a fallback. When on, a tab that opens one of
// our stream links (#gp_source=<page>, or a 127.0.0.1 playlist carrying
// #EXT-X-SEND-TO-GRIDPLAYER:SOURCE=) is sent straight to the source page.
let autoRedirectSource = true;
let autoRedirectLoaded = null;   // Promise resolved once the stored value is read

function storageArea(name) {
  try { return chrome.storage && chrome.storage[name]; } catch (e) { return null; }
}

async function loadAutoRedirectSetting() {
  const s = storageArea('sync');
  if (s) {
    try {
      const o = await s.get('autoRedirectSource');
      if ('autoRedirectSource' in o) return o.autoRedirectSource !== false;
    } catch (e) { /* fall back to local */ }
  }
  const l = storageArea('local');
  if (l) {
    try {
      const o = await l.get('autoRedirectSource');
      if ('autoRedirectSource' in o) return o.autoRedirectSource !== false;
    } catch (e) { /* default */ }
  }
  return true;
}

function ensureAutoRedirectLoaded() {
  if (!autoRedirectLoaded) {
    autoRedirectLoaded = loadAutoRedirectSetting().then((v) => { autoRedirectSource = v; });
  }
  return autoRedirectLoaded;
}
ensureAutoRedirectLoaded();

try {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (!changes || !changes.autoRedirectSource) return;
    if (areaName !== 'sync' && areaName !== 'local') return;
    const c = changes.autoRedirectSource;
    if (areaName === 'local') {
      // Only trust the local mirror if sync has no value of its own.
      const s = storageArea('sync');
      if (s) {
        s.get('autoRedirectSource').then((o) => {
          if (!('autoRedirectSource' in o)) autoRedirectSource = c.newValue !== false;
        }).catch(() => { autoRedirectSource = c.newValue !== false; });
        return;
      }
    }
    autoRedirectSource = c.newValue !== false;
  });
} catch (e) { /* storage events unavailable */ }

// Pure: may this tab URL be auto-redirected at all? Returns
// { kind: 'fragment', sourceUrl } | { kind: 'local' , localUrl } | null.
function autoRedirectCandidate(url) {
  if (!url || typeof url !== 'string') return null;
  const frag = extractSourceFromFragment(url);
  if (frag && frag !== url) return { kind: 'fragment', sourceUrl: frag };
  const local = extractLocalM3u8Url(url);
  if (local) return { kind: 'local', localUrl: local };
  return null;
}

const autoRedirectRecent = new Map();   // tabId -> { url, at }
const AUTO_REDIRECT_WINDOW_MS = 3000;

// Pure-ish duplicate guard: true if this (tabId, url) was already handled
// within the window. Records the attempt otherwise.
function autoRedirectSeen(tabId, url, now) {
  now = typeof now === 'number' ? now : Date.now();
  const prev = autoRedirectRecent.get(tabId);
  if (prev && prev.url === url && now - prev.at < AUTO_REDIRECT_WINDOW_MS) return true;
  autoRedirectRecent.set(tabId, { url, at: now });
  return false;
}

async function maybeAutoRedirect(tabId, url) {
  if (tabId == null || tabId < 0 || !url) return;
  const cand = autoRedirectCandidate(url);
  if (!cand) return;
  await ensureAutoRedirectLoaded();
  if (!autoRedirectSource) return;
  if (autoRedirectSeen(tabId, url)) return;
  let sourceUrl = null;
  if (cand.kind === 'fragment') {
    sourceUrl = cand.sourceUrl;
  } else {
    sourceUrl = await fetchSourceUrl(cand.localUrl);
    if (!sourceUrl || !autoRedirectSource) return;
    // The tab may have moved on while we fetched.
    try {
      const t = await chrome.tabs.get(tabId);
      const cur = t && (t.url || t.pendingUrl);
      if (cur && cur !== url && t.pendingUrl !== url) return;
    } catch (e) { return; }   // tab gone
  }
  if (!sourceUrl || sourceUrl === url) return;
  try { await chrome.tabs.update(tabId, { url: sourceUrl }); } catch (e) { /* tab gone */ }
}

chrome.tabs.onCreated.addListener((tab) => {
  if (!tab) return;
  maybeAutoRedirect(tab.id, tab.pendingUrl || tab.url);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo) return;
  if (changeInfo.url) maybeAutoRedirect(tabId, changeInfo.url);
  else if (changeInfo.status === 'loading' && tab) maybeAutoRedirect(tabId, tab.pendingUrl || tab.url);
});

chrome.tabs.onRemoved.addListener((tabId) => { autoRedirectRecent.delete(tabId); });
