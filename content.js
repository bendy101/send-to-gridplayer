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
  return {
    href,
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
