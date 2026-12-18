#!/usr/bin/env node
// Run from the repo root: node tools/test-ytdlp-sites.js
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'ytdlp-sites.js'), 'utf8');
const bg = fs.readFileSync(path.join(root, 'background.js'), 'utf8');
const ctx = { self: {}, console, URL, RegExp, Array, Object, Set };
vm.createContext(ctx);
vm.runInContext(src, ctx);
const isYtdlpSupportedUrl = ctx.self.isYtdlpSupportedUrl || ctx.isYtdlpSupportedUrl;
assert.equal(typeof isYtdlpSupportedUrl, 'function', 'generated matcher missing');

// Policy helpers copied from background.js (source of truth: that file).
function extractFn(name) {
  const re = new RegExp('function ' + name + '\\([^{]*\\{');
  const m = re.exec(bg);
  assert(m, name + ' not found in background.js');
  let i = m.index, depth = 0, started = false;
  for (; i < bg.length; i++) {
    if (bg[i] === '{') { depth++; started = true; }
    else if (bg[i] === '}') { depth--; if (started && depth === 0) { i++; break; } }
  }
  return bg.slice(m.index, i);
}
function extractConst(name) {
  const re = new RegExp('const ' + name + ' = [\\s\\S]*?;\\n');
  const m = re.exec(bg);
  assert(m, name + ' not found');
  return m[0];
}
const policyCtx = {
  isHttpUrl: (url) => /^https?:\/\//i.test(url),
  isYtdlpSupportedUrl,
  ensureYtdlpSites: () => {},
  URL, RegExp, Array, Object, Set, console,
};
vm.runInNewContext(
  extractConst('CB_HOST') + extractConst('CB_NOT_ROOMS') +
  extractConst('SC_HOST') + extractConst('SC_NOT_ROOMS') +
  extractFn('chaturbateRoomFromUrl') + extractFn('stripchatRoomFromUrl') +
  extractFn('isChaturbateFamilyUrl') + extractFn('isStripchatFamilyUrl') +
  extractConst('X_HOST') + extractFn('isXHostUrl') + extractFn('xStatusUrl') +
  extractFn('isYtdlpPassThrough'),
  policyCtx
);
const { isYtdlpPassThrough, chaturbateRoomFromUrl, stripchatRoomFromUrl } = policyCtx;

const cases = [
  // required samples
  ['https://bongacams.com/SomeRoom', true, true, 'bongacams room'],
  ['https://de.bongacams.com/SomeRoom', true, true, 'bongacams room (subdomain)'],
  ['https://www.cam4.com/some_room', true, true, 'cam4 room'],
  ['https://www.camsoda.com/lizzhopf', true, true, 'camsoda room'],
  ['https://www.youtube.com/watch?v=dQw4w9wgGcQ', true, true, 'YouTube watch'],
  ['https://youtu.be/dQw4w9wgGcQ', true, true, 'youtu.be'],
  ['https://example.com/not-a-video', false, false, 'unsupported site'],
  ['https://this-is-not-a-real-site.invalid/foo', false, false, 'random unsupported host'],
  // Stripchat stays on the helper path even though yt-dlp lists the site
  ['https://stripchat.com/SherryAgins', true, true, 'stripchat room (table + policy room)'],
  ['https://xhamsterlive.com/hard_greek_fuck', false, true, 'xhamsterlive room (helper only)'],
  // listings / homes must not count
  ['https://bongacams.com/', false, false, 'bongacams homepage'],
  ['https://www.youtube.com/', false, false, 'YouTube homepage'],
  ['https://www.youtube.com/results?search_query=test', false, false, 'YouTube search'],
  ['https://www.cam4.com/', false, false, 'cam4 homepage'],
  ['https://chaturbate.com/female-cams/', true, false, 'chaturbate listing (yt-dlp broad; policy denies)'],
  ['https://chaturbate.com/siswet19/', true, true, 'chaturbate room (table + canonical-room policy)'],
  ['https://stripchat.com/girls', true, false, 'stripchat listing (yt-dlp broad; policy denies)'],
  ['https://www.youtube.com/shorts/abcdefghijk', true, true, 'YouTube short'],
  ['https://www.twitch.tv/pokimane', true, true, 'Twitch channel'],
  // xHamster video pages (language subdomains, m., query). Listings and /embed/ are not the watch URL.
  ['https://xhamster.com/videos/three-college-slut-ass-in-my-bed-xhfsBIK', true, true, 'xhamster video'],
  ['https://de.xhamster.com/videos/three-college-slut-ass-in-my-bed-xhfsBIK', true, true, 'xhamster video (de.)'],
  ['https://www.xhamster.com/videos/three-college-slut-ass-in-my-bed-xhfsBIK', true, true, 'xhamster video (www)'],
  ['https://m.xhamster.com/videos/three-college-slut-ass-in-my-bed-xhfsBIK', true, true, 'xhamster video (m.)'],
  ['https://xhamster.com/videos/three-college-slut-ass-in-my-bed-xhfsBIK?from=search', true, true, 'xhamster video with query'],
  ['https://xhamster.com/', false, false, 'xhamster homepage'],
  ['https://xhamster.com/videos', false, false, 'xhamster videos listing'],
  ['https://xhamster.com/embed/xhfsBIK', false, false, 'xhamster embed path (not in table)'],
];

let failed = 0;
for (const [url, table, policy, label] of cases) {
  const t = isYtdlpSupportedUrl(url);
  const p = isYtdlpPassThrough(url);
  const okT = t === table;
  const okP = p === policy;
  if (!okT || !okP) {
    failed++;
    console.error('FAIL', label, { url, tableGot: t, tableWant: table, policyGot: p, policyWant: policy });
  } else {
    console.log('ok  ', label);
  }
}

// Policy: CB/SC rooms are pass-through (then resolveSite runs first in the
// extension). Listings on those hosts are not.
assert(chaturbateRoomFromUrl('https://chaturbate.com/siswet19/'));
assert(!chaturbateRoomFromUrl('https://chaturbate.com/female-cams/'));
assert(stripchatRoomFromUrl('https://stripchat.com/SherryAgins'));
assert(stripchatRoomFromUrl('https://xhamsterlive.com/hard_greek_fuck'));
assert(!stripchatRoomFromUrl('https://stripchat.com/girls'));

const meta = isYtdlpSupportedUrl._meta || {};
console.log('meta', meta);
const bytes = fs.statSync(path.join(root, 'ytdlp-sites.js')).size;
console.log('ytdlp-sites.js', bytes, 'bytes');

if (failed) {
  console.error(failed + ' case(s) failed');
  process.exit(1);
}
console.log('all cases passed');
