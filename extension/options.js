/* global chrome */
const $ = (id) => document.getElementById(id);
const DEFAULT_HUB = 'https://mystorehub.vercel.app';

async function load() {
  const s = await chrome.storage.local.get(['hubUrl', 'token', 'shopId', 'enabled', 'lastStatus']);
  $('hubUrl').value = s.hubUrl ?? DEFAULT_HUB;
  $('token').value = s.token ?? '';
  $('shopId').value = s.shopId ?? '3174667';
  $('enabled').checked = s.enabled ?? true;
  showStatus(s.lastStatus);
}

function showStatus(st) {
  const el = $('status');
  if (!st) { el.textContent = 'No sync has run yet.'; el.className = ''; return; }
  el.textContent = `${new Date(st.at).toLocaleString()}\n${st.text}`;
  el.className = st.ok ? '' : 'bad';
}

$('save').onclick = async () => {
  const hubUrl = $('hubUrl').value.trim().replace(/\/+$/, '') || DEFAULT_HUB;
  if (hubUrl !== DEFAULT_HUB) {
    const granted = await chrome.permissions.request({ origins: [`${new URL(hubUrl).origin}/*`] });
    if (!granted) { $('status').textContent = 'Permission for that URL was not granted.'; return; }
  }
  await chrome.storage.local.set({
    hubUrl,
    token: $('token').value.trim(),
    shopId: $('shopId').value.trim(),
    enabled: $('enabled').checked,
  });
  $('status').textContent = 'Saved.';
};
const run = (full) => async () => {
  $('status').textContent = 'Syncing…';
  await chrome.runtime.sendMessage({ type: 'sync-now', full });
  load();
};
$('syncNow').onclick = run(false);
$('fullSync').onclick = run(true);
chrome.storage.onChanged.addListener((c) => c.lastStatus && showStatus(c.lastStatus.newValue));
load();
