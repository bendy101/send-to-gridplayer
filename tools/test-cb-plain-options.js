#!/usr/bin/env node
// Run from the repo root: node tools/test-cb-plain-options.js
// 1.11.18: Chaturbate special mode off by default (plain room URL), options page.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.resolve(__dirname, '..');
const bg = fs.readFileSync(path.join(root, 'background.js'), 'utf8');
const man = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));

function extractFn(name) {
  const re = new RegExp('function ' + name + '\\([^{]*\\{');
  const m = re.exec(bg);
  assert(m, name + ' not found');
  let i = m.index, depth = 0, started = false;
  for (; i < bg.length; i++) {
    if (bg[i] === '{') { depth++; started = true; }
    else if (bg[i] === '}') { depth--; if (started && depth === 0) { i++; break; } }
  }
  const start = bg.slice(Math.max(0, m.index - 6), m.index) === 'async ' ? m.index - 6 : m.index;
  return bg.slice(start, i);
}
function extractConst(name) {
  const m = new RegExp('(?:const|let) ' + name + ' = [\\s\\S]*?;\\n').exec(bg);
  assert(m, name + ' not found');
  return m[0];
}

assert.strictEqual(man.version, '1.11.18');
assert.strictEqual(man.options_ui.page, 'options.html');
assert.strictEqual(man.options_ui.open_in_tab, true);
assert.ok(/const CB_SPECIAL_MODE = false;/.test(bg), 'hard-coded flag default off');

const y = { self: {}, URL };
vm.createContext(y);
vm.runInContext(fs.readFileSync(path.join(root, 'ytdlp-sites.js'), 'utf8'), y);

// fake storage
function mkStorage(init) {
  const data = { sync: Object.assign({}, (init || {}).sync), local: Object.assign({}, (init || {}).local) };
  const listeners = [];
  const mk = (a) => ({
    get: async (k) => (k in data[a] ? { [k]: data[a][k] } : {}),
    set: async (o) => { for (const k of Object.keys(o)) { const old = data[a][k]; data[a][k] = o[k];
      for (const l of listeners) l({ [k]: { oldValue: old, newValue: o[k] } }, a); } }
  });
  return { data, sync: mk('sync'), local: mk('local'), onChanged: { addListener: (l) => listeners.push(l) } };
}

function mkCtx(storage, extra) {
  const c = Object.assign({
    URL, console, encodeURIComponent, decodeURIComponent, Set, Promise,
    isHttpUrl: (u) => !!u && /^https?:/i.test(u),
    isYtdlpSupportedUrl: y.self.isYtdlpSupportedUrl, ensureYtdlpSites() {},
    chrome: { storage, offscreen: null }
  }, extra || {});
  vm.createContext(c);
  vm.runInContext(
    ['CB_HOST', 'CB_NOT_ROOMS', 'SC_HOST', 'SC_NOT_ROOMS', 'X_HOST', 'CB_SPECIAL_MODE', 'cbSpecialMode', 'cbSpecialLoaded'].map(extractConst).join('') +
    ['storageArea', 'loadCbSpecialSetting', 'ensureCbSpecialLoaded', 'cbSpecialEnabled', 'cbCloseOffscreenIfIdle',
     'cbPlainRoomForClick', 'chaturbateRoomFromUrl', 'canonicalChaturbateRoomUrl', 'stripchatRoomFromUrl',
     'isChaturbateFamilyUrl', 'isStripchatFamilyUrl', 'isXHostUrl', 'xStatusUrl', 'isYtdlpPassThrough',
     'chooseOpenRoute', 'isMmcdnHost', 'isTokenUrl', 'mmcdnSlug', 'stripGpAll', 'looksLikeStream', 'typeFromUrl',
     'pathOf', 'stripGpReferer', 'isLoopbackUrl', 'isSpecialOrYtdlpUrl', 'resolveSite'].map(extractFn).join('\n'), c);
  // the top-level storage.onChanged listener for cbSpecialMode
  const li = bg.indexOf("if (!changes || !changes.cbSpecialMode) return;");
  const ls = bg.lastIndexOf('try {', li), le = bg.indexOf("} catch (e) { /* storage events unavailable */ }", li);
  vm.runInContext(bg.slice(ls, le) + "} catch (e) {}", c);
  return c;
}

(async () => {
  // ---- setting: default off, stored value wins, reacts to changes ----
  {
    const st = mkStorage();
    const c = mkCtx(st);
    assert.strictEqual(await c.cbSpecialEnabled(), false);
    await st.sync.set({ cbSpecialMode: true });
    await new Promise((r) => setTimeout(r, 0));
    assert.strictEqual(await c.cbSpecialEnabled(), true, 'turned on without reload');
    await st.sync.set({ cbSpecialMode: false });
    await new Promise((r) => setTimeout(r, 0));
    assert.strictEqual(await c.cbSpecialEnabled(), false, 'turned off without reload');
    const c2 = mkCtx(mkStorage({ local: { cbSpecialMode: true } }));
    assert.strictEqual(await c2.cbSpecialEnabled(), true, 'local fallback');
  }

  // ---- plain room choice ----
  const c = mkCtx(mkStorage());
  const ROOM = 'https://chaturbate.com/room_a/';
  const LIST = 'https://chaturbate.com/';
  const MM = 'https://edge30-waw.live.mmcdn.com/v1/edge/streams/origin.room_a.01ABCDEFGH/llhls.m3u8?token=t';
  let r = c.cbPlainRoomForClick({ tabUrl: LIST, pageUrl: LIST, chromeLink: 'https://chaturbate.com/room_a' });
  assert.strictEqual(r.url, ROOM, 'thumbnail link normalized');
  r = c.cbPlainRoomForClick({ tabUrl: LIST, pageUrl: LIST, csLink: 'https://chaturbate.eu/room_b/?x=1' });
  assert.strictEqual(r.url, 'https://chaturbate.com/room_b/', 'content-script link, mirror host');
  r = c.cbPlainRoomForClick({ tabUrl: LIST, pageUrl: LIST, csLink: 'https://chaturbate.com/room_b/', bigPlayer: true });
  assert.strictEqual(r, null, 'listing, no room: normal logic');
  r = c.cbPlainRoomForClick({ tabUrl: 'https://chaturbate.com/room_a/', pageUrl: 'https://chaturbate.com/room_a/', sniffedUrl: MM });
  assert.strictEqual(r.url, ROOM, 'room page, not sniffed mmcdn');
  r = c.cbPlainRoomForClick({ tabUrl: 'https://uncams.com/room_c/', pageUrl: 'https://uncams.com/room_c/' });
  assert.strictEqual(r.url, 'https://chaturbate.com/room_c/');
  r = c.cbPlainRoomForClick({ tabUrl: 'https://chaturbate.com/room_a/', chromeLink: 'https://chaturbate.com/room_d/' });
  assert.strictEqual(r.url, 'https://chaturbate.com/room_d/', 'cursor room beats tab room');
  r = c.cbPlainRoomForClick({ tabUrl: 'https://chaturbate.com/room_a/', hadSelection: true, selectionUrl: 'https://example.com/' });
  assert.strictEqual(r, null, 'selection left to normal logic');
  r = c.cbPlainRoomForClick({ tabUrl: 'https://xhamsterlive.com/someone', chromeLink: null });
  assert.strictEqual(r, null);
  r = c.cbPlainRoomForClick({ tabUrl: 'https://www.youtube.com/watch?v=x' });
  assert.strictEqual(r, null);

  // ---- resolveSite: off -> plain room, no network; on -> special path ----
  let fetched = 0;
  const c3 = mkCtx(mkStorage(), { fetch: async () => { fetched++; throw new Error('network'); } });
  const s = await c3.resolveSite('https://chaturbate.com/room_a', { id: 1, url: ROOM });
  assert.strictEqual(JSON.stringify(s), JSON.stringify({ url: ROOM }));
  assert.strictEqual(fetched, 0, 'no room lookup when off');
  const route = c3.chooseOpenRoute(s.url, {});
  assert.strictEqual(route.route, 'chaturbate');
  assert.strictEqual(route.openUrl, ROOM);
  assert.ok(!/gp_/.test(route.openUrl));

  // ---- bridge never created/started when off ----
  {
    let created = 0;
    const c4 = mkCtx(mkStorage());
    c4.chrome.offscreen = { createDocument: async () => { created++; }, hasDocument: async () => false };
    vm.runInContext(['cbEnsureOffscreen', 'cbStartBridge', 'cbNewBridgeKey'].map(extractFn).join('\n'), c4);
    assert.strictEqual(await c4.cbStartBridge('a'.repeat(32)), 'bridge: Chaturbate special mode off');
    assert.strictEqual(created, 0);
  }

  // ---- wiring ----
  assert.ok(/if \(!\(await cbSpecialEnabled\(\)\)\) \{\s*const cbDecided = cbPlainRoomForClick\(parts\);/.test(bg));
  const rt = bg.indexOf('async function resolveTarget(');
  const body = bg.slice(rt, bg.indexOf('\n}\n', rt));
  assert.ok(body.indexOf('cbPlainRoomForClick') < body.indexOf('findMasterPlaylist'), 'room decided before sniffing');

  // ---- options page ----
  const oh = fs.readFileSync(path.join(root, 'options.html'), 'utf8');
  const oj = fs.readFileSync(path.join(root, 'options.js'), 'utf8');
  assert.ok(!/<script(?![^>]*\ssrc=)/i.test(oh), 'no inline scripts');
  assert.ok(!/\son[a-z]+=/i.test(oh), 'no inline handlers');
  for (const id of ['autoRedirectSource', 'resolveViaTab', 'cbSpecialMode']) {
    assert.ok(oh.includes('id="' + id + '"'), id + ' on page');
    assert.ok(oj.includes(id), id + ' in options.js');
  }
  assert.ok(oh.includes('prefers-color-scheme: dark'));
  assert.ok(oj.includes("'Saved'"));
  new vm.Script(oj);

  // options.js behaviour with a minimal DOM
  {
    const st = mkStorage({ sync: { autoRedirectSource: false } });
    const els = {};
    for (const id of ['autoRedirectSource', 'resolveViaTab', 'cbSpecialMode']) {
      els[id] = { checked: false, disabled: false, h: {}, addEventListener(t, f) { this.h[t] = f; } };
    }
    els.status = { textContent: '', classList: { toggle() {} } };
    const oc = { chrome: { storage: st }, document: { getElementById: (id) => els[id] },
      setTimeout, clearTimeout, Promise, Object };
    vm.createContext(oc);
    vm.runInContext(oj, oc);
    await new Promise((r) => setTimeout(r, 5));
    assert.strictEqual(els.autoRedirectSource.checked, false);
    assert.strictEqual(els.resolveViaTab.checked, true);
    assert.strictEqual(els.cbSpecialMode.checked, false);
    els.cbSpecialMode.checked = true;
    await els.cbSpecialMode.h.change();
    assert.strictEqual(st.data.sync.cbSpecialMode, true);
    assert.strictEqual(st.data.local.cbSpecialMode, true);
    assert.strictEqual(els.status.textContent, 'Saved');
    els.resolveViaTab.checked = false;
    await els.resolveViaTab.h.change();
    assert.strictEqual(st.data.local.resolveViaTab, false);
  }
  console.log('Chaturbate plain room + options 1.11.18 tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
