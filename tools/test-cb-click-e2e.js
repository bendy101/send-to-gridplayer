#!/usr/bin/env node
// Run from the repo root: node tools/test-cb-click-e2e.js
// 1.11.19: full context-menu click handler (background.js loaded whole, mocked
// chrome APIs). Chaturbate with special mode off must launch
// gridplayer:https%3A%2F%2Fchaturbate.com%2F<room>%2F for a listing thumbnail
// and for a right-click on the room page (video playing, sniffed mmcdn).
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.resolve(__dirname, '..');
const bg = fs.readFileSync(path.join(root, 'background.js'), 'utf8');
const sites = fs.readFileSync(path.join(root, 'ytdlp-sites.js'), 'utf8');
const man = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
assert.strictEqual(man.version, '1.11.19');

function ev() { const l = []; return { addListener: (f) => l.push(f), listeners: l }; }

function mkEnv(opts) {
  opts = opts || {};
  const env = { clicks: [], launches: [], notes: [], fetches: [], offscreenCreated: 0, errors: [] };
  const store = { sync: Object.assign({}, opts.sync), local: Object.assign({}, opts.local), session: {} };
  const area = (a) => ({
    get: async (k) => {
      if (k == null) return Object.assign({}, store[a]);
      const keys = Array.isArray(k) ? k : [k];
      const o = {};
      for (const x of keys) if (x in store[a]) o[x] = store[a][x];
      return o;
    },
    set: async (o) => { Object.assign(store[a], o); },
    remove: async () => {}
  });
  const click = ev();
  const chrome = {
    runtime: {
      onInstalled: ev(), onStartup: ev(), lastError: undefined,
      getPlatformInfo: async () => ({ os: 'win' }),
      sendMessage: async () => ({ ok: true }),
      getURL: (p) => 'chrome-extension://test/' + p
    },
    contextMenus: { onClicked: click, removeAll: (cb) => cb && cb(), create: (o, cb) => cb && cb(), update: (id, o, cb) => cb && cb() },
    webRequest: { onBeforeRequest: ev(), onResponseStarted: ev() },
    storage: { sync: area('sync'), local: area('local'), session: area('session'), onChanged: ev() },
    tabs: {
      onRemoved: ev(), onActivated: ev(), onUpdated: ev(), onCreated: ev(),
      query: async () => [opts.tab],
      get: async () => opts.tab,
      sendMessage: async () => Object.assign({ href: null, onLink: false, onMedia: false, mediaSrc: null, big: false }, opts.cs || {}),
      create: async () => { throw new Error('unexpected tabs.create'); },
      update: async () => ({}),
      remove: async () => {}
    },
    windows: { onFocusChanged: ev() },
    action: { setBadgeBackgroundColor: async () => {}, setBadgeText: async () => {}, setTitle: async () => {} },
    notifications: { create: (o, cb) => { env.notes.push(o && o.message); cb && cb('n'); } },
    scripting: {
      executeScript: async ({ func, args }) => {
        const src = String(func);
        if (args && typeof args[0] === 'string' && args[0].startsWith('gridplayer:')) env.launches.push(args[0]);
        if (/clipboard|execCommand/i.test(src)) return [{ result: true }];
        return [{ result: null }];
      }
    },
    offscreen: {
      hasDocument: async () => false,
      createDocument: async () => { env.offscreenCreated++; },
      closeDocument: async () => {}
    },
    cookies: { get: async () => null }
  };
  const ctx = {
    chrome, console: { log() {}, warn() {}, error: (...a) => env.errors.push(a.map(String).join(' ')) },
    URL, URLSearchParams, TextEncoder, TextDecoder, AbortController, setTimeout, clearTimeout, setInterval, clearInterval,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'), btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    fetch: async (u) => { env.fetches.push(String(u)); throw new TypeError('network disabled in test'); },
    self: null
  };
  ctx.self = ctx;
  ctx.importScripts = () => { vm.runInContext(sites, ctx); };
  vm.createContext(ctx);
  vm.runInContext(bg, ctx, { filename: 'background.js' });
  env.click = click.listeners[0];
  env.ctx = ctx;
  return env;
}

async function run(env, info, tab) {
  await env.click(Object.assign({ menuItemId: 'send-to-gridplayer' }, info), tab);
  await new Promise((r) => setTimeout(r, 20));
}

const ROOM = 'https://chaturbate.com/room_a/';
const WANT = 'gridplayer:' + encodeURIComponent(ROOM);
const MM = 'https://edge30-waw.live.mmcdn.com/v1/edge/streams/origin.room_a.01ABCDEFGH/llhls.m3u8?token=t';

(async () => {
  // 1. Listing page, right-click on a thumbnail link to the room.
  {
    const tab = { id: 7, url: 'https://chaturbate.com/' };
    const env = mkEnv({ tab, cs: { href: ROOM, onLink: true } });
    env.ctx.tabs = null;
    await run(env, { pageUrl: tab.url, linkUrl: ROOM, mediaType: undefined }, tab);
    assert.deepStrictEqual(env.launches, [WANT], 'thumbnail: ' + JSON.stringify({ l: env.launches, n: env.notes, e: env.errors }));
    assert.strictEqual(env.offscreenCreated, 0);
    console.log('ok  listing thumbnail ->', env.launches[0]);
  }
  // 1b. Listing thumbnail where Chrome gives no linkUrl; content.js found the card link.
  {
    const tab = { id: 8, url: 'https://chaturbate.com/female-cams/' };
    const env = mkEnv({ tab, cs: { href: 'https://chaturbate.com/room_a', onLink: true, onMedia: true } });
    await run(env, { pageUrl: tab.url, srcUrl: 'https://thumb.live.mmcdn.com/riw/room_a.mp4' }, tab);
    assert.deepStrictEqual(env.launches, [WANT], 'thumbnail cs link: ' + JSON.stringify({ l: env.launches, n: env.notes, e: env.errors }));
    console.log('ok  listing thumbnail (content.js link) ->', env.launches[0]);
  }
  // 2. Room page, right-click on the playing video: video context, sniffed mmcdn master in the tab.
  {
    const tab = { id: 9, url: ROOM };
    const env = mkEnv({ tab, cs: { onMedia: true, big: true, mediaSrc: null } });
    vm.runInContext('tabs.set(9, [{ url: ' + JSON.stringify(MM) + ', type: "hls", time: Date.now() }])', env.ctx);
    await run(env, { pageUrl: ROOM, frameUrl: ROOM, mediaType: 'video', srcUrl: undefined }, tab);
    assert.deepStrictEqual(env.launches, [WANT], 'room page: ' + JSON.stringify({ l: env.launches, n: env.notes, e: env.errors }));
    assert.strictEqual(env.offscreenCreated, 0);
    assert.ok(!env.fetches.some((u) => /chaturbate/.test(u)), 'no room lookup');
    console.log('ok  room page video ->', env.launches[0]);
  }
  // 2b. Room page, right-click next to the player (page context), sniffed mmcdn.
  {
    const tab = { id: 10, url: 'https://chaturbate.com/room_a' };
    const env = mkEnv({ tab, cs: {} });
    vm.runInContext('tabs.set(10, [{ url: ' + JSON.stringify(MM) + ', type: "hls", time: Date.now() }])', env.ctx);
    await run(env, { pageUrl: tab.url }, tab);
    assert.deepStrictEqual(env.launches, ['gridplayer:' + encodeURIComponent(ROOM)], 'room page near: ' + JSON.stringify({ l: env.launches, n: env.notes, e: env.errors }));
    console.log('ok  room page (no trailing slash) ->', env.launches[0]);
  }
  // 3. Special mode ON keeps the special system (room lookup attempted, no plain pass-through expectation here).
  {
    const tab = { id: 11, url: ROOM };
    const env = mkEnv({ tab, cs: {}, sync: { cbSpecialMode: true } });
    await run(env, { pageUrl: ROOM }, tab);
    assert.ok(env.fetches.some((u) => /chaturbate/.test(u)), 'special mode on: room lookup runs');
    console.log('ok  special mode on still uses the lookup');
  }
  // helper: room pages are passed on (Windows source)
  const cs = fs.readFileSync([path.join(root, 'local', 'GridPlayerOpen.cs'), path.join(root, 'companion', 'windows', 'GridPlayerOpen.cs')].find((p) => fs.existsSync(p)), 'utf8');
  assert.ok(!cs.includes('nothing launched (room pages do not play in GridPlayer)'));
  console.log('Chaturbate click e2e 1.11.19 tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
