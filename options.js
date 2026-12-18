// Options page for Send to GridPlayer. Settings (all auto-saved):
//   autoRedirectSource  default true   (chrome.storage.sync, mirrored to local)
//   resolveViaTab       default true   (chrome.storage.local)
//   cbSpecialMode       default false  (chrome.storage.sync, mirrored to local;
//                                      unset = background.js CB_SPECIAL_MODE)
'use strict';

const SETTINGS = {
  autoRedirectSource: { def: true, areas: ['sync', 'local'] },
  resolveViaTab: { def: true, areas: ['local'] },
  cbSpecialMode: { def: false, areas: ['sync', 'local'] }
};

function area(name) {
  try { return chrome.storage && chrome.storage[name]; } catch (e) { return null; }
}

function norm(name, v) {
  return SETTINGS[name].def ? v !== false : v === true;
}

async function loadSetting(name) {
  for (const a of SETTINGS[name].areas) {
    const s = area(a);
    if (!s) continue;
    try {
      const o = await s.get(name);
      if (name in o) return norm(name, o[name]);
    } catch (e) { /* try next */ }
  }
  return SETTINGS[name].def;
}

async function saveSetting(name, value) {
  let saved = false;
  for (const a of SETTINGS[name].areas) {
    const s = area(a);
    if (!s) continue;
    try { await s.set({ [name]: value }); saved = true; } catch (e) { /* try next */ }
  }
  return saved;
}

const status = document.getElementById('status');
let statusTimer = null;
function showStatus(text, error) {
  status.textContent = text;
  status.classList.toggle('error', !!error);
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => { status.textContent = ''; }, 1500);
}

const boxes = {};
for (const name of Object.keys(SETTINGS)) {
  const box = document.getElementById(name);
  if (!box) continue;
  boxes[name] = box;
  box.disabled = true;
  loadSetting(name).then((v) => { box.checked = v; box.disabled = false; });
  box.addEventListener('change', async () => {
    const ok = await saveSetting(name, box.checked);
    showStatus(ok ? 'Saved' : 'Could not save', !ok);
  });
}

// Keep the page in step if a setting changes elsewhere.
try {
  chrome.storage.onChanged.addListener((changes) => {
    if (!changes) return;
    for (const name of Object.keys(boxes)) {
      if (changes[name] && 'newValue' in changes[name]) boxes[name].checked = norm(name, changes[name].newValue);
    }
  });
} catch (e) { /* ignore */ }
