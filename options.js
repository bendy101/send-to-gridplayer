// Options page for Send to GridPlayer. One setting: autoRedirectSource
// (default true), stored in chrome.storage.sync with a storage.local fallback.
'use strict';

const DEFAULTS = { autoRedirectSource: true };

function area(name) {
  try { return chrome.storage && chrome.storage[name]; } catch (e) { return null; }
}

async function loadSetting() {
  const s = area('sync');
  if (s) {
    try {
      const o = await s.get('autoRedirectSource');
      if ('autoRedirectSource' in o) return o.autoRedirectSource !== false;
    } catch (e) { /* fall back to local */ }
  }
  const l = area('local');
  if (l) {
    try {
      const o = await l.get('autoRedirectSource');
      if ('autoRedirectSource' in o) return o.autoRedirectSource !== false;
    } catch (e) { /* default */ }
  }
  return DEFAULTS.autoRedirectSource;
}

async function saveSetting(value) {
  let saved = false;
  const s = area('sync');
  if (s) {
    try { await s.set({ autoRedirectSource: value }); saved = true; } catch (e) { /* fall back */ }
  }
  const l = area('local');
  if (l) {
    // Mirror to local so the fallback stays in step (and works if sync fails).
    try { await l.set({ autoRedirectSource: value }); saved = true; } catch (e) { /* ignore */ }
  }
  return saved;
}

const box = document.getElementById('autoRedirectSource');
const status = document.getElementById('status');
let statusTimer = null;

function showStatus(text) {
  status.textContent = text;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => { status.textContent = ''; }, 1500);
}

box.disabled = true;
loadSetting().then((v) => { box.checked = v; box.disabled = false; });

box.addEventListener('change', async () => {
  const ok = await saveSetting(box.checked);
  showStatus(ok ? 'Saved' : 'Could not save');
});
