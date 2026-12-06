/* global chrome */
// MV3 service worker: every few minutes, while a BigSeller tab is open, read
// the TK shop's orders through that tab, push what changed to MyStore Hub,
// then carry the label PDFs MyStore Hub asks for. State lives in
// chrome.storage.local (a service worker can be stopped at any time).

const DEFAULTS = {
  hubUrl: 'https://mystorehub.vercel.app',
  token: '',
  shopId: '3174667', // BigSeller shopId of "TK 2"
  enabled: true,
};
// BigSeller tabs to read — status / packState / orderBy are exactly what
// BigSeller's own pageList.json request sends for that tab. A tab only
// DISCOVERS orders: each order's MyStore Hub status comes from the row's
// platformState, never from the tab. The one exception is `cancel`: rows in
// "In Cancel" are buyer cancel requests, which TikTok doesn't put in a status.
const TABS = [
  { key: 'new', status: 'new', packState: '0', orderBy: 'orderTime' },
  { key: 'processing', status: 'processing', packState: '3', orderBy: 'paidTime' },
  { key: 'pickup', status: 'pickup', packState: '', orderBy: 'paidTime' },
  // Recent only, so the whole shipped history isn't pulled every 5 minutes.
  { key: 'shipped', status: 'shipped', packState: '', orderBy: 'shipTime', maxAgeDays: 14, maxPages: 10 },
  { key: 'cancel', status: 'In Cancel', packState: '', orderBy: 'expireTime' },
];
// Labels are only fetched for orders seen in these tabs (and not in Cancel).
const LABEL_TABS = ['processing', 'pickup'];

const PERIOD_MIN = 5;
const FULL_RESYNC_EVERY = 12; // cycles (~1h): resend everything, not just changes
const PUSH_CHUNK = 100;
const MAX_LABEL_BYTES = 2.5 * 1024 * 1024;
const LABEL_BACKOFF_MS = 30 * 60 * 1000;
const MAX_CONFIRM_TRIES = 3;

let running = false;

const get = (keys) => chrome.storage.local.get(keys);
const set = (obj) => chrome.storage.local.set(obj);

async function settings() {
  return { ...DEFAULTS, ...(await get(Object.keys(DEFAULTS))) };
}

function badge(text, color) {
  chrome.action.setBadgeText({ text });
  if (color) chrome.action.setBadgeBackgroundColor({ color });
}

/* ----------------------------- BigSeller tab ----------------------------- */

async function bigSellerTab() {
  const tabs = await chrome.tabs.query({ url: 'https://www.bigseller.com/*' });
  return tabs.find((t) => t.status === 'complete') ?? tabs[0] ?? null;
}

async function ask(tabId, msg) {
  const send = () => chrome.tabs.sendMessage(tabId, msg);
  let reply;
  try {
    reply = await send();
  } catch {
    // Tab was open before the extension was installed/reloaded: inject.
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    reply = await send();
  }
  if (!reply?.ok) throw new Error(reply?.error || 'No answer from the BigSeller tab');
  return reply.data;
}

/* -------------------------------- MyStore Hub ----------------------------- */

async function hub(cfg, action, body) {
  const res = await fetch(`${cfg.hubUrl.replace(/\/+$/, '')}/api/tiktok?action=${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.token}` },
    body: JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* non-JSON error page */
  }
  if (!res.ok || !json?.success) {
    throw new Error(`MyStore Hub ${action}: HTTP ${res.status} ${json?.error ?? ''}`.trim());
  }
  return json;
}

function toCompact(r) {
  return {
    platform_order_id: String(r.platformOrderId),
    bigseller_id: String(r.id),
    status: r.platformState,
    amount: r.amount,
    currency: r.amountUnit,
    payment_method: r.paymentMethod,
    courier: r.shipmentProvider || r.shippingCarrierName,
    tracking_no: r.trackingNo,
    package_no: r.packageNo,
    buyer_name: r.buyerUsername || r.contactPerson,
    recipient: r.recipient,
    cancel: !!r.__cancel,
    cancel_reason: r.buyerCancelReason,
    created_ms: r.orderCreateTime,
    paid_ms: r.payTime,
    print_label_mark: r.printLabelMark,
    items: (r.orderItemList ?? []).map((i) => ({
      name: i.itemName,
      variant: i.varAttr,
      sku: i.itemSku || i.varSku || i.inventorySku,
      qty: i.quantity,
      price: i.varDiscountedPrice ?? i.amount,
      image: i.image,
    })),
  };
}

function b64(buffer) {
  const bytes = new Uint8Array(buffer);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/* --------------------------------- Sync ---------------------------------- */

async function sync(reason) {
  if (running) return;
  running = true;
  const startedAt = Date.now();
  try {
    const cfg = await settings();
    if (!cfg.enabled) return badge('off', '#6b7280');
    if (!cfg.token) throw new Error('Set the ingest token in the extension options');

    const tab = await bigSellerTab();
    if (!tab) {
      await set({ lastStatus: { at: startedAt, ok: false, text: 'No BigSeller tab open — nothing synced' } });
      return badge('–', '#6b7280');
    }

    const state = await get(['hashes', 'cycle', 'labelBackoff', 'confirmTries']);
    const hashes = state.hashes ?? {};
    const cycle = (state.cycle ?? 0) + 1;
    const labelBackoff = state.labelBackoff ?? {};
    const confirmTries = state.confirmTries ?? {};
    const full = cycle % FULL_RESYNC_EVERY === 0 || reason === 'manual-full';

    // 1. Orders of this shop only (filtered by BigSeller AND re-checked here).
    //    An order can show in two tabs; keep one row and remember where it was.
    const byId = new Map();
    let truncated = false;
    for (const t of TABS) {
      const { rows, truncated: cut } = await ask(tab.id, { type: 'bs-list', ...t, shopId: cfg.shopId });
      truncated ||= cut;
      for (const r of rows) {
        if (r.platform !== 'tiktok' || String(r.shopId) !== String(cfg.shopId) || !r.platformOrderId) continue;
        const id = String(r.platformOrderId);
        const seen = byId.get(id) ?? { row: r, tabs: new Set() };
        seen.tabs.add(t.key);
        byId.set(id, seen);
      }
    }
    for (const { row, tabs } of byId.values()) row.__cancel = tabs.has('cancel');
    const compact = [...byId.values()].map((v) => toCompact(v.row));
    const labelable = new Set(
      [...byId].filter(([, v]) => !v.tabs.has('cancel') && LABEL_TABS.some((k) => v.tabs.has(k))).map(([id]) => id)
    );

    // 2. Only what changed since the last successful push.
    const nextHashes = { ...hashes };
    const changed = [];
    for (const o of compact) {
      const h = JSON.stringify(o);
      if (full || hashes[o.platform_order_id] !== h) changed.push(o);
      nextHashes[o.platform_order_id] = h;
    }

    // 3. Push (always at least one request: it doubles as the heartbeat and
    //    is how MyStore Hub tells us which labels / print-confirms it wants).
    let reply = null;
    let invalid = 0;
    for (let i = 0; i < Math.max(changed.length, 1); i += PUSH_CHUNK) {
      reply = await hub(cfg, 'bigseller-ingest', { shop_id: cfg.shopId, orders: changed.slice(i, i + PUSH_CHUNK) });
      invalid += reply.invalid ?? 0;
    }
    await set({ hashes: nextHashes }); // only after every chunk succeeded

    // 4. Labels MyStore Hub is missing (a handful per cycle, politely spaced).
    let labels = 0;
    const labelErrors = [];
    for (const want of reply.need_label ?? []) {
      if (!labelable.has(want.platform_order_id)) continue; // only In Process / To Pickup
      if ((labelBackoff[want.platform_order_id] ?? 0) > Date.now()) continue;
      try {
        const { fileUrl, printBatchNo } = await ask(tab.id, { type: 'bs-label', bigsellerId: want.bigseller_id });
        const pdfRes = await fetch(fileUrl, { credentials: 'include' });
        if (!pdfRes.ok) throw new Error(`label download HTTP ${pdfRes.status}`);
        const buf = await pdfRes.arrayBuffer();
        if (buf.byteLength > MAX_LABEL_BYTES) throw new Error('label PDF too large');
        if (new TextDecoder('latin1').decode(buf.slice(0, 5)) !== '%PDF-') throw new Error('label download was not a PDF');
        await hub(cfg, 'bigseller-awb', {
          shop_id: cfg.shopId,
          platform_order_id: want.platform_order_id,
          tracking_no: want.tracking_no,
          print_batch_no: printBatchNo,
          pdf_base64: b64(buf),
        });
        labels += 1;
        delete labelBackoff[want.platform_order_id];
      } catch (err) {
        labelBackoff[want.platform_order_id] = Date.now() + LABEL_BACKOFF_MS;
        labelErrors.push(`${want.platform_order_id}: ${err.message}`);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }

    // 5. Orders MyStore Hub printed: tell BigSeller (only now, never earlier).
    const confirmedIds = [];
    for (const c of reply.confirm_print ?? []) {
      if ((confirmTries[c.platform_order_id] ?? 0) >= MAX_CONFIRM_TRIES) continue;
      try {
        await ask(tab.id, { type: 'bs-confirm', bigsellerId: c.bigseller_id, printBatchNo: c.print_batch_no });
        confirmedIds.push(c.platform_order_id);
        delete confirmTries[c.platform_order_id];
      } catch (err) {
        confirmTries[c.platform_order_id] = (confirmTries[c.platform_order_id] ?? 0) + 1;
        labelErrors.push(`confirm ${c.platform_order_id}: ${err.message}`);
      }
    }
    if (confirmedIds.length) await hub(cfg, 'bigseller-ingest', { shop_id: cfg.shopId, orders: [], confirmed: confirmedIds });

    // 6. Orders MyStore Hub still treats as open that no tab returned. Not
    //    guessed at or changed: only reported. Skipped when a tab was cut short.
    let missing = [];
    if (!truncated && Array.isArray(reply.open_order_ids)) {
      missing = reply.open_order_ids.filter((id) => !byId.has(String(id)));
    }

    await set({ cycle, labelBackoff, confirmTries });
    const errText = labelErrors.length ? ` · ${labelErrors.length} problem(s): ${labelErrors[0]}` : '';
    const missingText = missing.length
      ? ` · ${missing.length} order(s) not found in any tab (${missing.slice(0, 3).join(', ')}${missing.length > 3 ? ', …' : ''})`
      : '';
    const extraText =
      (invalid ? ` · ${invalid} row(s) rejected by MyStore Hub` : '') +
      (truncated ? ' · a tab hit its page limit (missing-order check skipped)' : '');
    const warn = labelErrors.length > 0 || missing.length > 0 || invalid > 0;
    await set({
      lastStatus: {
        at: Date.now(),
        ok: !warn,
        text: `${compact.length} order(s) seen, ${changed.length} pushed, ${labels} label(s) sent, ${confirmedIds.length} marked printed${errText}${missingText}${extraText}`,
      },
    });
    badge(warn ? '!' : 'ok', warn ? '#d97706' : '#16a34a');
  } catch (err) {
    console.error('[bigseller-sync]', err);
    await set({ lastStatus: { at: Date.now(), ok: false, text: String(err?.message || err) } });
    badge('!', '#dc2626');
  } finally {
    running = false;
  }
}

/* -------------------------------- Triggers -------------------------------- */

function ensureAlarm() {
  chrome.alarms.get('sync', (a) => {
    if (!a) chrome.alarms.create('sync', { delayInMinutes: 1, periodInMinutes: PERIOD_MIN });
  });
}
chrome.runtime.onInstalled.addListener(() => {
  ensureAlarm();
  sync('install');
});
chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  sync('startup');
});
ensureAlarm();
chrome.alarms.onAlarm.addListener((a) => a.name === 'sync' && sync('alarm'));
chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());
chrome.runtime.onMessage.addListener((msg, _s, sendResponse) => {
  if (msg?.type === 'sync-now') {
    sync(msg.full ? 'manual-full' : 'manual').then(() => sendResponse({ done: true }));
    return true;
  }
  return false;
});
