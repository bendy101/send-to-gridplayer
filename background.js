const MENU_ID = 'send-to-gridplayer';
const MAX_PER_TAB = 20;

// ---------- context menu ----------
function createMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: 'Open in GridPlayer',
      contexts: ['page', 'link', 'video', 'audio', 'selection', 'frame']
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
    if (/mpegurl/i.test(contentType)) return 'hls';
    if (/dash\+xml/i.test(contentType)) return 'dash';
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

function isUsablePageLink(url, pageUrl, frameUrl) {
  if (!isHttpUrl(url)) return false;
  if (pageUrl && sameDocument(url, pageUrl)) return false;
  if (frameUrl && sameDocument(url, frameUrl)) return false;
  return true;
}

async function askContentContext(tabId, frameId) {
  const empty = { href: null, onLink: false, onMedia: false };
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
  try {
    importScripts('ytdlp-sites.js');
  } catch (e) {
    console.error('GridPlayer: failed to load yt-dlp site table:', e);
    // Avoid retrying on every click if the file is missing.
    self.isYtdlpSupportedUrl = function () { return false; };
  }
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
  ensureYtdlpSites();
  try {
    return typeof isYtdlpSupportedUrl === 'function' && isYtdlpSupportedUrl(url);
  } catch (e) {
    return false;
  }
}

async function resolveTarget(info, tab) {
  const pageUrl = info.pageUrl || tab.url || null;
  const frameUrl = info.frameUrl || null;
  const hadSelection = !!(info.selectionText && String(info.selectionText).trim());

  // (a) URL in selected text
  if (hadSelection) {
    const fromSel = urlFromSelection(info.selectionText);
    if (fromSel) return { url: fromSel, noUrlInSelection: false, resolvable: true };
  }

  const cs = await askContentContext(tab.id, info.frameId);

  // (b) linkUrl from Chrome, or from the content script when it points at
  //     a different document than the page (grid item → video page).
  // A big element under the cursor (main player, or a huge overlay) is not a
  // grid tile: skip link guesses there and fall through to sniffed streams.
  const bigPlayer = !!cs.big;
  const chromeLink = isHttpUrl(info.linkUrl) ? info.linkUrl : null;
  if (!bigPlayer && chromeLink && isUsablePageLink(chromeLink, pageUrl, frameUrl)) {
    return { url: chromeLink, onLink: true, resolvable: true, noUrlInSelection: hadSelection };
  }

  const csLink = isHttpUrl(cs.href) ? cs.href : null;
  if (!bigPlayer && csLink && isUsablePageLink(csLink, pageUrl, frameUrl)) {
    return { url: csLink, onLink: true, resolvable: true, noUrlInSelection: hadSelection };
  }

  // (c) Current page is a yt-dlp-supported watch/room URL (or a Chaturbate /
  //     Stripchat room): send the page, not a hover-preview or sniffed stream.
  //     Grid tiles are handled in (b) via the tile's own link.
  if (pageUrl && isYtdlpPassThrough(pageUrl)) {
    return { url: pageUrl, onPage: true, resolvable: true, noUrlInSelection: hadSelection };
  }

  // (d) srcUrl if http(s) and stream-like (not blob: previews)
  if (isHttpUrl(info.srcUrl) && looksLikeStream(info.srcUrl)) {
    return { url: info.srcUrl, onMedia: true, noUrlInSelection: hadSelection };
  }

  // (e) No usable link under the cursor (plain page click, or the main
  //     player's blob: video) -> use the best sniffed stream for this tab.
  const list = tabs.get(tab.id);
  const best = (await findMasterPlaylist(list)) || pickBest(list);
  if (best) return { url: best, noUrlInSelection: hadSelection };

  // (e) pageUrl
  // siteOnly: the site resolver may help here, but never open a tab for the current page.
  if (pageUrl) return { url: pageUrl, siteOnly: true, noUrlInSelection: hadSelection };
  if (tab.url) return { url: tab.url, siteOnly: true, noUrlInSelection: hadSelection };

  return { url: null, noUrlInSelection: hadSelection };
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

async function resolveSite(url) {
  const slug = chaturbateRoomFromUrl(url);
  if (slug) return { url: canonicalChaturbateRoomUrl(slug) };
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

  const site = await resolveSite(url);
  if (site && site.url) {
    out.url = site.url;
    // Chaturbate is a room page (GridPlayer/yt-dlp); Stripchat is an HLS master.
    out.kind = (chaturbateRoomFromUrl(site.url) || stripchatRoomFromUrl(site.url)) ? null : 'hls';
    return out;
  }
  if (site && site.status) {
    out.blocked = `Room is ${site.status}`;
    return out;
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
  if (info.menuItemId !== MENU_ID || !tab || tab.id == null) return;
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
    notify(tab.id, `${up.blocked} - nothing to play`, 'Send to GridPlayer');
    return;
  }
  const target = up.url;
  const kind = up.kind || kindOf(target, tab.id);
  const copied = await copyToClipboard(tab.id, target);

  // Local auto-open is optional (gridplayer: helper on Windows/macOS/Linux).
  // Never let a protocol failure block the clipboard path (already done).
  let opened = false;
  try {
    const platform = await chrome.runtime.getPlatformInfo();
    if (platform && (platform.os === 'win' || platform.os === 'mac' || platform.os === 'linux')) {
      opened = await tryOpenProtocol(tab.id, target);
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
