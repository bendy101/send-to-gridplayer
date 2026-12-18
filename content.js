// Records the last right-click so the background can resolve a nearby
// link even when Chrome's info.linkUrl is missing (common on video
// grids: the <a> is a sibling/overlay, not an ancestor of the <video>).

let lastCtx = null; // { target, x, y, time }

document.addEventListener('contextmenu', (e) => {
  lastCtx = { target: e.target, x: e.clientX, y: e.clientY, time: Date.now() };
}, true);

function absHref(a) {
  try { return (a && a.href) ? String(a.href) : ''; } catch (e) { return ''; }
}

// Ignore javascript: and hash-only / same-document #fragment links.
function isIgnorableHref(href) {
  if (!href) return true;
  const h = href.trim();
  if (!h || h === '#') return true;
  const lower = h.toLowerCase();
  if (lower.startsWith('javascript:') || lower.startsWith('void(')) return true;
  if (lower.startsWith('#')) return true;
  try {
    const u = new URL(h, location.href);
    if (u.protocol === 'javascript:') return true;
    if ((u.protocol === 'http:' || u.protocol === 'https:') &&
        u.origin === location.origin &&
        u.pathname === location.pathname &&
        u.search === location.search &&
        u.hash) {
      return true;
    }
  } catch (e) { /* keep */ }
  return false;
}

function isMediaNode(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = (el.tagName || '').toLowerCase();
  if (tag === 'video' || tag === 'audio' || tag === 'source') return true;
  if (el.closest && el.closest('video, audio')) return true;
  return false;
}

function overlaps(a, b) {
  if (!a || !b || !a.getBoundingClientRect || !b.getBoundingClientRect) return false;
  const r1 = a.getBoundingClientRect();
  const r2 = b.getBoundingClientRect();
  if (r1.width === 0 && r1.height === 0) return false;
  if (r2.width === 0 && r2.height === 0) return false;
  return !(r1.right < r2.left || r1.left > r2.right || r1.bottom < r2.top || r1.top > r2.bottom);
}

// Walk out of shadow roots so closest() can see the light-DOM <a>.
function composedParent(node) {
  if (!node) return null;
  if (node.parentElement) return node.parentElement;
  const root = node.getRootNode && node.getRootNode();
  if (root && root !== document && root.host) return root.host;
  return node.parentNode;
}

function closestLink(el) {
  let node = el;
  while (node && node !== document) {
    if (node.nodeType === 1) {
      if (node.tagName === 'A' && node.hasAttribute('href') && !isIgnorableHref(absHref(node))) {
        return node;
      }
      if (node.closest) {
        const a = node.closest('a[href]');
        if (a && !isIgnorableHref(absHref(a))) return a;
      }
    }
    const next = composedParent(node);
    if (next && next !== node.parentElement) {
      // Emerged from a shadow root onto the host; try the host itself.
      node = next;
      continue;
    }
    node = next;
  }
  return null;
}

function linkFromPoint(x, y) {
  if (typeof x !== 'number' || typeof y !== 'number' || !document.elementsFromPoint) return null;
  let stack;
  try { stack = document.elementsFromPoint(x, y) || []; } catch (e) { return null; }
  for (const node of stack) {
    const a = closestLink(node);
    if (a) return a;
  }
  return null;
}

// Up to 5 ancestors: a sibling/overlay <a> that contains or overlaps the target.
function linkFromNearby(el) {
  if (!el) return null;
  let cur = el;
  for (let i = 0; i < 5 && cur && cur !== document; i++) {
    const parent = composedParent(cur);
    if (!parent || parent.nodeType !== 1) {
      cur = parent;
      continue;
    }
    const links = parent.querySelectorAll ? parent.querySelectorAll('a[href]') : [];
    const candidates = [];
    for (const a of links) {
      if (isIgnorableHref(absHref(a))) continue;
      if (a.contains(el) || (el.contains && el.contains(a)) || overlaps(el, a)) {
        candidates.push(a);
      }
    }
    if (candidates.length) return candidates[0];
    cur = parent;
  }
  return null;
}

function findBestLink(el, x, y) {
  const fromClosest = closestLink(el);
  if (fromClosest) return absHref(fromClosest);
  const fromPoint = linkFromPoint(x, y);
  if (fromPoint) return absHref(fromPoint);
  const fromNearby = linkFromNearby(el);
  if (fromNearby) return absHref(fromNearby);
  return null;
}

// ---------- X / Twitter: the tweet under the right-click ----------
// X is a native yt-dlp site, but the generated site table does not index
// x.com / twitter.com, so the background treats tweet status URLs as
// pass-through itself. It needs the status link of the tweet under the
// cursor (timeline, thread, replies), reported here as tweetStatus.
const X_HOST = /^(?:[a-z0-9-]+\.)?(?:x|twitter)\.com$/i;

function isXPage() {
  try { return X_HOST.test(location.hostname); } catch (e) { return false; }
}

// "/user/status/123", ".../status/123/video/1", "/i/status/123", with or
// without origin -> "https://x.com/user/status/123". Null if not a status.
function xStatusFromHref(href) {
  if (!href) return null;
  let u;
  try { u = new URL(String(href), location.href); } catch (e) { return null; }
  if (!/^https?:$/.test(u.protocol) || !X_HOST.test(u.hostname)) return null;
  const m = /^\/(?:(i\/web|i)|([A-Za-z0-9_]{1,20}))\/status(?:es)?\/(\d+)(?:\/|$)/.exec(u.pathname);
  if (!m) return null;
  const user = m[2] || 'i';
  if (/^(?:home|explore|search|notifications|messages|settings|compose|hashtag)$/i.test(user)) return null;
  return 'https://x.com/' + user + '/status/' + m[3];
}

// The post container: classic X uses article[data-testid="tweet"], the
// newer web UI uses <article> and [role="article"][data-href].
const X_TWEET_SEL = 'article, [data-testid="tweet"], [role="article"]';

function xTweetContainer(el) {
  let node = el;
  while (node && node !== document) {
    if (node.nodeType === 1 && node.matches) {
      try { if (node.matches(X_TWEET_SEL)) return node; } catch (e) { /* keep */ }
    }
    node = composedParent(node);
  }
  return null;
}

function xStatusOfTweet(box) {
  if (!box) return null;
  // Status links that belong to this post, not to a quoted/embedded post.
  const own = [];
  try {
    const dh = box.getAttribute && box.getAttribute('data-href');
    const fromData = xStatusFromHref(dh);
    if (fromData) return fromData;
    for (const a of box.querySelectorAll('a[href]')) {
      if (xTweetContainer(a.parentElement) !== box && xTweetContainer(a) !== box) continue;
      const st = xStatusFromHref(absHref(a));
      if (st) own.push({ a, st });
    }
  } catch (e) { /* keep */ }
  if (!own.length) return null;
  // The timestamp link (…-time id, or an <a> around <time>) is the post's own.
  for (const o of own) {
    if (/-time$/.test(o.a.id || '') || (o.a.querySelector && o.a.querySelector('time'))) return o.st;
  }
  return own[0].st;
}

function xTweetStatusForClick(ctx) {
  if (!isXPage() || !ctx) return null;
  try {
    // 1. The post that contains the clicked element.
    let box = xTweetContainer(ctx.target);
    let st = xStatusOfTweet(box);
    if (st) return st;
    // 2. Elements stacked under the cursor point.
    if (document.elementsFromPoint && typeof ctx.x === 'number') {
      for (const n of document.elementsFromPoint(ctx.x, ctx.y) || []) {
        st = xStatusOfTweet(xTweetContainer(n));
        if (st) return st;
      }
    }
    // 3. The nearest post vertically (click in a gap just above/below one).
    let best = null, bestD = Infinity;
    for (const b of document.querySelectorAll(X_TWEET_SEL)) {
      const r = b.getBoundingClientRect();
      if (!r.width && !r.height) continue;
      if (typeof ctx.x === 'number' && (ctx.x < r.left - 40 || ctx.x > r.right + 40)) continue;
      const d = ctx.y < r.top ? r.top - ctx.y : ctx.y > r.bottom ? ctx.y - r.bottom : 0;
      if (d < bestD) { bestD = d; best = b; }
    }
    if (best && bestD <= 120) {
      st = xStatusOfTweet(best);
      if (st) return st;
    }
  } catch (e) { /* keep */ }
  return null;
}

function inspectLastClick() {
  const ctx = lastCtx;
  if (!ctx || (Date.now() - ctx.time) > 30000) {
    return { href: null, onLink: false, onMedia: false, frameUrl: location.href };
  }
  const href = findBestLink(ctx.target, ctx.x, ctx.y) || null;
  // "big" = the clicked thing is a main player, not a grid tile.
  let big = false;
  let mediaSrc = null;
  try {
    const media = (ctx.target.closest && ctx.target.closest('video, audio')) || ctx.target;
    const r = media.getBoundingClientRect();
    big = r.width >= window.innerWidth * 0.45 || r.height >= window.innerHeight * 0.45;
    const src = (media && (media.currentSrc || media.src)) || '';
    if (/^https?:/i.test(src)) mediaSrc = src;
  } catch (e) { /* keep false */ }
  let tweetStatus = null;
  try { tweetStatus = xTweetStatusForClick(ctx); } catch (e) { tweetStatus = null; }
  return {
    href,
    tweetStatus,
    onLink: !!href,
    onMedia: isMediaNode(ctx.target),
    mediaSrc,
    big,
    frameUrl: location.href
  };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.type !== 'gridplayer-get-context') return;
  try {
    sendResponse(inspectLastClick());
  } catch (e) {
    sendResponse({ href: null, onLink: false, onMedia: false, mediaSrc: null, frameUrl: location.href });
  }
});
