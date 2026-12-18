#!/usr/bin/env node
// Run from the repo root: node tools/test-routes.js
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'ytdlp-sites.js'), 'utf8');
const bg = fs.readFileSync(path.join(root, 'background.js'), 'utf8');

function extractFn(name) {
  const re = new RegExp('function ' + name + '\\([^{]*\\{');
  const m = re.exec(bg);
  assert(m, name + ' not found in background.js');
  let i = m.index, depth = 0, started = false;
  for (; i < bg.length; i++) {
    if (bg[i] === '{') { depth++; started = true; }
    else if (bg[i] === '}') { depth--; if (started && depth === 0) { i++; break; } }
  }
  const start = bg.slice(Math.max(0, m.index - 6), m.index) === 'async ' ? m.index - 6 : m.index;
  return bg.slice(start, i);
}
function extractConst(name) {
  const re = new RegExp('const ' + name + ' = [\\s\\S]*?;\\n');
  const m = re.exec(bg);
  assert(m, name + ' not found');
  return m[0];
}

const ytdlpCtx = { self: {}, console, URL, RegExp, Array, Object, Set };
vm.createContext(ytdlpCtx);
vm.runInContext(src, ytdlpCtx);
const isYtdlpSupportedUrl = ytdlpCtx.self.isYtdlpSupportedUrl || ytdlpCtx.isYtdlpSupportedUrl;
assert.equal(typeof isYtdlpSupportedUrl, 'function', 'generated matcher missing');

const ctx = {
  isHttpUrl: (url) => !!url && /^https?:/i.test(url),
  isYtdlpSupportedUrl,
  ensureYtdlpSites: () => {},
  URL, RegExp, Array, Object, Set, String, console,
};
vm.runInNewContext(
  extractConst('CB_HOST') + extractConst('CB_NOT_ROOMS') +
  extractConst('SC_HOST') + extractConst('SC_NOT_ROOMS') +
  extractFn('pathOf') + extractFn('typeFromUrl') + extractFn('looksLikeStream') +
  extractFn('isTokenUrl') + extractFn('isMmcdnHost') + extractFn('mmcdnSlug') +
  extractFn('chaturbateRoomFromUrl') + extractFn('stripchatRoomFromUrl') +
  extractFn('isChaturbateFamilyUrl') + extractFn('isStripchatFamilyUrl') +
  extractConst('X_HOST') + extractFn('isXHostUrl') + extractFn('xStatusUrl') +
  extractFn('isYtdlpPassThrough') + extractFn('ytdlpContextPage') +
  extractFn('isUsablePageLink') +
  extractFn('sameDocument') + extractFn('originReferer') +
  extractFn('withGpReferer') + extractFn('stripGpReferer') + extractFn('stripGpAll') +
  extractFn('isLoopbackUrl') + extractFn('isSpecialOrYtdlpUrl') +
  extractFn('chooseOpenRoute') + extractFn('shouldProbeReferer') +
  extractFn('resolveTargetFromParts') +
  extractFn('canonicalChaturbateRoomUrl'),
  ctx
);

const {
  resolveTargetFromParts, chooseOpenRoute, shouldProbeReferer,
  withGpReferer, canonicalChaturbateRoomUrl, isYtdlpPassThrough
} = ctx;

const YT = 'https://www.youtube.com/watch?v=dQw4w9wgGcQ';
const TWITCH = 'https://www.twitch.tv/pokimane';
const CB_PAGE = 'https://chaturbate.com/siswet19/';
const SC_PAGE = 'https://stripchat.com/SherryAgins';
const M3U8 = 'https://cdn.example.com/live/master.m3u8';
const GENERIC_PAGE = 'https://example.com/watch/live';
const RIP_PAGE = 'https://www.showcamrips.com/show-cam-sex-movies/2241043-damndoggy-chaturbate-webcam-rip-20261115-060937.html';
const RIP_MP4 = 'https://vidm.suzavido.top/videos4/1/damndoggy_-couple-_2026.11.15_06.09.37.mp4';
const RIP_REF = 'https://www.showcamrips.com/';

function finish(resolved, upgradeUrl, needsReferer) {
  const target = upgradeUrl || resolved.url;
  return chooseOpenRoute(target, {
    referer: resolved.referer || (resolved.onPage || resolved.resolvable ? null : ctx.originReferer(resolved._page || null)),
    needsReferer: !!needsReferer,
    onMedia: !!resolved.onMedia
  });
}

const rows = [];

// 1. YouTube watch page, even if a media file was also sniffed
{
  const r = resolveTargetFromParts({
    pageUrl: YT,
    sniffedUrl: 'https://googlevideo.example/video.mp4',
    mediaSrc: 'https://googlevideo.example/video.mp4'
  });
  assert.strictEqual(r.url, YT);
  assert.strictEqual(r.onPage, true);
  const o = chooseOpenRoute(r.url, { needsReferer: false });
  assert.strictEqual(o.route, 'ytdlp');
  assert.strictEqual(o.openUrl, YT);
  assert.ok(!o.openUrl.includes('gp_referer'), o.openUrl);
  assert.strictEqual(shouldProbeReferer(o.openUrl, 'https://www.youtube.com/'), false);
  rows.push(['YouTube watch page', r.url, o.route, o.openUrl]);
}

// 2. Twitch channel page
{
  const r = resolveTargetFromParts({ pageUrl: TWITCH, sniffedUrl: M3U8 });
  assert.strictEqual(r.url, TWITCH);
  assert.strictEqual(r.onPage, true);
  const o = chooseOpenRoute(r.url, {});
  assert.strictEqual(o.route, 'ytdlp');
  assert.strictEqual(o.openUrl, TWITCH);
  rows.push(['Twitch channel page', r.url, o.route, o.openUrl]);
}

// 3. Chaturbate room: page wins over sniff; open route is the canonical room URL
{
  const r = resolveTargetFromParts({
    pageUrl: CB_PAGE,
    sniffedUrl: 'https://edge-hls.mmcdn.com/live/origin.siswet19.abc12345678/llhls.m3u8?token=x'
  });
  assert.strictEqual(r.url, CB_PAGE);
  assert.strictEqual(r.onPage, true);
  const upgraded = canonicalChaturbateRoomUrl('siswet19');
  const o = chooseOpenRoute(upgraded, { needsReferer: true, referer: 'https://chaturbate.com/' });
  assert.strictEqual(o.route, 'chaturbate');
  assert.strictEqual(o.openUrl, upgraded);
  assert.ok(!o.openUrl.includes('gp_referer'));
  rows.push(['Chaturbate room', upgraded, o.route, o.openUrl]);
}

// 4. Stripchat room: page wins; helper gets the room page, not the proxy
{
  const r = resolveTargetFromParts({ pageUrl: SC_PAGE, sniffedUrl: M3U8 });
  assert.strictEqual(r.url, SC_PAGE);
  assert.strictEqual(r.onPage, true);
  const o = chooseOpenRoute(SC_PAGE, { needsReferer: true, referer: 'https://stripchat.com/' });
  assert.strictEqual(o.route, 'stripchat');
  assert.strictEqual(o.openUrl, SC_PAGE);
  assert.ok(!o.openUrl.includes('gp_referer'));
  rows.push(['Stripchat room', SC_PAGE, o.route, o.openUrl]);
}

// 5. Plain sniffed m3u8 on a site yt-dlp does not know: send the playlist directly
{
  const r = resolveTargetFromParts({ pageUrl: GENERIC_PAGE, sniffedUrl: M3U8 });
  assert.strictEqual(r.url, M3U8);
  assert.ok(!r.needsReferer);
  const o = chooseOpenRoute(r.url, {
    referer: 'https://example.com/',
    needsReferer: false
  });
  assert.strictEqual(o.route, 'sniffed');
  assert.strictEqual(o.openUrl, M3U8);
  assert.ok(!o.openUrl.includes('gp_referer'));
  assert.strictEqual(shouldProbeReferer(M3U8, 'https://example.com/'), true);
  rows.push(['Plain sniffed m3u8 page', M3U8, o.route, o.openUrl]);
}

// 6. showcamrips-style page: no yt-dlp, no sniff yet, play.php finds the mp4
{
  const r = resolveTargetFromParts({
    pageUrl: RIP_PAGE,
    playerUrl: RIP_MP4
  });
  assert.strictEqual(r.url, RIP_MP4);
  assert.strictEqual(r.needsReferer, true);
  assert.strictEqual(r.referer, RIP_REF);
  const o = chooseOpenRoute(r.url, { referer: r.referer, needsReferer: true, onMedia: true });
  assert.strictEqual(o.route, 'referer-proxy');
  assert.ok(o.openUrl.startsWith(RIP_MP4 + '#gp_referer='), o.openUrl);
  assert.strictEqual(decodeURIComponent(o.openUrl.split('gp_referer=')[1]), RIP_REF);
  assert.strictEqual(o.copyUrl, RIP_MP4);
  rows.push(['showcamrips (play.php)', RIP_MP4, o.route, o.openUrl]);
}

// Same page after the file was sniffed / is already playing: still not yt-dlp;
// a failed no-Referer probe (needsReferer) turns on the proxy, otherwise direct.
{
  const r = resolveTargetFromParts({
    pageUrl: RIP_PAGE,
    mediaSrc: RIP_MP4,
    sniffedUrl: RIP_MP4
  });
  assert.strictEqual(r.url, RIP_MP4);
  assert.strictEqual(r.onMedia, true);
  assert.ok(!r.needsReferer);
  const direct = chooseOpenRoute(r.url, { referer: RIP_REF, needsReferer: false, onMedia: true });
  assert.strictEqual(direct.route, 'sniffed');
  const proxied = chooseOpenRoute(r.url, { referer: RIP_REF, needsReferer: true, onMedia: true });
  assert.strictEqual(proxied.route, 'referer-proxy');
  rows.push(['showcamrips (sniffed, probe says needs Referer)', RIP_MP4, proxied.route, proxied.openUrl]);
}


// xhamster watch page: player fallback <a href="...mp4">, video src, and sniffed
// HLS must not beat the page URL (the 1.11.2 bug). A thumbnail to another video still wins.
const XH_PAGE = 'https://xhamster.com/videos/three-college-slut-ass-in-my-bed-xhfsBIK';
const XH_DE = 'https://de.xhamster.com/videos/three-college-slut-ass-in-my-bed-xhfsBIK';
const XH_THUMB = 'https://xhamster.com/videos/some-other-clip-xhABCDE';
const XH_MP4 = 'https://video7.xhcdn.com/key=abc,end=1/data=x/speed=0/027/261/193/480p.h264.mp4';
const XH_M3U8 = 'https://video-nss-a.xhcdn.com/media=hls4/027/261/193/_TPL_.av1.mp4.m3u8';

{
  const r = resolveTargetFromParts({
    pageUrl: XH_PAGE,
    tabUrl: XH_PAGE,
    chromeLink: XH_MP4,
    csLink: XH_MP4,
    srcUrl: XH_MP4,
    mediaSrc: XH_MP4,
    sniffedUrl: XH_M3U8,
    bigPlayer: false
  });
  assert.strictEqual(r.url, XH_PAGE, r.url);
  assert.strictEqual(r.onPage, true);
  const o = chooseOpenRoute(r.url, { needsReferer: true, referer: 'https://xhamster.com/' });
  assert.strictEqual(o.route, 'ytdlp');
  assert.strictEqual(o.openUrl, XH_PAGE);
  assert.ok(!o.openUrl.includes('gp_referer'));
  rows.push(['xhamster video page (player mp4 link + sniffed stream)', r.url, o.route, o.openUrl]);
}

{
  const r = resolveTargetFromParts({
    pageUrl: XH_DE,
    tabUrl: XH_DE,
    csLink: XH_MP4,
    mediaSrc: XH_M3U8
  });
  assert.strictEqual(r.url, XH_DE);
  assert.strictEqual(r.onPage, true);
  const o = chooseOpenRoute(r.url, {});
  assert.strictEqual(o.route, 'ytdlp');
  rows.push(['xhamster video page (de. subdomain)', r.url, o.route, o.openUrl]);
}

{
  const r = resolveTargetFromParts({
    pageUrl: XH_PAGE,
    tabUrl: XH_PAGE,
    chromeLink: XH_THUMB,
    srcUrl: XH_MP4,
    sniffedUrl: XH_M3U8
  });
  assert.strictEqual(r.url, XH_THUMB);
  assert.strictEqual(r.onLink, true);
  const o = chooseOpenRoute(r.url, {});
  assert.strictEqual(o.route, 'ytdlp');
  assert.strictEqual(o.openUrl, XH_THUMB);
  rows.push(['xhamster thumbnail to a different video', r.url, o.route, o.openUrl]);
}

{
  // Listing page is not a watch URL: a thumbnail link should still be sent.
  const r = resolveTargetFromParts({
    pageUrl: 'https://xhamster.com/',
    tabUrl: 'https://xhamster.com/',
    chromeLink: XH_PAGE
  });
  assert.strictEqual(r.url, XH_PAGE);
  assert.strictEqual(r.onLink, true);
  const o = chooseOpenRoute(r.url, {});
  assert.strictEqual(o.route, 'ytdlp');
}

{
  // Click in an /embed/ frame on a watch tab: send the tab's watch URL, not the stream.
  const r = resolveTargetFromParts({
    pageUrl: 'https://xhamster.com/embed/xhfsBIK',
    frameUrl: 'https://xhamster.com/embed/xhfsBIK',
    tabUrl: XH_PAGE,
    srcUrl: XH_M3U8,
    mediaSrc: XH_M3U8
  });
  assert.strictEqual(r.url, XH_PAGE, r.url);
  assert.strictEqual(r.onPage, true);
}

// A YouTube *link* on another page is still the whitelist route (upgrade leaves it as-is).
{
  const r = resolveTargetFromParts({
    pageUrl: GENERIC_PAGE,
    chromeLink: YT
  });
  assert.strictEqual(r.url, YT);
  assert.strictEqual(r.onLink, true);
  assert.ok(isYtdlpPassThrough(r.url));
  const o = chooseOpenRoute(r.url, {});
  assert.strictEqual(o.route, 'ytdlp');
}

// mmcdn token master is never proxied
{
  const mm = 'https://edge-hls.mmcdn.com/live/origin.someroom.abc12345678/llhls.m3u8?token=abc';
  const o = chooseOpenRoute(mm, { referer: 'https://example.com/', needsReferer: true });
  assert.strictEqual(o.route, 'mmcdn');
  assert.strictEqual(o.openUrl, mm);
  assert.strictEqual(shouldProbeReferer(mm, 'https://example.com/'), false);
}

const nameW = Math.max(...rows.map((r) => r[0].length));
const routeW = Math.max(...rows.map((r) => r[2].length));
console.log('Send-path routes');
console.log('-'.repeat(nameW + routeW + 12));
for (const [name, _resolved, route, openUrl] of rows) {
  console.log(name.padEnd(nameW) + '  ' + route.padEnd(routeW) + '  ' + openUrl);
}
console.log('all route tests passed');

// ---------- 1.11.5: xHamster video pages -> the page's HLS master ----------
{
  const xhStart = bg.indexOf('// ---------- xHamster video pages');
  const xhEnd = bg.indexOf('// ---------- generic fallback: sniff a link in a background tab');
  assert(xhStart > 0 && xhEnd > xhStart, 'xHamster block not found');
  const xctx = { URL, console, chrome: {}, tabs: new Map(), AbortController, setTimeout, clearTimeout, fetch };
  vm.createContext(xctx);
  vm.runInContext(bg.slice(xhStart, xhEnd), xctx);

  assert.strictEqual(xctx.xhamsterVideoId('https://xhamster.com/videos/three-college-slut-ass-in-my-bed-xhfsBIK'), 'xhfsbik');
  assert.strictEqual(xctx.xhamsterVideoId('https://ge.xhamster.com/videos/some-clip-xhABCDE'), 'xhabcde');
  assert.strictEqual(xctx.xhamsterVideoId('https://xhamster46.desi/videos/some-clip-xhABCDE'), 'xhabcde');
  assert.strictEqual(xctx.xhamsterVideoId('https://xhamsterlive.com/someroom'), null);
  assert.strictEqual(xctx.xhamsterVideoId('https://xhamster.com/'), null);
  assert.strictEqual(xctx.xhamsterVideoId('https://xhamster.com/creators/someone'), null);
  assert.strictEqual(xctx.xhamsterVideoId('https://www.youtube.com/watch?v=dQw4w9wgGcQ'), null);

  const html = '<link rel="preload" href="https://video-nss-a.xhcdn.com/SIG==,1796688000/media=hls4/multi=256x144:144p:,1920x1080:1080p:/025/406/500/_TPL_.av1.mp4.m3u8" as="fetch" crossorigin="true"/>' +
    '<noscript><video src="https://video7.xhcdn.com/key=K,end=1,limit=3/data=x/speed=0/025/406/500/480p.h264.mp4"></video></noscript>';
  const found = xctx.xhStreamsFromHtml(html);
  assert.strictEqual(found.masters.length, 1);
  assert.ok(found.masters[0].includes('/_TPL_.av1.mp4.m3u8'));
  assert.strictEqual(found.mp4s.length, 1);
  assert.strictEqual(found.mp4s[0].height, 480);

  // Preroll ad playlists are not the video.
  assert.strictEqual(xctx.xhHlsParts('https://video-pr.xhcdn.com/key=K,end=1/data=x/media=hls4/prerolls/Wi/Wi7dYG/format/_TPL_.mp4.m3u8'), null);
  const variant = xctx.xhHlsParts('https://video-nss-a.xhcdn.com/SIG==,1/media=hls4/multi=x/025/406/500/144p.av1.mp4.m3u8');
  assert.strictEqual(xctx.xhMasterUrl(variant.dir, 'h264'),
    'https://video-nss-a.xhcdn.com/SIG==,1/media=hls4/multi=x/025/406/500/_TPL_.h264.mp4.m3u8');
  console.log('xHamster 1.11.5 parser tests passed');
}

// ---------- 1.11.8: "Open source page" helpers ----------
{
  const sctx = { URL, console, decodeURIComponent, SOURCE_MARKER: undefined };
  vm.createContext(sctx);
  vm.runInContext(
    "const SOURCE_MARKER = '#EXT-X-SEND-TO-GRIDPLAYER:SOURCE=';\n" +
    extractFn('extractLocalM3u8Url') + '\n' + extractFn('parseSourceFromM3u8'), sctx);
  const ex = (u) => vm.runInContext('extractLocalM3u8Url', sctx)(u);
  const ps = (t) => vm.runInContext('parseSourceFromM3u8', sctx)(t);

  // direct tab URLs
  assert.strictEqual(ex('http://127.0.0.1:54415/xhamsterlive/MaryLouOnly.m3u8'), 'http://127.0.0.1:54415/xhamsterlive/MaryLouOnly.m3u8');
  assert.strictEqual(ex('http://127.0.0.1:1/a/b.M3U8?x=1'), 'http://127.0.0.1:1/a/b.M3U8?x=1');
  assert.strictEqual(ex('http://127.0.0.1:1/a/b.m3u8#frag'), 'http://127.0.0.1:1/a/b.m3u8#frag');
  assert.strictEqual(ex('http://127.0.0.1/a.m3u8'), null);                 // no port
  assert.strictEqual(ex('https://127.0.0.1:1/a.m3u8'), null);              // https
  assert.strictEqual(ex('http://localhost:1/a.m3u8'), null);
  assert.strictEqual(ex('http://127.0.0.1:1/a.mp4'), null);
  assert.strictEqual(ex('http://example.com/?u=http://127.0.0.1:1/a.m3u8'), null);
  assert.strictEqual(ex('chrome://extensions'), null);
  assert.strictEqual(ex(''), null);
  assert.strictEqual(ex(undefined), null);
  // HLS-player extension wrappers
  assert.strictEqual(ex('chrome-extension://abcdef/player.html#http://127.0.0.1:5000/stripchat/x.m3u8'), 'http://127.0.0.1:5000/stripchat/x.m3u8');
  assert.strictEqual(ex('chrome-extension://abcdef/player.html?src=' + encodeURIComponent('http://127.0.0.1:5000/stripchat/x.m3u8')), 'http://127.0.0.1:5000/stripchat/x.m3u8');
  assert.strictEqual(ex('chrome-extension://abcdef/p.html#' + encodeURIComponent(encodeURIComponent('http://127.0.0.1:5000/s/x.m3u8'))), 'http://127.0.0.1:5000/s/x.m3u8');
  assert.strictEqual(ex('chrome-extension://abcdef/p.html#' + encodeURIComponent('http://example.com/x.m3u8')), null);

  // marker parsing
  assert.strictEqual(ps('#EXTM3U\n#EXT-X-SEND-TO-GRIDPLAYER:SOURCE=https://xhamsterlive.com/room\n#EXT-X-VERSION:6\n'), 'https://xhamsterlive.com/room');
  assert.strictEqual(ps('#EXTM3U\r\n#EXT-X-SEND-TO-GRIDPLAYER:SOURCE=http://a.example/b?c=1\r\n'), 'http://a.example/b?c=1');
  assert.strictEqual(ps('#EXTM3U\n#EXT-X-VERSION:6\n'), null);
  assert.strictEqual(ps('#EXTM3U\n#EXT-X-SEND-TO-GRIDPLAYER:SOURCE=javascript:alert(1)\n'), null);
  assert.strictEqual(ps('#EXTM3U\n#EXT-X-SEND-TO-GRIDPLAYER:SOURCE=file:///c:/x\n'), null);
  assert.strictEqual(ps('#EXTM3U\n#EXT-X-SEND-TO-GRIDPLAYER:SOURCE=\n'), null);
  assert.strictEqual(ps('#EXTM3U\n#EXT-X-SEND-TO-GRIDPLAYER:SOURCE=https://a.example/x y\n'), null);
  assert.strictEqual(ps(''), null);
  assert.strictEqual(ps(null), null);
    // Single context-menu item: no second item, so no Chrome submenu.
  assert.strictEqual((bg.match(/chrome\.contextMenus\.create\(/g) || []).length, 1);
  assert.ok(!bg.includes("'open-source-page'"));
  assert.ok(bg.includes("const MENU_TITLE_SOURCE = 'Open Source Page';"));
  assert.ok(bg.includes("const MENU_TITLE_SEND = 'Open in GridPlayer';"));
  console.log('Open Source Page 1.11.8 helper tests passed');
}

// ---------- 1.11.9: #gp_source=<page> on sniffed/direct streams ----------
{
  const g = { URL, console, decodeURIComponent, encodeURIComponent,
    isHttpUrl: (u) => !!u && /^https?:/i.test(u),
    looksLikeStream: (u) => /\.(m3u8?|mpd|mp4|webm)(\?|#|$)/i.test(u || '') };
  vm.createContext(g);
  vm.runInContext(['isCleanHttpUrl', 'stripGpSource', 'withGpSource', 'sourcePageForTarget', 'extractSourceFromFragment']
    .map(extractFn).join('\n'), g);
  const S = 'https://cdn.example/v/clip.m3u8';
  const P = 'https://page.example/videos/clip?a=1&b=2';
  const enc = encodeURIComponent(P);

  // appending
  assert.strictEqual(g.withGpSource(S, P), S + '#gp_source=' + enc);
  assert.strictEqual(g.withGpSource(S + '#t=10', P), S + '#t=10&gp_source=' + enc);
  assert.strictEqual(g.withGpSource(S + '#gp_referer=https%3A%2F%2Fpage.example%2F', P),
    S + '#gp_referer=https%3A%2F%2Fpage.example%2F&gp_source=' + enc);
  assert.strictEqual(g.withGpSource(S + '#gp_source=https%3A%2F%2Fold.example%2F', P), S + '#gp_source=' + enc);
  // not appended when stream === page (fragment ignored), or bad source
  assert.strictEqual(g.withGpSource(P, P), P);
  assert.strictEqual(g.withGpSource(P + '#x', P), P + '#x');
  assert.strictEqual(g.withGpSource(S, 'javascript:alert(1)'), S);
  assert.strictEqual(g.withGpSource(S, null), S);
  // clipboard stripping
  assert.strictEqual(g.stripGpSource(S + '#gp_source=' + enc), S);
  assert.strictEqual(g.stripGpSource(S + '#gp_referer=r&gp_source=' + enc), S + '#gp_referer=r');

  // source page choice
  assert.strictEqual(g.sourcePageForTarget({ url: P }, { pageUrl: 'https://other.example/' }, {}), P);
  assert.strictEqual(g.sourcePageForTarget({ url: S, onMedia: true }, { pageUrl: P }, { url: P }), P);
  assert.strictEqual(g.sourcePageForTarget({ url: S }, {}, { url: 'chrome://newtab' }), null);

  // reading
  const ex = g.extractSourceFromFragment;
  assert.strictEqual(ex(S + '#gp_source=' + enc), P);
  assert.strictEqual(ex(S + '#gp_referer=r&gp_source=' + enc), P);
  assert.strictEqual(ex(S + '#gp_source=https://page.example/videos/clip?a=1'), 'https://page.example/videos/clip?a=1'); // unencoded value
  assert.strictEqual(ex('chrome-extension://abc/p.html#' + S + '#gp_source=' + enc), P);
  assert.strictEqual(ex('chrome-extension://abc/p.html?src=' + encodeURIComponent(S + '#gp_source=' + enc)), P);
  assert.strictEqual(ex('chrome-extension://abc/p.html#' + encodeURIComponent(encodeURIComponent(S + '#gp_source=' + enc))), P);
  assert.strictEqual(ex(S + '#gp_source=javascript%3Aalert(1)'), null);
  assert.strictEqual(ex(S + '#gp_source=file%3A%2F%2F%2Fc%3A%2Fx'), null);
  assert.strictEqual(ex(S + '#gp_source=https%3A%2F%2Fa%20b.example%2F'), null);
  assert.strictEqual(ex(S + '?gp_source=' + enc), null);                     // query, not fragment
  assert.strictEqual(ex(S), null);
  assert.strictEqual(ex('chrome://extensions'), null);
  assert.strictEqual(ex(null), null);
  console.log('gp_source 1.11.9 tests passed');
}

// ---------- 1.11.10: auto-redirect to source page ----------
{
  const a = { URL, console, decodeURIComponent, Map, Date,
    SOURCE_MARKER: '#EXT-X-SEND-TO-GRIDPLAYER:SOURCE=',
    AUTO_REDIRECT_WINDOW_MS: 3000, autoRedirectRecent: new Map() };
  vm.createContext(a);
  vm.runInContext(['isCleanHttpUrl', 'extractSourceFromFragment', 'extractLocalM3u8Url',
    'autoRedirectCandidate', 'autoRedirectSeen'].map(extractFn).join('\n'), a);
  const P = 'https://page.example/videos/clip';
  const S = 'https://cdn.example/v/clip.m3u8#gp_source=' + encodeURIComponent(P);
  const j = (x) => JSON.stringify(x);
  assert.strictEqual(j(a.autoRedirectCandidate(S)), j({ kind: 'fragment', sourceUrl: P }));
  assert.strictEqual(j(a.autoRedirectCandidate('chrome-extension://abc/p.html#' + S)), j({ kind: 'fragment', sourceUrl: P }));
  assert.strictEqual(j(a.autoRedirectCandidate('http://127.0.0.1:5000/x/y.m3u8')),
    j({ kind: 'local', localUrl: 'http://127.0.0.1:5000/x/y.m3u8' }));
  assert.strictEqual(a.autoRedirectCandidate('https://www.youtube.com/watch?v=abc'), null);
  assert.strictEqual(a.autoRedirectCandidate('https://cdn.example/v/clip.m3u8'), null);
  assert.strictEqual(a.autoRedirectCandidate(P), null);            // the source page itself
  assert.strictEqual(a.autoRedirectCandidate('https://cdn.example/v.m3u8#gp_source=javascript%3Aalert(1)'), null);
  assert.strictEqual(a.autoRedirectCandidate(''), null);
  assert.strictEqual(a.autoRedirectCandidate(undefined), null);

  // duplicate guard
  assert.strictEqual(a.autoRedirectSeen(1, S, 1000), false);
  assert.strictEqual(a.autoRedirectSeen(1, S, 1500), true);        // onCreated + onUpdated
  assert.strictEqual(a.autoRedirectSeen(2, S, 1500), false);       // other tab
  assert.strictEqual(a.autoRedirectSeen(1, S + '&x', 1600), false); // different URL
  assert.strictEqual(a.autoRedirectSeen(1, S + '&x', 9000), false); // window passed
  // setting default + options files
  const fs2 = require('fs'), path2 = require('path');
  assert.ok(/let autoRedirectSource = true;/.test(bg));
  const root2 = path.resolve(__dirname, '..');
  const man = JSON.parse(fs2.readFileSync(path2.join(root2, 'manifest.json'), 'utf8'));
  assert.strictEqual(man.version, '1.11.19');
  assert.strictEqual(man.options_ui.page, 'options.html');
  assert.ok(!man.action.default_popup);
  assert.ok(man.permissions.includes('storage'));
  const oh = fs2.readFileSync(path2.join(root2, 'options.html'), 'utf8');
  assert.ok(oh.includes('Automatically redirect extension stream links to their source page'));
  assert.ok(!/<script(?![^>]*\ssrc=)/i.test(oh), 'no inline scripts');
  console.log('auto-redirect 1.11.10 tests passed');
}

// ---------- 1.11.11: #gp_source= prefers the video page link under the cursor ----------
{
  const k = { URL, console, ensureYtdlpSites: () => {}, isYtdlpSupportedUrl,
    decodeURIComponent, encodeURIComponent };
  vm.createContext(k);
  vm.runInContext(
    ['CB_HOST', 'CB_NOT_ROOMS', 'SC_HOST', 'SC_NOT_ROOMS', 'X_HOST'].map(extractConst).join('') +
    ['pathOf', 'typeFromUrl', 'looksLikeStream', 'isHttpUrl', 'sameDocument',
     'chaturbateRoomFromUrl', 'stripchatRoomFromUrl', 'isChaturbateFamilyUrl', 'isStripchatFamilyUrl',
     'isTokenUrl', 'isMmcdnHost', 'mmcdnSlug', 'isXHostUrl', 'xStatusUrl', 'isYtdlpPassThrough', 'ytdlpContextPage',
     'isUsablePageLink', 'resolveTargetFromParts', 'withCursorLink', 'isCleanHttpUrl',
     'stripGpSource', 'withGpSource', 'sourcePageForTarget'].map(extractFn).join('\n'), k);

  const MAIN = 'https://xhamster.com/videos/main-video-xhAAAAA';
  const THUMB = 'https://xhamster.com/videos/thumbnail-video-xhBBBBB';
  const PREV = 'https://thumb-cdn.example/preview/clip.mp4';
  const STREAM = 'https://cdn.example/v/main.m3u8';

  // Mirror resolveTarget(): precedence + remembered cursor link.
  function resolve(parts) {
    const p = Object.assign({ pageUrl: MAIN, tabUrl: MAIN }, parts);
    return { p, r: k.withCursorLink(k.resolveTargetFromParts(p), p) };
  }
  function gpSource(parts, info) {
    const { p, r } = resolve(parts);
    return k.sourcePageForTarget(r, Object.assign({ pageUrl: p.pageUrl }, info || {}), { url: p.tabUrl });
  }
  function sent(stream, parts, info) {
    return k.withGpSource(stream, gpSource(parts, info));
  }
  const enc = encodeURIComponent;

  // 1. Right-click on a thumbnail link that ends up sent as a direct stream.
  {
    const { r } = resolve({ chromeLink: THUMB, srcUrl: PREV });
    assert.strictEqual(r.url, THUMB);
    // even if the sent target is a stream (e.g. thumbnail preview src), the hash is the thumbnail page
    const rStream = Object.assign({}, r, { url: PREV, onLink: false, onMedia: true });
    assert.strictEqual(k.sourcePageForTarget(rStream, { pageUrl: MAIN, linkUrl: THUMB }, { url: MAIN }), THUMB);
    assert.strictEqual(k.withGpSource(PREV, k.sourcePageForTarget(rStream, { pageUrl: MAIN, linkUrl: THUMB }, { url: MAIN })),
      PREV + '#gp_source=' + enc(THUMB));
  }
  // 2. Thumbnail <video> hover preview, Chrome gives no info.linkUrl; content.js found the card link.
  {
    const { r } = resolve({ csLink: THUMB, mediaSrc: PREV, bigPlayer: false });
    const rStream = Object.assign({}, r, { url: PREV, onLink: false, onMedia: true });
    assert.strictEqual(rStream.linkUrl, THUMB);
    assert.strictEqual(k.sourcePageForTarget(rStream, { pageUrl: MAIN }, { url: MAIN }), THUMB);
    assert.strictEqual(sent(PREV, { csLink: THUMB, mediaSrc: PREV }, {}), PREV + '#gp_source=' + enc(THUMB));
  }
  // 3. Main video, no link under the cursor -> main page.
  {
    assert.strictEqual(gpSource({ srcUrl: STREAM, bigPlayer: true }), MAIN);
    assert.strictEqual(sent(STREAM, { srcUrl: STREAM, bigPlayer: true }), STREAM + '#gp_source=' + enc(MAIN));
    // main player: a nearby link found by content.js is ignored
    assert.strictEqual(gpSource({ srcUrl: STREAM, bigPlayer: true, csLink: 'https://xhamster.com/creators/someone' }), MAIN);
    assert.strictEqual(gpSource({ srcUrl: STREAM, bigPlayer: true, csLink: THUMB }), MAIN);
  }
  // 4. Link under the cursor is itself a raw stream -> ignored, main page.
  {
    const M8 = 'https://cdn.example/v/other.m3u8';
    assert.strictEqual(gpSource({ chromeLink: M8, srcUrl: PREV }, { linkUrl: M8 }), MAIN);
    assert.strictEqual(gpSource({ chromeLink: 'https://cdn.example/v/other.mp4', srcUrl: PREV }, { linkUrl: 'https://cdn.example/v/other.mp4' }), MAIN);
  }
  // info.linkUrl alone (resolveTarget not involved) is honoured when it is a page link.
  assert.strictEqual(k.sourcePageForTarget({ url: PREV, onMedia: true }, { pageUrl: MAIN, linkUrl: THUMB }, { url: MAIN }), THUMB);
  // non-http cursor link ignored
  assert.strictEqual(k.sourcePageForTarget({ url: PREV, onMedia: true }, { pageUrl: MAIN, linkUrl: 'javascript:void(0)' }, { url: MAIN }), MAIN);
  console.log('cursor link gp_source 1.11.11 tests passed');
}

// ---------- 1.11.12: Chaturbate room -> fresh stream resolved in Chrome ----------
{
  assert.strictEqual(typeof extractFn('cbPickStream'), 'string');
  const c = { URL };
  vm.createContext(c);
  vm.runInContext(['cbPickStream'].map(extractFn).join('\n'), c);
  assert.strictEqual(JSON.stringify(c.cbPickStream({ hls_source: 'https://edge.example/llhls.m3u8?token=x' })),
    JSON.stringify({ url: 'https://edge.example/llhls.m3u8?token=x' }));
  assert.strictEqual(JSON.stringify(c.cbPickStream({ success: true, url: 'https://edge.example/llhls.m3u8?token=y' })),
    JSON.stringify({ url: 'https://edge.example/llhls.m3u8?token=y' }));
  assert.strictEqual(JSON.stringify(c.cbPickStream({ room_status: 'offline' })), JSON.stringify({ status: 'offline' }));
  assert.strictEqual(c.cbPickStream({ room_status: 'public' }), null);
  assert.strictEqual(c.cbPickStream({ hls_source: '' }), null);
  assert.strictEqual(c.cbPickStream(null), null);
  // injected function is self-contained (no references to background scope)
  const inj = extractFn('cbFetchStreamInPage');
  assert.ok(!/\bcbPickStream\b|\bchrome\./.test(inj));
  assert.ok(inj.includes('/api/chatvideocontext/') && inj.includes('/get_edge_hls_url_ajax/'));
  // wiring
  assert.ok(/resolveSite\(url, tab\)/.test(bg));
  assert.ok(bg.includes('up.cbStream && /^https?:/i.test(openUrl)'));
  assert.ok(bg.includes('withGpSource(openUrl, up.cbRoom)'));
  // gp_source uses the room, not the listing
  const g = { encodeURIComponent, URL };
  vm.createContext(g);
  vm.runInContext("const isHttpUrl = (u) => !!u && /^https?:/i.test(u);\n" +
    ['isCleanHttpUrl', 'stripGpSource', 'withGpSource'].map(extractFn).join('\n'), g);
  const master = 'https://edge.example/v1/edge/streams/origin.room_a.01ABC/llhls.m3u8?token=t';
  assert.strictEqual(g.withGpSource(master, 'https://chaturbate.com/room_a/'),
    master + '#gp_source=' + encodeURIComponent('https://chaturbate.com/room_a/'));
  console.log('chaturbate 1.11.12 tests passed');
}

// ---------- helper 1.9.4.0/1.9.5.0: fresh Chaturbate token master is served from the helper ----------
{
  // Routing: the fresh master is the 'mmcdn' route (-> helper), never the generic 'sniffed' one.
  const MASTER = 'https://edge13-waw.live.mmcdn.com/v1/edge/streams/origin.room_a.01ABCDEFGH/llhls.m3u8?token=t';
  const ROOM = 'https://chaturbate.com/room_a/';
  const g = { encodeURIComponent, URL };
  vm.createContext(g);
  vm.runInContext("const isHttpUrl = (u) => !!u && /^https?:/i.test(u);\n" +
    ['isCleanHttpUrl', 'stripGpSource', 'withGpSource'].map(extractFn).join('\n'), g);
  const sent = g.withGpSource(MASTER, ROOM);
  assert.ok(sent.endsWith('#gp_source=' + encodeURIComponent(ROOM)));
  assert.strictEqual(chooseOpenRoute(MASTER, { needsReferer: true, referer: ROOM, onMedia: true }).route, 'mmcdn');
  assert.strictEqual(chooseOpenRoute(sent, {}).route, 'mmcdn');
  assert.strictEqual(chooseOpenRoute(MASTER, {}).openUrl, MASTER);

  // Windows helper source (C# 3 / .NET 4 csc safe, version, behaviour switches)
  const fs3 = require('fs'), path3 = require('path');
  const cands = [path3.join(root, 'local', 'GridPlayerOpen.cs'), path3.join(root, 'companion', 'windows', 'GridPlayerOpen.cs')];
  const csPath = cands.find((p) => fs3.existsSync(p));
  assert.ok(csPath, 'GridPlayerOpen.cs not found');
  const cs = fs3.readFileSync(csPath, 'utf8');
  assert.ok(cs.includes('AssemblyVersion("1.9.9.0")') && cs.includes('AssemblyFileVersion("1.9.9.0")'));
  const code = cs.replace(/@"(?:[^"]|"")*"/g, '""').replace(/"(?:[^"\\\n]|\\.)*"/g, '""').replace(/\/\/.*$/gm, '');
  assert.ok(!/\$@?""/.test(code) && !/[\w)\]]\?\.[A-Za-z_]/.test(code) && !/\bnameof\s*\(/.test(code));
  // always on (only an explicit "0" disables it) and never needs the env var
  assert.ok(cs.includes('GRIDPLAYER_CB_REWRITE"), "0"'));
  assert.ok(!cs.includes('GRIDPLAYER_CB_REWRITE"), "1"'));
  assert.ok(cs.includes('StripGpSource(url, out cbSource)'));
  // single fetch: the master fetch uses browser-like headers and never the chaturbate API
  const tryFn = cs.slice(cs.indexOf('static string TryRewriteTokenMaster'));
  assert.ok(tryFn.includes('Chrome/') && tryFn.includes('req.Referer = "https://chaturbate.com/"') &&
    tryFn.includes('"Origin"') && tryFn.includes('KeepBestVariant'));
  const mainBlock = cs.slice(cs.indexOf('string cbSource;'), cs.indexOf('string refMedia, refReferer;'));
  assert.ok(!mainBlock.includes('RefreshChaturbateToken') && !mainBlock.includes('get_edge_hls_url_ajax'));
  // cached master served forever: refreshing is opt-in (GRIDPLAYER_CB_REFRESH=1)
  const cur = cs.slice(cs.indexOf('static string CurrentMaster'), cs.indexOf('static string CurrentMaster') + 1200);
  assert.ok(cur.includes('GRIDPLAYER_CB_REFRESH'));
  // 1.9.6.0: no room-page fallback on failure; loopback URL carries #gp_source
  assert.ok(!mainBlock.includes('target = room'));
  assert.ok(cs.includes('nothing launched (no room-page fallback)'));
  assert.ok(cs.includes('CbRoomPage(cbSlug)') && cs.includes('AppendGpSource('));
  assert.ok(cs.includes('GRIDPLAYER_MUX'));

  // Linux/macOS twin
  const pyCands = [path3.join(root, 'local', 'gridplayer-cbmaster.py'), path3.join(root, 'companion', 'shared', 'gridplayer-cbmaster.py')];
  const py = pyCands.find((p) => fs3.existsSync(p));
  assert.ok(py, 'gridplayer-cbmaster.py not found');
  const pyText = fs3.readFileSync(py, 'utf8');
  assert.ok(!/get_edge_hls_url_ajax|chatvideocontext/.test(pyText.replace(/"""[\s\S]*?"""/, '')));
  assert.ok(pyText.includes('#EXT-X-SEND-TO-GRIDPLAYER:SOURCE=') && pyText.includes('#gp_source='));
  console.log('helper 1.9.4.0 token-master tests passed');
}

// ---------- 1.11.13 / helper 1.9.5.0: master fetched in Chrome, chunklist pair, diagnostics ----------
{
  const ROOM = 'https://chaturbate.com/room_a/';
  const MASTER = 'https://edge13-waw.live.mmcdn.com/v1/edge/streams/origin.room_a.01ABCDEFGH/llhls.m3u8?token=t';
  const BODY = [
    '#EXTM3U', '#EXT-X-VERSION:6',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud_lo",NAME="a",DEFAULT=YES,URI="chunklist_1_audio_1_llhls.m3u8?session=S1"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud_hi",NAME="a",DEFAULT=YES,URI="chunklist_6_audio_1_llhls.m3u8?session=S1"',
    '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,CODECS="avc1.4d001e,mp4a.40.2",AUDIO="aud_lo"',
    'chunklist_0_video_1_llhls.m3u8?session=S1',
    '#EXT-X-STREAM-INF:BANDWIDTH=6500000,RESOLUTION=1920x1080,FRAME-RATE=60.000,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud_hi"',
    'chunklist_4_video_1_llhls.m3u8?session=S1', ''
  ].join('\n');
  const BASE = 'https://edge13-waw.live.mmcdn.com/v1/edge/streams/origin.room_a.01ABCDEFGH/';
  const g = { encodeURIComponent, URL, Array, JSON, parseInt, RegExp, Set, Date, String, Math };
  vm.createContext(g);
  vm.runInContext(
    "const isHttpUrl = (u) => !!u && /^https?:/i.test(u);\n" +
    "function pathOf(url) { try { return new URL(url).pathname.toLowerCase(); } catch (e) { return ''; } }\n" +
    ['cbParseMaster', 'cbFmtTries', 'cbDiagText', 'isCleanHttpUrl', 'withGpParam', 'buildCbPairUrl', 'stripGpAll'].map(extractFn).join('\n'), g);

  // best variant + matching audio group (not the first/other group), absolute urls
  const pair = g.cbParseMaster(BODY, MASTER);
  assert.strictEqual(pair.video, BASE + 'chunklist_4_video_1_llhls.m3u8?session=S1');
  assert.strictEqual(pair.audio, BASE + 'chunklist_6_audio_1_llhls.m3u8?session=S1');
  assert.strictEqual(pair.bandwidth, 6500000);
  assert.strictEqual(pair.resolution, '1920x1080');
  assert.strictEqual(pair.frameRate, '60.000');
  assert.strictEqual(pair.codecs, 'avc1.640028,mp4a.40.2');
  assert.strictEqual(g.cbParseMaster('#EXTM3U\n#EXT-X-VERSION:3\n', MASTER), null);
  assert.strictEqual(g.cbParseMaster('<html>403</html>', MASTER), null);
  // variant without an audio group: video only
  assert.strictEqual(g.cbParseMaster('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5\nv.m3u8?session=1\n', MASTER).audio, null);

  // fragment sent to the helper
  const diagT = g.cbDiagText(['tab ctx 200 public url', 'master tab 200 parsed'], 'chunklist pair +audio');
  assert.strictEqual(diagT, 'tab ctx 200 public url | master tab 200 parsed | => chunklist pair +audio');
  const u = g.buildCbPairUrl(pair, ROOM, diagT);
  assert.ok(u.startsWith(pair.video + '#gp_audio=' + encodeURIComponent(pair.audio) + '&gp_source=' + encodeURIComponent(ROOM) + '&gp_diag='));
  assert.ok(/gp_bw=6500000&gp_res=1920x1080&gp_codecs=avc1\.640028%2Cmp4a\.40\.2&gp_fps=60\.000$/.test(u), u);
  // never pass tokens/urls in the diagnostic text
  assert.ok(!/token=|session=/.test(diagT));
  // routed to the helper's chunklist-pair path, not the generic 'sniffed' route
  const r = chooseOpenRoute(u, { onMedia: true });
  assert.strictEqual(r.route, 'cbpair');
  assert.strictEqual(r.openUrl, u);
  assert.strictEqual(r.copyUrl, pair.video);
  assert.strictEqual(g.stripGpAll(u), pair.video);
  // a plain chunklist (no gp_audio/gp_bw) is NOT a pair
  assert.notStrictEqual(chooseOpenRoute(pair.video, { onMedia: true }).route, 'cbpair');
  // token master and room page routes unchanged
  assert.strictEqual(chooseOpenRoute(MASTER, {}).route, 'mmcdn');
  assert.strictEqual(chooseOpenRoute(ROOM, {}).route, 'chaturbate');
  // gp_diag appended to room page / raw master, replaceable
  assert.strictEqual(g.withGpParam(ROOM, 'gp_diag', 'a b'), ROOM + '#gp_diag=a%20b');
  assert.strictEqual(g.withGpParam(ROOM + '#gp_diag=old', 'gp_diag', 'new'), ROOM + '#gp_diag=new');
  assert.strictEqual(g.stripGpAll(ROOM + '#gp_diag=a%20b'), ROOM);
  assert.strictEqual(chooseOpenRoute(g.withGpParam(ROOM, 'gp_diag', 'x'), {}).route, 'chaturbate');
  assert.strictEqual(g.cbFmtTries('tab', [{ ep: 'ctx', st: 403, rs: '', hit: '', err: '' }, { ep: 'ajax+csrf', st: 200, rs: 'public', hit: 'url', err: '' }]),
    'tab ctx 403; tab ajax+csrf 200 public url');
  assert.strictEqual(g.cbFmtTries('bg', []), 'bg none');

  // injected functions are self-contained
  const inj = extractFn('cbFetchStreamInPage');
  assert.ok(!/\bcbPickStream\b|\bchrome\.|\bisHttpUrl\b/.test(inj));
  // 1.11.14: no in-tab master fetch at all; the master is fetched once from the
  // service worker without credentials, and the spent raw master is never sent on
  assert.ok(!bg.includes('cbFetchMasterInPage') && !bg.includes('cbFetchMasterPair') && !bg.includes('cbFetchMasterFromWorker'));
  const once = extractFn('cbFetchMasterOnce');
  assert.ok(once.includes("credentials: 'omit'") && once.includes("cache: 'no-store'"));
  assert.strictEqual((once.match(/await fetch\(/g) || []).length, 1);
  assert.ok(bg.includes("cbFetchMasterOnce(hit.url, diag, 'master')") && bg.includes("cbFetchMasterOnce(hit2.url, diag, 'master2')"));
  assert.ok(bg.includes('hit2.url !== hit.url'));
  assert.ok(bg.includes('cbFailed: r.reason'));

  // helper + python twin
  const fs4 = require('fs'), path4 = require('path');
  const csPath = [path4.join(root, 'local', 'GridPlayerOpen.cs'), path4.join(root, 'companion', 'windows', 'GridPlayerOpen.cs')].find((p) => fs4.existsSync(p));
  const cs = fs4.readFileSync(csPath, 'utf8');
  for (const needle of ['TakeFragParam(ref url, "gp_diag")', 'static string BuildPairMaster', 'static void CbLog(', '"cb.log"',
    'static string CbRedact', 'static void CbProbe', 'TakeFragParam(ref cbUrl, "gp_audio")', 'StoreMaster(pSlug']) {
    assert.ok(cs.includes(needle), needle);
  }
  // pair path never fetches upstream or calls chaturbate.com
  const pairBlock = cs.slice(cs.indexOf('bool cbPairIn'), cs.indexOf('else if (!dryRun && IsTokenMaster(cbUrl)'));
  assert.ok(!/TryRewriteTokenMaster|RefreshChaturbateToken|get_edge_hls_url_ajax|WebRequest\.Create/.test(pairBlock));
  // log sits next to ref-proxy.log
  assert.ok(cs.includes('Path.Combine(dir, "ref-proxy.log")') && cs.includes('Path.Combine(dir, "cb.log")'));
  const pyPath = [path4.join(root, 'local', 'gridplayer-cbmaster.py'), path4.join(root, 'companion', 'shared', 'gridplayer-cbmaster.py')].find((p) => fs4.existsSync(p));
  const cp = require('child_process');
  const pyTest = [
    'import importlib.util,sys,tempfile,os',
    'sp=importlib.util.spec_from_file_location("cb",sys.argv[1]);m=importlib.util.module_from_spec(sp);sp.loader.exec_module(m)',
    'V="https://e.live.mmcdn.com/v1/edge/streams/origin.bob.01M9QNVM487T8598R7F1GXTSK0/chunklist_4_video_1_llhls.m3u8?session=S"',
    'A=V.replace("video","audio")',
    't=m.build_pair_master(V,A,"5000000","1920x1080","avc1.640028,mp4a.40.2","60")',
    'assert "#EXT-X-MEDIA:TYPE=AUDIO" in t and "AUDIO=\\"audio\\"" in t and t.rstrip().endswith(V), t',
    'assert m.build_pair_master("https://evil.example/x.m3u8",A,"1","","","") is None',
    'assert m.build_pair_master(V,\'https://e.mmcdn.com/a"b\',"1","","","") is None',
    'u,d=m.take_param("https://chaturbate.com/bob/#gp_diag=a%20b","gp_diag"); assert u=="https://chaturbate.com/bob/" and d=="a b",(u,d)',
    'u,d=m.take_param(V+"#gp_audio=x&gp_diag=y&gp_bw=5","gp_diag"); assert u==V+"#gp_audio=x&gp_bw=5" and d=="y",u',
    'assert "ABCDEFGHIJKLMNOPQRSTUVWXYZ" not in m.redact("https://e/x.m3u8?token=ABCDEFGHIJKLMNOPQRSTUVWXYZ0123")',
    'assert "ABCDEFGHIJKLMNOPQRSTUVWXYZ" not in m.redact("https://e/x.m3u8#gp_audio=https%3A%2F%2Fe%2Fa.m3u8%3Fsession%3DABCDEFGHIJKLMNOPQRSTUVWXYZ0123")',
    'print("py ok")'
  ].join('\n');
  const res = cp.spawnSync('python3', ['-c', pyTest, pyPath], { encoding: 'utf8' });
  assert.strictEqual(res.status, 0, res.stderr || res.stdout);
  console.log('chunklist pair 1.11.13 / helper 1.9.5.0 tests passed');

  // ---- end to end with a mocked chrome + fetch (1.11.14) ----
  (async () => {
    const MASTER2 = MASTER.replace('token=t', 'token=t2');
    const ok = (body, st) => ({ ok: (st || 200) < 300, status: st || 200, json: async () => body, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
    // servers that hand out a new token on every lookup; masterFetch decides the answer per token URL
    const mkServer = (masterFetch, tokens) => {
      const calls = []; const opts = [];
      let n = 0;
      const f = async (url, o) => {
        url = String(url); calls.push(url); opts.push({ url, o: o || {} });
        if (/chatvideocontext/.test(url)) { const t = tokens[Math.min(n, tokens.length - 1)]; n++; return ok({ room_status: 'public', hls_source: t }); }
        if (/get_edge_hls_url_ajax/.test(url)) return ok({}, 404);
        if (/llhls\.m3u8\?token=/.test(url)) return masterFetch(url);
        return ok('', 404);
      };
      return { f, calls, opts, count: (u) => calls.filter((x) => x === u).length };
    };
    const mk = (fetchImpl) => {
      const c = { URL, Array, JSON, parseInt, RegExp, Set, Date, String, Math, Promise, AbortController, setTimeout, clearTimeout,
        encodeURIComponent, decodeURIComponent, document: { cookie: 'csrftoken=abc' }, fetch: fetchImpl,
        chrome: { scripting: { executeScript: async ({ func, args }) => [{ result: await func(...args) }] }, cookies: null } };
      vm.createContext(c);
      vm.runInContext(
        "const isHttpUrl = (u) => !!u && /^https?:/i.test(u);\n" +
        "const CB_HOST = /(^|\\.)(chaturbate\\.(com|eu|global)|uncams\\.com)$/i;\n" +
        // these cases exercise the special system, i.e. cbSpecialMode on
        "async function cbSpecialEnabled() { return true; }\n" +
        extractConst('CB_OFFLINE') + '\n' + extractConst('CB_NOT_ROOMS') + '\n' +
        ['isChaturbateFamilyUrl', 'cbFetchStreamInPage', 'cbPickStream', 'cbFetchStreamFromWorker', 'cbFmtTries',
         'resolveChaturbateStream', 'cbParseMaster', 'cbAbsoluteMaster', 'cbFetchMasterOnce', 'chaturbateRoomFromUrl',
         'canonicalChaturbateRoomUrl', 'resolveSite'].map(extractFn).join('\n'), c);
      return c;
    };
    const TAB = { id: 1, url: 'https://chaturbate.com/' };
    const ROOMURL = 'https://chaturbate.com/room_a/';

    // 1. success: one lookup, one master fetch, from the worker, credentials omit / no-store
    {
      const srv = mkServer(() => ok(BODY), [MASTER]);
      const r = await mk(srv.f).resolveSite(ROOMURL, TAB);
      assert.ok(r.cbPair && r.cbPair.video === BASE + 'chunklist_4_video_1_llhls.m3u8?session=S1');
      assert.strictEqual(r.url, r.cbPair.video);
      assert.strictEqual(srv.count(MASTER), 1);
      assert.strictEqual(srv.calls.filter((x) => /chatvideocontext/.test(x)).length, 1);
      const mo = srv.opts.find((x) => x.url === MASTER).o;
      assert.strictEqual(mo.credentials, 'omit');
      assert.strictEqual(mo.cache, 'no-store');
      assert.deepStrictEqual(Array.from(r.cbDiag), ['tab ctx 200 public url', 'master bg 200 parsed']);
    }
    // 2. first master fetch fails (403 session_duplicated): new token, fetched once, success
    {
      const srv = mkServer((u) => u === MASTER ? ok('w3: session_duplicated', 403) : ok(BODY), [MASTER, MASTER2]);
      const r = await mk(srv.f).resolveSite(ROOMURL, TAB);
      assert.ok(r.cbPair, JSON.stringify(r));
      assert.strictEqual(srv.count(MASTER), 1);
      assert.strictEqual(srv.count(MASTER2), 1);
      assert.ok(/master bg 403 \[w3: session_duplicated\]/.test(r.cbDiag.join(' | ')), JSON.stringify(r.cbDiag));
      assert.ok(/master2 bg 200 parsed/.test(r.cbDiag.join(' | ')));
    }
    // 3. network error (TypeError) on the first master: that token is never fetched again
    {
      const srv = mkServer((u) => { if (u === MASTER) throw new TypeError('Failed to fetch'); return ok(BODY); }, [MASTER, MASTER2]);
      const r = await mk(srv.f).resolveSite(ROOMURL, TAB);
      assert.ok(r.cbPair);
      assert.strictEqual(srv.count(MASTER), 1);
      assert.strictEqual(srv.count(MASTER2), 1);
    }
    // 4. both fail: cbFailed, no url (nothing forwarded), each token fetched at most once
    {
      const srv = mkServer(() => ok('w3: Forbidden', 403), [MASTER, MASTER2]);
      const r = await mk(srv.f).resolveSite(ROOMURL, TAB);
      assert.ok(r.cbFailed && !r.url && !r.cbPair, JSON.stringify(r));
      assert.strictEqual(r.cbFailed, 'HTTP 403 [w3: Forbidden]');
      assert.strictEqual(srv.count(MASTER), 1);
      assert.strictEqual(srv.count(MASTER2), 1);
      assert.ok(!/token=/.test(r.cbDiag.join(' ')));
    }
    // 5. retry lookup returns the SAME token: not fetched a second time
    {
      const srv = mkServer(() => ok('w3: Forbidden', 403), [MASTER]);
      const r = await mk(srv.f).resolveSite(ROOMURL, TAB);
      assert.ok(r.cbFailed);
      assert.strictEqual(srv.count(MASTER), 1);
      assert.ok(/same token again, not fetched/.test(r.cbDiag.join(' | ')));
    }
    // 6. lookup failure: room page as before (nothing spent)
    {
      const srv = mkServer(() => ok('', 404), []);
      srv.f = null;
      const c = mk(async () => ok({}, 403));
      const r = await c.resolveSite(ROOMURL, TAB);
      assert.ok(r.cbFailed && !r.url, JSON.stringify(r));   // no room-page fallback
    }
    console.log('chunklist pair end-to-end (mocked, 1.11.14) tests passed');
  })().catch((e) => { console.error(e); process.exit(1); });
}

// ---------- 1.9.6.0: Chaturbate proxy + no room-page fallback ----------
{
  const fs5 = require('fs'), path5 = require('path'), cp5 = require('child_process');
  const csPath = [path5.join(root, 'local', 'GridPlayerOpen.cs'), path5.join(root, 'companion', 'windows', 'GridPlayerOpen.cs')].find((p) => fs5.existsSync(p));
  const cs = fs5.readFileSync(csPath, 'utf8');
  for (const n of ['static void CbProxyHandle', 'CbProxyRewrite(LastMaster, null)', 'IsChaturbateRoomUrl(url)', 'GRIDPLAYER_CB_PROXY', '/cb/']) assert.ok(cs.includes(n), n);
  assert.ok(!cs.includes('fallback=room page'));
  const pyPath = [path5.join(root, 'local', 'gridplayer-cbmaster.py'), path5.join(root, 'companion', 'shared', 'gridplayer-cbmaster.py')].find((p) => fs5.existsSync(p));
  const py = fs5.readFileSync(pyPath, 'utf8');
  assert.ok(!py.includes('fallback=room page') && py.includes('def proxy_rewrite') && py.includes('return 3'));
  const os = require('os');
  const tmp = fs5.mkdtempSync(path5.join(os.tmpdir(), 'cbtest-'));
  const env = Object.assign({}, process.env, { TMPDIR: tmp });
  const run = (a) => cp5.spawnSync('python3', [pyPath, a], { encoding: 'utf8', env });
  // helper 1.9.9.0: room pages play in GridPlayer again -> passed on unchanged
  let r = run('https://chaturbate.com/room_a/');
  assert.strictEqual(r.status, 0); assert.strictEqual(r.stdout.trim(), 'https://chaturbate.com/room_a/');
  r = run('https://chaturbate.com/room_a/#gp_diag=x');
  assert.strictEqual(r.status, 0); assert.strictEqual(r.stdout.trim(), 'https://chaturbate.com/room_a/');
  // pair: served master points at loopback /cb/ paths
  const V = 'https://e.live.mmcdn.com/v1/edge/streams/origin.bob.01M9QNVM487T8598R7F1GXTSK0/chunklist_4_video_1_llhls.m3u8?session=S';
  const A = V.replace('video', 'audio');
  r = run(V + '#gp_audio=' + encodeURIComponent(A) + '&gp_source=' + encodeURIComponent('https://chaturbate.com/bob/') + '&gp_bw=5000000');
  assert.strictEqual(r.status, 0);
  const loop = r.stdout.trim().split('#')[0];
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/bob\.m3u8$/.test(loop), loop);
  const body = cp5.spawnSync('curl', ['-s', loop], { encoding: 'utf8' }).stdout;
  assert.ok(/URI="http:\/\/127\.0\.0\.1:\d+\/cb\/\d+\/chunklist_4_audio/.test(body), body);
  assert.ok(/http:\/\/127\.0\.0\.1:\d+\/cb\/\d+\/chunklist_4_video/.test(body), body);
  assert.ok(!body.includes('mmcdn.com'), body);
  cp5.spawnSync('pkill', ['-f', 'gridplayer-cbmaster']);
  console.log('helper 1.9.6.0 proxy / no room-page fallback tests passed');
}

// ---------- 1.11.15 / helper 1.9.7.0: "Chrome as fetcher" bridge ----------
{
  const fs6 = require('fs'), path6 = require('path');
  const man = JSON.parse(fs6.readFileSync(path6.join(root, 'manifest.json'), 'utf8'));
  assert.ok(man.permissions.includes('offscreen'));
  const offSrc = fs6.readFileSync(path6.join(root, 'offscreen.js'), 'utf8');
  assert.ok(fs6.readFileSync(path6.join(root, 'offscreen.html'), 'utf8').includes('offscreen.js'));
  // background wiring
  assert.ok(bg.includes("url: 'offscreen.html'") && bg.includes("type: 'gp-bridge-add', target: 'offscreen', key"));
  assert.ok(bg.includes('buildCbPairUrl(up.cbPair, up.cbRoom, cbDiagText(up.cbDiag, cbOutcome), bridgeKey)'));
  const g = { encodeURIComponent, URL, crypto: require('crypto').webcrypto, Uint8Array, Array };
  vm.createContext(g);
  vm.runInContext("const isHttpUrl = (u) => !!u && /^https?:/i.test(u);\n" +
    ['isCleanHttpUrl', 'withGpParam', 'buildCbPairUrl', 'cbNewBridgeKey'].map(extractFn).join('\n'), g);
  const key = g.cbNewBridgeKey();
  assert.ok(/^[a-f0-9]{32}$/.test(key));
  const pairUrl = g.buildCbPairUrl({ video: 'https://e.live.mmcdn.com/x/chunklist_3_video_1_llhls.m3u8?session=S', audio: null, bandwidth: 5 }, 'https://chaturbate.com/r/', 'd', key);
  assert.ok(pairUrl.includes('&gp_bridge=' + key));
  assert.ok(!g.buildCbPairUrl({ video: 'https://e.live.mmcdn.com/x/v.m3u8' }, null, null, 'nothex').includes('gp_bridge'));
  // helper source
  const csPath = [path6.join(root, 'local', 'GridPlayerOpen.cs'), path6.join(root, 'companion', 'windows', 'GridPlayerOpen.cs')].find((p) => fs6.existsSync(p));
  const cs = fs6.readFileSync(csPath, 'utf8');
  for (const n of ['static void BridgeHandle', 'static void BridgeServe', 'static string StripLlHls', 'BridgePortFirst = 47811',
    'BridgePortLast = 47830', '/bridge/next', '/bridge/result/', 'h.EndsWith(".live.mmcdn.com")', 'TakeFragParam(ref cbUrl, "gp_bridge")',
    '"bridge GET "', 'bridge gone']) assert.ok(cs.includes(n), n);
  assert.ok(/PART\|PART-INF\|PRELOAD-HINT\|SERVER-CONTROL\|RENDITION-REPORT/.test(cs));

  // offscreen.js with mocked fetch: finds the helper's port, takes a job, fetches it with
  // credentials omit / no-store, posts status + bytes back; refuses non-CDN urls.
  (async () => {
    const KEY = 'c'.repeat(32);
    const PORT = 47813;
    const posts = [];
    const cdnCalls = [];
    let served = 0;
    const jobs = [
      { id: 1, url: 'https://edge30-waw.live.mmcdn.com/v1/x/chunklist_3_video_1_llhls.m3u8?session=S', range: null },
      { id: 2, url: 'https://edge30-waw.live.mmcdn.com/v1/x/seg_3_100.m4s?session=S', range: 'bytes=0-99' },
      { id: 3, url: 'https://evil.example/steal', range: null }
    ];
    const resp = (status, body, headers) => ({
      status, ok: status >= 200 && status < 300, url: '',
      headers: { get: (h) => (headers || {})[h.toLowerCase()] || null },
      json: async () => JSON.parse(body), arrayBuffer: async () => new TextEncoder().encode(body || '').buffer
    });
    const ctx = { URL, AbortController, setTimeout, clearTimeout, Promise, TextEncoder, ArrayBuffer, String, JSON, Map, Date,
      chrome: undefined,
      fetch: async (url, opts) => {
        url = String(url);
        let m = /^http:\/\/127\.0\.0\.1:(\d+)\/bridge\/(hello|next|result\/(\d+))\?key=([a-f0-9]+)$/.exec(url);
        if (m) {
          if (+m[1] !== PORT) throw new TypeError('Failed to fetch');   // connection refused
          if (m[4] !== KEY) return resp(403, 'wrong key');
          if (m[2] === 'hello') return resp(200, 'gridplayer-bridge 1');
          if (m[2] === 'next') {
            if (served < jobs.length) return resp(200, JSON.stringify(jobs[served++]));
            await new Promise((r) => setTimeout(r, 20));
            return resp(204, '');
          }
          posts.push({ id: +m[3], headers: opts.headers, bytes: opts.body.byteLength });
          return resp(204, '');
        }
        cdnCalls.push({ url, opts });
        return resp(url.includes('.m3u8') ? 200 : 206, url.includes('.m3u8') ? '#EXTM3U\n' : 'x'.repeat(100),
          { 'content-type': url.includes('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4', 'content-range': url.includes('.m3u8') ? '' : 'bytes 0-99/1000' });
      }
    };
    vm.createContext(ctx);
    vm.runInContext(offSrc + '\nthis.gpBridgeAdd = gpBridgeAdd; this.gpBridges = gpBridges; this.gpBridgeUrlAllowed = gpBridgeUrlAllowed;', ctx);
    assert.ok(ctx.gpBridgeUrlAllowed('https://edge30-waw.live.mmcdn.com/a.m4s'));
    assert.ok(!ctx.gpBridgeUrlAllowed('http://edge30-waw.live.mmcdn.com/a.m4s'));
    assert.ok(!ctx.gpBridgeUrlAllowed('https://live.mmcdn.com.evil.example/a'));
    assert.strictEqual(await ctx.gpBridgeAdd('nothex'), false);
    assert.strictEqual(await ctx.gpBridgeAdd(KEY), true);
    assert.strictEqual(ctx.gpBridges.get(KEY).port, PORT);
    const t0 = Date.now();
    while (posts.length < 3 && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 20));
    ctx.gpBridges.delete(KEY);   // stop workers
    assert.strictEqual(posts.length, 3, JSON.stringify(posts));
    const byId = (id) => posts.find((p) => p.id === id);
    assert.strictEqual(byId(1).headers['X-GP-Status'], '200');
    assert.strictEqual(byId(1).headers['X-GP-Content-Type'], 'application/vnd.apple.mpegurl');
    assert.strictEqual(byId(2).headers['X-GP-Status'], '206');
    assert.strictEqual(byId(2).headers['X-GP-Content-Range'], 'bytes 0-99/1000');
    assert.strictEqual(byId(2).bytes, 100);
    assert.strictEqual(byId(3).headers['X-GP-Status'], '403');   // non-CDN url refused, never fetched
    assert.strictEqual(cdnCalls.length, 2);
    for (const c of cdnCalls) { assert.strictEqual(c.opts.credentials, 'omit'); assert.strictEqual(c.opts.cache, 'no-store'); }
    assert.strictEqual(cdnCalls.find((c) => c.url.includes('seg_3')).opts.headers.Range, 'bytes=0-99');
    console.log('Chrome bridge 1.11.15 (offscreen, mocked) tests passed');
  })().catch((e) => { console.error(e); process.exit(1); });
}

// ---------- 1.11.16 / helper 1.9.8.0: all qualities (gp_master) ----------
{
  const fs7 = require('fs'), path7 = require('path');
  const g = { encodeURIComponent, URL, btoa, TextEncoder, Uint8Array };
  vm.createContext(g);
  vm.runInContext("const isHttpUrl = (u) => !!u && /^https?:/i.test(u);\n" +
    ['isCleanHttpUrl', 'withGpParam', 'buildCbPairUrl', 'cbParseMaster', 'cbAbsoluteMaster', 'cbBase64Url', 'stripGpAll'].map(extractFn).join('\n'), g);
  const B = 'https://edge30-waw.live.mmcdn.com/v1/edge/streams/origin.bob.X/';
  const MASTER = '#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-INDEPENDENT-SEGMENTS\n' +
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="audio",DEFAULT=YES,URI="chunklist_5_audio_1_llhls.m3u8?session=S"\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=5128000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud"\nchunklist_3_video_1_llhls.m3u8?session=S\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720,AUDIO="aud"\nchunklist_2_video_1_llhls.m3u8?session=S\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="aud"\n' + B + 'chunklist_0_video_1_llhls.m3u8?session=S\n';
  const masterUrl = B + 'llhls.m3u8?token=T';
  const pair = g.cbParseMaster(MASTER, masterUrl);
  pair.master = g.cbAbsoluteMaster(MASTER, masterUrl);
  assert.ok(pair.master.includes('URI="' + B + 'chunklist_5_audio_1_llhls.m3u8?session=S"'));
  assert.ok(pair.master.includes('\n' + B + 'chunklist_2_video_1_llhls.m3u8?session=S\n'));
  assert.ok(!/URI="chunklist/.test(pair.master) && !/\nchunklist_/.test(pair.master));
  const enc = g.cbBase64Url(pair.master);
  assert.ok(/^[A-Za-z0-9_-]+$/.test(enc));
  assert.strictEqual(Buffer.from(enc, 'base64url').toString('utf8'), pair.master);
  const url = g.buildCbPairUrl(pair, 'https://chaturbate.com/bob/', 'd', 'a'.repeat(32));
  const m = /[&#]gp_master=([A-Za-z0-9_-]+)(?:&|$)/.exec(url.slice(url.indexOf('#')));
  assert.ok(m, url);
  assert.strictEqual(Buffer.from(m[1], 'base64url').toString('utf8'), pair.master);
  assert.ok(!g.stripGpAll(url).includes('gp_'));
  assert.ok(url.length < 8000, 'link length ' + url.length);
  // helper source + python strips gp_master
  const csPath = [path7.join(root, 'local', 'GridPlayerOpen.cs'), path7.join(root, 'companion', 'windows', 'GridPlayerOpen.cs')].find((p) => fs7.existsSync(p));
  const cs = fs7.readFileSync(csPath, 'utf8');
  for (const n of ['TakeFragParam(ref cbUrl, "gp_master")', 'static string BuildAllVariantMaster', 'static string BestVariantMaster', 'pair: built all-quality master'])
    assert.ok(cs.includes(n), n);
  const pyPath = [path7.join(root, 'local', 'gridplayer-cbmaster.py'), path7.join(root, 'companion', 'shared', 'gridplayer-cbmaster.py')].find((p) => fs7.existsSync(p));
  assert.ok(fs7.readFileSync(pyPath, 'utf8').includes('take_param(url, "gp_master")'));
  console.log('all qualities 1.11.16 / helper 1.9.8.0 (gp_master) tests passed');
}
