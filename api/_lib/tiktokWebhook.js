import crypto from 'crypto';
import { TIKTOK_APP_KEY, TIKTOK_APP_SECRET } from './tiktok.js';
import { supabaseAdmin } from './supabaseAdmin.js';
import { syncTikTokShopOrders } from './tiktokSync.js';
import { notifyStore } from './pushNotify.js';
import { readRawBody, assertRawBodyUsable } from './websiteOrders.js';

// TikTok Shop webhook receiver — POST /api/tiktok?action=webhook (no new
// function; the project is at the 12/12 cap). Makes TikTok-direct orders push
// within seconds instead of waiting for the next cron tick.
//
// SIGNAL ONLY. The payload is never written to the database. A verified
// delivery just means "this shop has something new": we run the normal
// authenticated order sync for that shop (same code as the cron), then the
// shared notifyStore(). So a malformed or forged payload can at worst trigger
// an extra sync, and dedup/once-only/hidden/30-min rules are all notifyStore's.
//
// Signature (TikTok Shop Partner Center webhooks; per third-party docs, not yet
// confirmed against a live delivery): header `Authorization` = lowercase hex
// HMAC-SHA256(key = app secret, message = app key + raw body). Fails closed.

const WEBHOOK_BUDGET_MS = 40_000;

// Only a NEW, payable-by-us order triggers a sync. TikTok reports "UNPAID ->
// paid" as a status change to AWAITING_SHIPMENT, so this one status covers both
// brand-new orders and newly-paid ones. Every other status is acked and ignored.
const NEW_ORDER_STATUS = 'AWAITING_SHIPMENT';

// An order_id that already triggered a sync this recently is skipped.
const DEDUPE_WINDOW_MS = 2 * 60 * 1000;

// Best-effort, per warm instance: catches TikTok's duplicate deliveries that
// land together, before the first sync has written anything. The database check
// in handleTikTokWebhook() covers the cross-instance case.
const recentOrderSyncs = new Map(); // order_id -> ms

function claimRecent(orderId) {
  const now = Date.now();
  for (const [id, at] of recentOrderSyncs) if (now - at > DEDUPE_WINDOW_MS) recentOrderSyncs.delete(id);
  if (recentOrderSyncs.has(orderId)) return false;
  recentOrderSyncs.set(orderId, now);
  return true;
}

function verify(rawBody, header) {
  if (!TIKTOK_APP_KEY || !TIKTOK_APP_SECRET) return { ok: false, status: 500, reason: 'TikTok app credentials not configured' };
  if (typeof header !== 'string' || !header.trim()) return { ok: false, status: 401, reason: 'missing Authorization' };

  const expected = crypto
    .createHmac('sha256', TIKTOK_APP_SECRET)
    .update(Buffer.concat([Buffer.from(TIKTOK_APP_KEY, 'utf8'), rawBody]))
    .digest('hex');
  const provided = header.trim().replace(/^Bearer\s+/i, '').toLowerCase();
  if (provided.length !== expected.length) return { ok: false, status: 401, reason: 'signature length mismatch' };
  if (!crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected))) {
    return { ok: false, status: 401, reason: 'signature mismatch' };
  }
  return { ok: true };
}

export async function handleTikTokWebhook(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Raw bytes FIRST, before anything touches req.body (see readRawBody).
  let rawBody;
  try {
    rawBody = await readRawBody(req);
  } catch (err) {
    console.error('[tiktok-webhook] failed to read body', err);
    return res.status(400).json({ error: 'Could not read request body' });
  }
  const problem = assertRawBodyUsable(req, rawBody);
  if (problem) {
    console.error(`[tiktok-webhook] ${problem}`);
    return res.status(500).json({ error: 'Server could not verify the request' });
  }

  const verdict = verify(rawBody, req.headers.authorization);
  if (!verdict.ok) {
    console.error(`[tiktok-webhook] rejected: ${verdict.reason}`);
    return res.status(verdict.status).json({ error: verdict.status === 500 ? 'Server misconfigured' : 'Unauthorized' });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'Body is not valid JSON' });
  }

  const shopId = payload?.shop_id != null ? String(payload.shop_id) : null;
  console.log(`[tiktok-webhook] type=${payload?.type} shop=${shopId} order=${payload?.data?.order_id ?? '-'} status=${payload?.data?.order_status ?? '-'}`);

  // Only a new/paid order matters; every other event or status is acked at once.
  const orderId = payload?.data?.order_id != null ? String(payload.data.order_id) : null;
  if (!shopId || !orderId || payload?.data?.order_status !== NEW_ORDER_STATUS) {
    return res.status(200).json({ ok: true, ignored: true });
  }
  if (!claimRecent(orderId)) return res.status(200).json({ ok: true, ignored: 'recently synced' });

  try {
    const { data: store, error } = await supabaseAdmin
      .from('stores')
      .select('*')
      .eq('platform', 'tiktok')
      .eq('shop_id', shopId)
      .or('ingest_source.is.null,ingest_source.neq.bigseller')
      .maybeSingle();
    if (error) throw new Error(`load store: ${error.message}`);
    if (!store) return res.status(200).json({ ok: true, ignored: 'unknown shop' });

    // Cross-instance dedupe: this order was written (by a webhook sync or the
    // cron) in the last 2 minutes and already carries this status, so a sync
    // would add nothing.
    const { data: existing, error: existingErr } = await supabaseAdmin
      .from('orders')
      .select('order_status, synced_at')
      .eq('store_id', store.id)
      .eq('platform_order_id', orderId)
      .maybeSingle();
    if (existingErr) console.error('[tiktok-webhook] dedupe lookup failed — syncing anyway', existingErr);
    if (
      existing?.order_status === NEW_ORDER_STATUS &&
      existing.synced_at &&
      Date.now() - new Date(existing.synced_at).getTime() < DEDUPE_WINDOW_MS
    ) {
      return res.status(200).json({ ok: true, ignored: 'recently synced' });
    }

    const deadline = Date.now() + WEBHOOK_BUDGET_MS;
    // If another sync holds the lock it is already pulling this order; the
    // notifier still runs below and is safe to call concurrently.
    await syncTikTokShopOrders(store, { days: 1, deadline });
    const result = await notifyStore(store, { deadline });
    return res.status(200).json({ ok: true, notified: result.sent ?? 0 });
  } catch (err) {
    // 5xx so TikTok retries; the cron sweep is the backstop either way.
    console.error('[tiktok-webhook] failed', err);
    recentOrderSyncs.delete(orderId); // let TikTok's retry through
    return res.status(500).json({ error: 'Failed to process webhook' });
  }
}
