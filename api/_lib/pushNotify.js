import webpush from 'web-push';
import { supabaseAdmin } from './supabaseAdmin.js';
import { logSyncStart, logSyncComplete } from './shopeeSync.js';
import { isNewOrderStatus, NEW_ORDER_CANDIDATE_RAW_STATUSES } from '../../src/lib/orderStatus.js';
import { getAlertSettings } from './alertSettings.js';

// Server-side Web Push sender. notifyStore() below is the ONE new-order
// notifier for every platform (Shopee, Lazada, TikTok, TK 2/BigSeller, website):
// each path writes its orders, then calls it. Dedup lives in the database
// (orders.notified_new_at / notified_cancel_at, claimed atomically), never in
// memory. One push per store per run; buyer cancellation requests are batched per
// store ("Kardon — 3 cancellation requests").

// "New, actionable order" now means exactly what the Orders page's New
// Orders tab means — see isNewOrderStatus() / isNewOrderStatusKey() in
// src/lib/orderStatus.js, the ONE definition both the client tab routing
// (getOrderTab() in src/pages/Orders.jsx) and this notifier read, so they
// can't drift apart. That includes READY_TO_SHIP / INVOICE_PENDING (and the
// TikTok/Lazada equivalents) as before, PLUS UNPAID orders paid Cash on
// Delivery: Shopee's brief pre-confirmation window, not a buyer who hasn't
// paid. A non-COD UNPAID order (e.g. cash at a physical store) still stays
// silent until it actually leaves UNPAID.
//
// NEW_ORDER_CANDIDATE_RAW_STATUSES is a SUPERSET fetch filter (every raw
// status that COULD qualify, across all three platforms) — the precise
// per-row check happens below via isNewOrderStatus(), because whether an
// UNPAID row qualifies depends on its payment_method, which no static status
// list can encode.

// Per-event cap. The COUNT shown in a batched notification MUST equal the
// number of orders actually stamped this run — otherwise an order could be
// counted here and again next run. For cancellations, and for the
// READY_TO_SHIP/INVOICE_PENDING half of "new", capping the candidate SQL
// fetch caps the stamped/notified count directly: any overflow simply
// becomes the next run's own (also once-only) notification with its own
// smaller count. The UNPAID+COD half is filtered again in JS afterwards (see
// isNewOrderStatus below), so for that slice this caps candidates INSPECTED,
// not guaranteed-stamped — see the note on newOrderCandidates.
const MAX_NOTIFY_PER_RUN = 50;

// Notification copy, per locale. Lives here rather than the React i18n layer in
// src/lib/i18n because notifications are generated server-side by the cron —
// the client translations are never in scope in a serverless function. Each
// push_subscriptions row carries the locale it was created under, so a zh
// device gets Chinese copy even though one cron run notifies all of a user's
// devices at once. Chinese has no plural form, so a single phrasing reads
// naturally for any count ("1 个新订单" / "3 个新订单").
const MESSAGES = {
  en: {
    newOrders: (n) => (n === 1 ? '1 new order' : `${n} new orders`),
    cancels: (n) => (n === 1 ? '1 cancellation request' : `${n} cancellation requests`),
  },
  'zh-CN': {
    newOrders: (n) => `${n} 个新订单`,
    cancels: (n) => `${n} 个取消申请`,
  },
};

function messagesFor(locale) {
  return MESSAGES[locale] ?? MESSAGES.en;
}

// True once configured — cached across warm invocations. Missing keys is a
// configuration error, not a per-order one: log once and skip, never throw.
let vapidConfigured = null;

function ensureVapidConfigured() {
  if (vapidConfigured !== null) return vapidConfigured;

  const publicKey = process.env.VITE_VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT;

  if (!publicKey || !privateKey || !subject) {
    console.error(
      '[push] VAPID env not fully configured — need VITE_VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT'
    );
    vapidConfigured = false;
    return false;
  }

  webpush.setVapidDetails(subject, publicKey, privateKey);
  vapidConfigured = true;
  return true;
}

// Same format for every platform, ONE push per store per run:
//   title: "<N> new order(s)"            (instant-delivery website order: "⚡ 1 new order")
//   body:  "<Platform> · <store name>"
// No item names, quantities or amounts. Tapping opens the Orders New tab; a
// single-order push also pre-fills the search box (?q=) with that order.
const PLATFORM_LABELS = { shopee: 'Shopee', lazada: 'Lazada', tiktok: 'TikTok', website: 'Website' };

function newOrderPayload(platform, storeName, orders, instant, locale, tag) {
  const label = PLATFORM_LABELS[platform] ?? platform;
  const single = orders.length === 1;
  return {
    title: `${instant ? '⚡ ' : ''}${messagesFor(locale).newOrders(orders.length)}`,
    body: `${label} · ${storeName}`,
    url: single ? `/orders?tab=new&q=${encodeURIComponent(orders[0].platform_order_id)}` : '/orders?tab=new',
    tag,
    requireInteraction: true,
  };
}

function cancelPayload(storeName, count, locale, tag) {
  return {
    title: storeName,
    body: messagesFor(locale).cancels(count),
    url: '/orders?tab=cancelRequests',
    tag,
    requireInteraction: true,
  };
}

// Status codes that mean "this subscription can never work again".
//   404/410: the push service says the endpoint is gone (always pruned).
//   400/403: the subscription was made with a different VAPID key than the one
//            we sign with (FCM answers 403 "the key in the authorization header
//            does not correspond to the sender ID used to subscribe this user").
//            Only pruned when another device in the SAME send was delivered —
//            that proves our own keys are fine, so the fault is the
//            subscription's. Before this, such a row stayed forever and logged
//            "1 failed" on every single order.
const GONE_STATUS = new Set([404, 410]);
const KEY_MISMATCH_STATUS = new Set([400, 403]);

function shortReason(reason) {
  const raw = reason?.body || reason?.message || String(reason ?? '');
  return String(raw).replace(/\s+/g, ' ').trim().slice(0, 90);
}

// Sends one logical notification to every subscription for the user, formatting
// the payload per-subscription so each device gets its own locale. Returns the
// set of subscription ids that can never work again (see GONE_STATUS /
// KEY_MISMATCH_STATUS) so the caller can delete them, plus a per-device result
// list so failures are visible in sync_logs and the Settings test button.
async function sendToSubscriptions(subscriptions, makePayload) {
  const goneSubscriptionIds = new Set();
  const results = [];
  let delivered = 0;
  let failed = 0;

  const settled = await Promise.allSettled(
    subscriptions.map((sub) =>
      webpush.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: { p256dh: sub.p256dh, auth: sub.auth },
        },
        JSON.stringify(makePayload(sub.locale || 'en')),
        { TTL: 24 * 60 * 60, urgency: 'high' }
      )
    )
  );

  settled.forEach((result, i) => {
    const sub = subscriptions[i];
    if (result.status === 'fulfilled') {
      delivered += 1;
      results.push({ id: sub.id, endpoint: sub.endpoint, ok: true, statusCode: result.value?.statusCode ?? 201 });
      return;
    }
    failed += 1;
    const statusCode = result.reason?.statusCode ?? null;
    const reason = shortReason(result.reason);
    results.push({ id: sub.id, endpoint: sub.endpoint, ok: false, statusCode, reason });
    if (GONE_STATUS.has(statusCode)) {
      goneSubscriptionIds.add(sub.id);
    } else {
      console.error(
        `[push] send failed (status ${statusCode ?? 'unknown'}) for subscription ${sub.id} ${sub.endpoint}`,
        reason
      );
    }
  });

  if (delivered > 0) {
    for (const r of results) {
      if (!r.ok && KEY_MISMATCH_STATUS.has(r.statusCode)) goneSubscriptionIds.add(r.id);
    }
  }

  return { goneSubscriptionIds, delivered, failed, results };
}

// "9742a04e 403 the key in the authorization header…" — one per failed device,
// written into the sync_logs summary so a failing device can be found from the
// database without Vercel's short-lived function logs.
function describeFailures(results) {
  const failures = results.filter((r) => !r.ok);
  if (failures.length === 0) return '';
  const seen = new Set();
  const parts = [];
  for (const f of failures) {
    const key = `${f.id}|${f.statusCode}`;
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(`${String(f.id).slice(0, 8)} ${f.statusCode ?? '?'} ${f.reason ?? ''}`.trim());
  }
  return ` [failed: ${parts.join('; ')}]`.slice(0, 400);
}

async function deleteSubscriptions(ids) {
  if (ids.size === 0) return;
  const { error } = await supabaseAdmin
    .from('push_subscriptions')
    .delete()
    .in('id', [...ids]);
  if (error) {
    console.error('[push] failed to delete expired subscriptions', [...ids], error);
  } else {
    console.log(`[push] deleted ${ids.size} expired subscription(s)`);
  }
}

// Only orders whose newest timestamp (paid_at / order_created_at) is this recent
// get a push. Anything older that is still unnotified — first sync of a store,
// a backfill, a Full resync, a store that was offline — is stamped SILENTLY so
// it can never be announced later.
export const NEW_ORDER_WINDOW_MS = 30 * 60 * 1000;

const SWEEP_CANDIDATE_LIMIT = 100;

// When the order "became new": the later of paid and created (an order created
// 45 min ago but paid 2 min ago is fresh). first_seen_at is the fallback for
// rows whose platform gave no usable date (e.g. BigSeller rows without one).
function orderReferenceMs(o) {
  const times = [o.paid_at, o.order_created_at]
    .map((v) => (v ? new Date(v).getTime() : NaN))
    .filter(Number.isFinite);
  if (times.length > 0) return Math.max(...times);
  const seen = o.first_seen_at ? new Date(o.first_seen_at).getTime() : NaN;
  return Number.isFinite(seen) ? seen : 0;
}

// Atomically claims orders for notification: `UPDATE ... WHERE col IS NULL
// RETURNING id`. Postgres lets exactly one concurrent caller win each row, so
// the website webhook, the cron sweep, a foreground sync and a BigSeller push
// racing on the same order can never double-send. Claim happens BEFORE the
// send (at-most-once): a crash mid-send loses that one push rather than ever
// repeating it. Returns the set of ids this caller won.
async function claimOrders(orderIds, column) {
  if (orderIds.length === 0) return new Set();
  const { data, error } = await supabaseAdmin
    .from('orders')
    .update({ [column]: new Date().toISOString() })
    .in('id', orderIds)
    .is(column, null)
    .select('id');
  if (error) {
    console.error(`[push] failed to claim ${column} for ${orderIds.length} order(s)`, error);
    return new Set();
  }
  return new Set((data ?? []).map((r) => r.id));
}

/**
 * THE shared new-order notifier — every platform's path (cron sweep for
 * Shopee/Lazada/TikTok, TikTok webhook, website webhook, BigSeller ingest)
 * calls this after its orders are written. One batched push per store per run for
 * new orders (instant-delivery website orders get their own ⚡ push), plus one
 * batched push per store for buyer cancellation requests.
 *
 * Rules, all enforced here and nowhere else:
 *  - once per order, ever (orders.notified_new_at, claimed atomically)
 *  - only orders that count as "New Orders" (isNewOrderStatus)
 *  - only if fresh (NEW_ORDER_WINDOW_MS); older unnotified orders are stamped silently
 *  - stores with orders_hidden = true never push (candidates stamped silently)
 *
 * options.deadline: absolute Date.now()-comparable timestamp to stop by.
 */
export async function notifyStore(store, options = {}) {
  const deadline = options.deadline ?? Date.now() + 45_000;

  if (!ensureVapidConfigured()) {
    return { storeId: store.id, sent: 0, skipped: 'vapid-not-configured' };
  }
  if (Date.now() >= deadline) {
    return { storeId: store.id, sent: 0, skipped: 'no-time-budget' };
  }

  let logId = null;
  try {
    const { data: candidates, error: newErr } = await supabaseAdmin
      .from('orders')
      .select(
        'id, platform, order_status, payment_method, platform_order_id, delivery_method, paid_at, order_created_at, first_seen_at'
      )
      .eq('store_id', store.id)
      .is('notified_new_at', null)
      .in('order_status', NEW_ORDER_CANDIDATE_RAW_STATUSES)
      .order('order_created_at', { ascending: false, nullsFirst: true })
      .limit(SWEEP_CANDIDATE_LIMIT);
    if (newErr) throw new Error(`load new-order candidates: ${newErr.message}`);

    const { data: cancelOrders, error: cancelErr } = await supabaseAdmin
      .from('orders')
      .select('id')
      .eq('store_id', store.id)
      .is('notified_cancel_at', null)
      .eq('order_status', 'IN_CANCEL')
      .eq('cancel_by', 'buyer')
      .limit(MAX_NOTIFY_PER_RUN);
    if (cancelErr) throw new Error(`load cancel candidates: ${cancelErr.message}`);

    // Rows not (yet) in New Orders (e.g. non-COD UNPAID) are left untouched so
    // they're reconsidered once paid.
    const qualifying = (candidates ?? []).filter((o) =>
      isNewOrderStatus(o.platform, o.order_status, o.payment_method)
    );
    const cancelIds = (cancelOrders ?? []).map((o) => o.id);

    if (qualifying.length === 0 && cancelIds.length === 0) {
      return { storeId: store.id, sent: 0 };
    }

    // Read fresh (not from `store`): callers pass differently-shaped rows and a
    // toggle must take effect on the very next run.
    const { data: visibility, error: visErr } = await supabaseAdmin
      .from('stores')
      .select('orders_hidden')
      .eq('id', store.id)
      .maybeSingle();
    if (visErr) throw new Error(`load store visibility: ${visErr.message}`);
    const ordersHidden = visibility?.orders_hidden === true;
    // Settings > Notifications > "New orders and cancel requests". Off = the
    // orders are still claimed (stamped silently), so turning it back on never
    // announces a backlog.
    const muted = !(await getAlertSettings(store.user_id)).new_orders;

    const now = Date.now();
    const fresh = [];
    const silentIds = [];
    for (const o of qualifying) {
      if (ordersHidden || muted || now - orderReferenceMs(o) > NEW_ORDER_WINDOW_MS) silentIds.push(o.id);
      else fresh.push(o);
    }

    logId = await logSyncStart(store.id, 'push');

    // Silent stamps: hidden store, or order too old to be "new".
    await claimOrders(silentIds, 'notified_new_at');

    let subs = [];
    if (!ordersHidden && (fresh.length > 0 || cancelIds.length > 0)) {
      const { data: subscriptions, error: subErr } = await supabaseAdmin
        .from('push_subscriptions')
        .select('id, endpoint, p256dh, auth, locale')
        .eq('user_id', store.user_id);
      if (subErr) throw new Error(`load subscriptions: ${subErr.message}`);
      subs = subscriptions ?? [];
    }

    const storeName = store.shop_name || store.shop_id;
    let delivered = 0;
    let failed = 0;
    let sent = 0;
    const goneSubscriptionIds = new Set();
    const sendResults = [];
    const accumulate = (r) => {
      delivered += r.delivered;
      failed += r.failed;
      r.goneSubscriptionIds.forEach((id) => goneSubscriptionIds.add(id));
      sendResults.push(...r.results);
    };

    // NEW ORDERS — claim first (exactly-once across concurrent paths), then send.
    if (fresh.length > 0 && Date.now() < deadline) {
      const won = await claimOrders(fresh.map((o) => o.id), 'notified_new_at');
      const mine = fresh.filter((o) => won.has(o.id));

      // Instant-delivery website orders are time-critical (a rider must be
      // booked): each gets its own ⚡ push. Everything else is one push per run.
      const isInstant = (o) => o.platform === 'website' && o.delivery_method === 'instant';
      const instantOrders = mine.filter(isInstant);
      const batch = mine.filter((o) => !isInstant(o));
      const runStamp = Date.now();

      if (subs.length > 0) {
        for (const o of instantOrders) {
          accumulate(
            await sendToSubscriptions(subs, (locale) =>
              newOrderPayload(o.platform, storeName, [o], true, locale, `order-${store.id}-${o.platform_order_id}`)
            )
          );
        }
        if (batch.length > 0) {
          accumulate(
            await sendToSubscriptions(subs, (locale) =>
              newOrderPayload(store.platform ?? batch[0].platform, storeName, batch, false, locale, `new-orders-${store.id}-${runStamp}`)
            )
          );
        }
      }
      sent += mine.length;
    }

    // CANCELLATION REQUESTS — one batched notification.
    if (cancelIds.length > 0 && Date.now() < deadline) {
      const won = await claimOrders(cancelIds, 'notified_cancel_at');
      if (won.size > 0) {
        if (!ordersHidden && !muted && subs.length > 0) {
          accumulate(
            await sendToSubscriptions(subs, (locale) =>
              cancelPayload(storeName, won.size, locale, `cancel-${store.id}-${Date.now()}`)
            )
          );
        }
        sent += won.size;
      }
    }

    await deleteSubscriptions(goneSubscriptionIds);

    const summary =
      `${sent} notified to ${subs.length} device(s), ${silentIds.length} stamped silently` +
      (ordersHidden ? ' (store orders hidden)' : '') +
      (muted ? ' (new-order alerts off in Settings)' : '') +
      `: ${delivered} delivered, ${failed} failed` +
      (goneSubscriptionIds.size ? `, ${goneSubscriptionIds.size} dead removed` : '') +
      describeFailures(sendResults);
    await logSyncComplete(logId, failed > 0 ? 'warning' : 'success', summary);
    console.log(`[push] [${store.id}] ${summary}`);

    return { storeId: store.id, sent, delivered, failed };
  } catch (err) {
    if (logId) await logSyncComplete(logId, 'error', err.message);
    console.error(`[push] [${store.id}] notify failed`, err);
    // Swallow — a push failure must never break the caller's sync/ingest.
    return { storeId: store.id, sent: 0, error: err.message };
  }
}

/**
 * One notification to every device of a user, outside the new-order flow
 * (auto-renew, low stock, returns, reviews, morning summary use it).
 * makePayload(locale) returns { title, body, url, tag }. Never throws; dead
 * subscriptions are cleaned up like notifyStore does. `devices` is how many
 * subscriptions were tried, `failures` a short text for sync_logs.
 */
export async function sendUserPush(userId, makePayload) {
  if (!ensureVapidConfigured()) return { sent: 0, failed: 0, devices: 0, skipped: 'vapid-not-configured' };
  try {
    const { data: subscriptions, error } = await supabaseAdmin
      .from('push_subscriptions')
      .select('id, endpoint, p256dh, auth, locale')
      .eq('user_id', userId);
    if (error) throw new Error(`load subscriptions: ${error.message}`);
    if (!subscriptions?.length) return { sent: 0, failed: 0, devices: 0 };
    const { goneSubscriptionIds, delivered, failed, results } = await sendToSubscriptions(subscriptions, makePayload);
    await deleteSubscriptions(goneSubscriptionIds);
    return { sent: delivered, failed, devices: subscriptions.length, failures: describeFailures(results) };
  } catch (err) {
    console.error('[push] sendUserPush failed for user', userId, err);
    return { sent: 0, failed: 0, devices: 0, error: err.message };
  }
}

/** sendUserPush for a store's owner (kept for existing callers). */
export async function sendStorePush(store, makePayload) {
  return sendUserPush(store.user_id, makePayload);
}

/**
 * Settings' "Send test notification" button. Sends one test push to every
 * device of the user and reports each device's result, marking the one whose
 * endpoint the caller sent as this device. Dead subscriptions are cleaned up
 * exactly as for a real order. Never throws.
 */
export async function sendTestPush(userId, thisEndpoint) {
  if (!ensureVapidConfigured()) return { ok: false, error: 'vapid-not-configured', devices: [] };
  try {
    const { data: subscriptions, error } = await supabaseAdmin
      .from('push_subscriptions')
      .select('id, endpoint, p256dh, auth, locale, user_agent, created_at')
      .eq('user_id', userId);
    if (error) throw new Error(`load subscriptions: ${error.message}`);
    const subs = subscriptions ?? [];
    if (subs.length === 0) return { ok: true, devices: [] };

    const { goneSubscriptionIds, results } = await sendToSubscriptions(subs, (locale) => ({
      title: locale === 'zh-CN' ? 'MyStore Hub 测试通知' : 'MyStore Hub test notification',
      body: locale === 'zh-CN' ? '如果看到这条，新订单通知就能正常收到。' : 'If you can see this, new-order alerts will reach this device.',
      url: '/settings',
      tag: `test-${Date.now()}`,
    }));
    await deleteSubscriptions(goneSubscriptionIds);

    const byId = new Map(subs.map((s) => [s.id, s]));
    const devices = results.map((r) => ({
      id: r.id,
      thisDevice: !!thisEndpoint && r.endpoint === thisEndpoint,
      ok: r.ok,
      statusCode: r.statusCode,
      reason: r.reason ?? null,
      removed: goneSubscriptionIds.has(r.id),
      userAgent: byId.get(r.id)?.user_agent ?? null,
      createdAt: byId.get(r.id)?.created_at ?? null,
    }));
    console.log('[push] test push', JSON.stringify(devices.map((d) => ({ id: d.id, ok: d.ok, statusCode: d.statusCode, reason: d.reason, removed: d.removed }))));
    return { ok: true, devices };
  } catch (err) {
    console.error('[push] sendTestPush failed for user', userId, err);
    return { ok: false, error: err.message, devices: [] };
  }
}
