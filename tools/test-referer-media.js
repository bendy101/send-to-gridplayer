#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.resolve(__dirname, '..');
const bg = fs.readFileSync(path.join(root, 'background.js'), 'utf8');

function extractFn(name) {
  const re = new RegExp('function ' + name + '\\([^{]*\\{');
  const m = re.exec(bg);
  assert(m, name + ' not found');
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

const ctx = { URL, RegExp, String, console };
vm.createContext(ctx);
vm.runInContext(
  extractFn('isHttpUrl') +
  extractConst('CT_VIDEO') +
  extractFn('pathOf') +
  extractFn('typeFromUrl') +
  extractFn('classify') +
  extractFn('originReferer') +
  extractFn('withGpReferer') +
  extractFn('stripGpReferer') +
  extractFn('pickMediaFromPlayerHtml'),
  ctx
);

const {
  classify, withGpReferer, stripGpReferer, originReferer, pickMediaFromPlayerHtml, typeFromUrl
} = ctx;

// classify: video/* even with a weird extension
assert.strictEqual(classify('https://cdn.example/v.mp6', 'video/mp4'), 'video');
assert.strictEqual(classify('https://cdn.example/v.mp6', 'video/mp4; charset=binary'), 'video');
assert.strictEqual(classify('https://cdn.example/v.mp4', ''), 'video');
assert.strictEqual(typeFromUrl('https://cdn.example/v.mp6'), null);
assert.strictEqual(classify('https://cdn.example/v.mp6', 'text/html'), null);

const media = 'https://cdn.example/videos/file.mp4';
const page = 'https://watch.example/article/1.html';
const wrapped = withGpReferer(media, page);
assert.ok(wrapped.startsWith(media + '#gp_referer='), wrapped);
assert.strictEqual(decodeURIComponent(wrapped.split('gp_referer=')[1]), 'https://watch.example/');
assert.strictEqual(stripGpReferer(wrapped), media);
assert.strictEqual(originReferer(page), 'https://watch.example/');
// idempotent wrap
const twice = withGpReferer(wrapped, page);
assert.strictEqual(stripGpReferer(twice), media);

// pick the real .mp4, not the bot-trap .mp6, from a saved player page if present
const playPath = '/tmp/gp-showcam/play.html';
if (fs.existsSync(playPath)) {
  const html = fs.readFileSync(playPath, 'utf8');
  const picked = pickMediaFromPlayerHtml(html);
  assert.ok(picked, 'expected a media URL from play.html');
  assert.ok(/\\.mp4(\\?|$)/i.test(picked) || picked.includes('.mp4'), picked);
  assert.ok(!/\\.mp6(\\?|$)/i.test(picked), 'must not pick the trap URL: ' + picked);
  console.log('picked', picked);
} else {
  const html = `
    video.src='https://trap.example/a.mp6';
    } else {
    video.src='https://cdn.example/real.mp4';
    }
  `;
  assert.strictEqual(pickMediaFromPlayerHtml(html), 'https://cdn.example/real.mp4');
}

console.log('all referer/media tests passed');
