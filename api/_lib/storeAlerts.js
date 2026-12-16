import { supabaseAdmin } from './supabaseAdmin.js';
import { logSyncStart, logSyncComplete, ensureFreshToken } from './shopeeSync.js';
import { generateSign, SHOPEE_PARTNER_ID, SHOPEE_API_BASE } from './shopee.js';
import { getTikTokContext, tiktokCall } from './tiktokFulfil.js';
import { sendUserPush } from './pushNotify.js';
import { getAlertSettings } from './alertSettings.js';
import { selectAllPaged } from './supabaseSelect.js';
import { RAW_STATUS_MAP_BY_PLATFORM, STATUS, statusKeyFor, isNewOrderStatusKey } from '../../src/lib/orderStatus.js';

// Store alerts beyond new orders, all sent through sendUserPush and all
// switchable in Settings (public.notification_settings):
//   - low stock        lowStockAlerts()       every platform with products rows
//   - returns/refunds  returnAlerts()         Shopee + Lazada from orders rows,
//                      tiktokReturnAlerts()   TikTok from its Return/Refund API
//   - bad reviews      shopeeReviewAlerts()   Shopee only (see note there)
//   - morning summary  morningSummaries()     once a day per user
// Every function here swallows its own errors: an alert must never fail a sync.

const PLATFORM_LABELS = { shopee: 'Shopee', lazada: 'Lazada', tiktok: 'TikTok', website: 'Website' };
const KL_OFFSET_MS = 8 * 60 * 60 * 1000;

const zh = (locale) => locale === 'zh-CN';

function storeLabel(store) {
  return `${PLATFORM_LABELS[store.platform] ?? store.platform} · ${store.shop_name || store.shop_id}`;
}

function shorten(text, n) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

// Shopee/TikTok ids can exceed 2^53; quote long integers before JSON.parse.
function parseJsonKeepingBigInts(text) {
  return JSON.parse(text.replace(/(":\s*)(-?\d{16,})(?=\s*[,}\]])/g, '$1"$2"'));
}

async function shopeeGet(store, path, params) {
  const timestamp = Math.floor(Date.now() / 1000);
  const sign = generateSign(path, timestamp, store.access_token, store.shop_id);
  const qs = new URLSearchParams({
    partner_id: SHOPEE_PARTNER_ID,
    timestamp: String(timestamp),
    access_token: store.access_token,
    shop_id: String(store.shop_id),
    sign,
    ...params,
  });
  const res = await fetch(`${SHOPEE_API_BASE}${path}?${qs.toString()}`, { signal: AbortSignal.timeout(10_000) });
  const text = await res.text();
  let body;
  try {
    body = parseJsonKeepingBigInts(text);
  } catch {
    throw new Error(`${path}: HTTP ${res.status}, non-JSON body`);
  }
  if (!res.ok || body.error) {
    throw new Error(`${path} failed (${body.error || `HTTP ${res.status}`}: ${body.message || 'no message'})`);
  }
  return body.response ?? {};
}

/* -------------------------------- Low stock -------------------------------- */

const LOW_STOCK_MAX_PER_RUN = 200;
// A products row not refreshed for this long belongs to an item that left the
// shop's listing; its stock is no longer real.
const STALE_PRODUCT_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * One push per store per run listing items whose stock is at or below the
 * user's threshold. Each item is announced once (products.low_stock_notified_at)
 * and re-armed when its stock goes back above the threshold.
 */
export async function lowStockAlerts(store) {
  try {
    const settings = await getAlertSettings(store.user_id);
    const threshold = Number(settings.low_stock_threshold);

    // Re-arm items that were restocked, whether or not the alert is on.
    await supabaseAdmin
      .from('products')
      .update({ low_stock_notified_at: null })
      .eq('store_id', store.id)
      .gt('stock', threshold)
      .not('low_stock_notified_at', 'is', null);

    if (!settings.low_stock) return { sent: 0, skipped: 'off' };

    const { data: candidates, error } = await supabaseAdmin
      .from('products')
      .select('id, title, stock')
      .eq('store_id', store.id)
      .eq('status', 'NORMAL')
      .lte('stock', threshold)
      .is('low_stock_notified_at', null)
      .gte('synced_at', new Date(Date.now() - STALE_PRODUCT_MS).toISOString())
      .order('stock', { ascending: true })
      .limit(LOW_STOCK_MAX_PER_RUN);
    if (error) throw new Error(`load low-stock products: ${error.message}`);
    if (!candidates?.length) return { sent: 0 };

    const { data: claimed, error: claimErr } = await supabaseAdmin
      .from('products')
      .update({ low_stock_notified_at: new Date().toISOString() })
      .in('id', candidates.map((p) => p.id))
      .is('low_stock_notified_at', null)
      .select('id');
    if (claimErr) throw new Error(`claim low-stock products: ${claimErr.message}`);
    const won = new Set((claimed ?? []).map((r) => r.id));
    const items = candidates.filter((p) => won.has(p.id));
    if (items.length === 0) return { sent: 0 };

    const logId = await logSyncStart(store.id, 'low_stock_alert');
    const names = items.slice(0, 3).map((p) => `${shorten(p.title || '?', 28)} (${p.stock})`);
    const more = items.length - names.length;
    const result = await sendUserPush(store.user_id, (locale) => ({
      title: zh(locale) ? `库存不足：${items.length} 个商品` : `Low stock: ${items.length} item${items.length === 1 ? '' : 's'}`,
      body:
        `${storeLabel(store)}\n${names.join(', ')}` +
        (more > 0 ? (zh(locale) ? `，另有 ${more} 个` : `, +${more} more`) : ''),
      url: '/products',
      tag: `low-stock-${store.id}-${Date.now()}`,
    }));
    await logSyncComplete(
      logId,
      result.failed > 0 || result.error ? 'warning' : 'success',
      `${items.length} item(s) at or below ${threshold}: ${result.sent} delivered, ${result.failed ?? 0} failed${result.error ? `, ${result.error}` : ''}${result.failures ?? ''}`
    );
    return { sent: items.length };
  } catch (err) {
    console.error('[alerts] low stock failed for store', store.id, err);
    return { sent: 0, error: err.message };
  }
}

/* ----------------------------- Returns/refunds ----------------------------- */

// Raw statuses that mean "a return or refund is under way", per platform.
// Shopee's TO_RETURN covers both a return-and-refund and a refund-only request
// (the order API doesn't say which). Lazada only reports returns. TikTok has no
// such order status; tiktokReturnAlerts() reads its Return/Refund API instead.
const RETURN_STATUSES = {
  shopee: ['TO_RETURN'],
  lazada: ['returned', 'shipped_back', 'shipped_back_success', 'package_returned'],
};
// Only orders placed in this window are announced; an older order that shows
// up in a return state (first sync of a new shop, a backfill) is stamped silently.
const RETURN_ORDER_WINDOW_MS = 60 * 24 * 60 * 60 * 1000;

async function claimReturnOrders(ids) {
  if (ids.length === 0) return new Set();
  const { data, error } = await supabaseAdmin
    .from('orders')
    .update({ notified_return_at: new Date().toISOString() })
    .in('id', ids)
    .is('notified_return_at', null)
    .select('id');
  if (error) throw new Error(`claim return orders: ${error.message}`);
  return new Set((data ?? []).map((r) => r.id));
}

async function sendReturnPush(store, orders, kind) {
  // kind: 'return' | 'refund' | 'mixed' (Shopee: can't tell which)
  const n = orders.length;
  const ids = orders.slice(0, 2).map((o) => o.platform_order_id).join(', ');
  const single = n === 1;
  return sendUserPush(store.user_id, (locale) => {
    const title = zh(locale)
      ? kind === 'refund'
        ? `${n} 个退款申请`
        : kind === 'return'
          ? `${n} 个退货申请`
          : `${n} 个退货/退款申请`
      : kind === 'refund'
        ? `${n} refund request${single ? '' : 's'}`
        : kind === 'return'
          ? `${n} return${single ? '' : 's'}`
          : `${n} return/refund request${single ? '' : 's'}`;
    return {
      title,
      body: `${storeLabel(store)}\n${ids}${n > 2 ? ' …' : ''}`,
      // TikTok keeps the order's own status during a return, so it isn't in
      // the Returns tab; search for it instead.
      url:
        store.platform === 'tiktok'
          ? `/orders?q=${encodeURIComponent(orders[0].platform_order_id)}`
          : single
            ? `/orders?tab=returns&q=${encodeURIComponent(orders[0].platform_order_id)}`
            : '/orders?tab=returns',
      tag: `return-${store.id}-${Date.now()}`,
      requireInteraction: true,
    };
  });
}

/**
 * Shopee and Lazada: orders whose synced status turned into a return state.
 * Once per order (orders.notified_return_at, claimed atomically). Stores with
 * hidden orders, and the switch being off, stamp silently.
 */
export async function returnAlerts(store) {
  const statuses = RETURN_STATUSES[store.platform];
  if (!statuses) return { sent: 0 };
  try {
    const { data: rows, error } = await supabaseAdmin
      .from('orders')
      .select('id, platform_order_id, order_created_at')
      .eq('store_id', store.id)
      .is('notified_return_at', null)
      .in('order_status', statuses)
      .limit(100);
    if (error) throw new Error(`load return orders: ${error.message}`);
    if (!rows?.length) return { sent: 0 };

    const settings = await getAlertSettings(store.user_id);
    const quiet = !settings.returns || store.orders_hidden === true;
    const cutoff = Date.now() - RETURN_ORDER_WINDOW_MS;
    const fresh = rows.filter((o) => !quiet && o.order_created_at && new Date(o.order_created_at).getTime() >= cutoff);
    const freshIds = new Set(fresh.map((o) => o.id));

    await claimReturnOrders(rows.filter((o) => !freshIds.has(o.id)).map((o) => o.id));
    if (fresh.length === 0) return { sent: 0 };

    const won = await claimReturnOrders(fresh.map((o) => o.id));
    const mine = fresh.filter((o) => won.has(o.id));
    if (mine.length === 0) return { sent: 0 };

    const logId = await logSyncStart(store.id, 'return_alert');
    const result = await sendReturnPush(store, mine, store.platform === 'shopee' ? 'mixed' : 'return');
    await logSyncComplete(
      logId,
      result.failed > 0 || result.error ? 'warning' : 'success',
      `${mine.length} return order(s): ${result.sent} delivered, ${result.failed ?? 0} failed${result.error ? `, ${result.error}` : ''}`
    );
    return { sent: mine.length };
  } catch (err) {
    console.error('[alerts] return alerts failed for store', store.id, err);
    return { sent: 0, error: err.message };
  }
}

// TikTok keeps an order's status (DELIVERED/COMPLETED…) while a return or
// refund runs; the request lives in the Return/Refund API, which this app's
// TikTok scopes already cover (cancellations use the same module).
const TIKTOK_RETURN_LOOKBACK_S = 24 * 60 * 60;
const TIKTOK_REFUND_ONLY_TYPES = new Set(['REFUND']);

export async function tiktokReturnAlerts(store, { deadline = Date.now() + 15_000 } = {}) {
  if (store.platform !== 'tiktok' || store.ingest_source === 'bigseller') return { sent: 0 };
  try {
    const settings = await getAlertSettings(store.user_id);
    const ctx = await getTikTokContext(store, { deadline });
    const body = await tiktokCall(ctx, 'POST', '/return_refund/202309/returns/search', {
      query: { page_size: '50', sort_field: 'create_time', sort_order: 'DESC' },
      body: { create_time_ge: Math.floor(Date.now() / 1000) - TIKTOK_RETURN_LOOKBACK_S },
      step: 'return_alerts',
    });
    const returns = body.data?.return_orders ?? [];
    if (returns.length === 0) return { sent: 0 };

    // Newest request per order decides return vs refund wording.
    const typeByOrder = new Map();
    for (const r of returns) {
      if (r?.order_id != null && !typeByOrder.has(String(r.order_id))) {
        typeByOrder.set(String(r.order_id), r.return_type);
      }
    }

    const { data: rows, error } = await supabaseAdmin
      .from('orders')
      .select('id, platform_order_id')
      .eq('store_id', store.id)
      .is('notified_return_at', null)
      .in('platform_order_id', [...typeByOrder.keys()]);
    if (error) throw new Error(`load TikTok return orders: ${error.message}`);
    if (!rows?.length) return { sent: 0 };

    const won = await claimReturnOrders(rows.map((o) => o.id));
    const mine = rows.filter((o) => won.has(o.id));
    if (mine.length === 0 || !settings.returns || store.orders_hidden === true) return { sent: 0 };

    const refunds = mine.filter((o) => TIKTOK_REFUND_ONLY_TYPES.has(typeByOrder.get(o.platform_order_id)));
    const others = mine.filter((o) => !TIKTOK_REFUND_ONLY_TYPES.has(typeByOrder.get(o.platform_order_id)));
    const logId = await logSyncStart(store.id, 'return_alert');
    let delivered = 0;
    if (refunds.length) delivered += (await sendReturnPush(store, refunds, 'refund')).sent ?? 0;
    if (others.length) delivered += (await sendReturnPush(store, others, 'return')).sent ?? 0;
    await logSyncComplete(logId, 'success', `${refunds.length} refund + ${others.length} return request(s), ${delivered} push(es) delivered`);
    return { sent: mine.length };
  } catch (err) {
    console.error('[alerts] TikTok return alerts failed for store', store.id, err?.message ?? err);
    return { sent: 0, error: err?.message ?? String(err) };
  }
}

/* ------------------------------- Bad reviews ------------------------------- */

// Shopee only: product.get_comment is in the Product module this app already
// uses. Lazada's review API and TikTok's need permissions this app doesn't have.
const REVIEW_CHECK_EVERY_MS = 30 * 60 * 1000;
const REVIEW_PAGES = 3;

/**
 * Pushes Shopee reviews at or below the user's star limit that were written
 * after the last check. The first check only records where to start
 * (stores.review_watermark), so old reviews are never announced.
 */
export async function shopeeReviewAlerts(store, { deadline = Date.now() + 15_000 } = {}) {
  if (store.platform !== 'shopee') return { sent: 0 };
  const lastCheck = store.review_checked_at ? new Date(store.review_checked_at).getTime() : 0;
  if (Date.now() - lastCheck < REVIEW_CHECK_EVERY_MS) return { sent: 0, skipped: 'not-due' };

  const settings = await getAlertSettings(store.user_id);
  if (!settings.bad_reviews) return { sent: 0, skipped: 'off' };

  let logId = null;
  try {
    const fresh = await ensureFreshToken(store);
    const watermarkMs = store.review_watermark ? new Date(store.review_watermark).getTime() : null;

    const comments = [];
    let cursor = '';
    for (let page = 0; page < REVIEW_PAGES && Date.now() < deadline; page += 1) {
      const response = await shopeeGet(fresh, '/api/v2/product/get_comment', { cursor, page_size: '100' });
      const list = response.item_comment_list ?? [];
      comments.push(...list);
      cursor = response.next_cursor ?? '';
      const oldest = Math.min(...list.map((c) => Number(c.create_time) * 1000).filter(Number.isFinite));
      if (!response.more || !cursor || watermarkMs === null || (Number.isFinite(oldest) && oldest <= watermarkMs)) break;
    }

    const newestMs = Math.max(0, ...comments.map((c) => Number(c.create_time) * 1000).filter(Number.isFinite));
    const nextWatermark = new Date(Math.max(newestMs, watermarkMs ?? Date.now())).toISOString();
    await supabaseAdmin
      .from('stores')
      .update({ review_checked_at: new Date().toISOString(), review_watermark: nextWatermark })
      .eq('id', store.id);

    if (watermarkMs === null) return { sent: 0, seeded: true };

    const maxStars = Number(settings.bad_review_max_stars);
    const bad = comments.filter(
      (c) => Number(c.create_time) * 1000 > watermarkMs && Number(c.rating_star) > 0 && Number(c.rating_star) <= maxStars
    );
    if (bad.length === 0) return { sent: 0 };

    logId = await logSyncStart(store.id, 'review_alert');
    const first = bad[0];
    const stars = '★'.repeat(Number(first.rating_star)) + '☆'.repeat(5 - Number(first.rating_star));
    const result = await sendUserPush(store.user_id, (locale) => ({
      title: bad.length === 1
        ? (zh(locale) ? `差评 ${stars}` : `Bad review ${stars}`)
        : (zh(locale) ? `${bad.length} 条差评` : `${bad.length} bad reviews`),
      body: `${storeLabel(store)}\n${shorten(first.comment || (zh(locale) ? '（无文字）' : '(no text)'), 90)}${first.order_sn ? ` · ${first.order_sn}` : ''}`,
      url: '/orders',
      tag: `review-${store.id}-${Date.now()}`,
      requireInteraction: true,
    }));
    await logSyncComplete(
      logId,
      result.failed > 0 || result.error ? 'warning' : 'success',
      `${bad.length} review(s) at or below ${maxStars} stars: ${result.sent} delivered, ${result.failed ?? 0} failed${result.error ? `, ${result.error}` : ''}`
    );
    return { sent: bad.length };
  } catch (err) {
    console.error('[alerts] review check failed for store', store.id, err);
    // Record the attempt so a broken check doesn't retry every tick.
    await supabaseAdmin.from('stores').update({ review_checked_at: new Date().toISOString() }).eq('id', store.id);
    if (logId) await logSyncComplete(logId, 'error', err.message);
    else {
      const id = await logSyncStart(store.id, 'review_alert');
      await logSyncComplete(id, 'error', err.message);
    }
    return { sent: 0, error: err.message };
  }
}

/* ----------------------------- Morning summary ----------------------------- */

function klDate(ms = Date.now()) {
  return new Date(ms + KL_OFFSET_MS).toISOString().slice(0, 10);
}

function klHour(ms = Date.now()) {
  return new Date(ms + KL_OFFSET_MS).getUTCHours();
}

const TO_SHIP_KEYS = new Set([STATUS.UNPAID, STATUS.INVOICE_PENDING, STATUS.TO_PACK, STATUS.PACKED, STATUS.RETRY_SHIPMENT]);
const TO_SHIP_RAW = [
  ...new Set(
    Object.values(RAW_STATUS_MAP_BY_PLATFORM).flatMap((map) =>
      Object.entries(map).filter(([, key]) => TO_SHIP_KEYS.has(key)).map(([raw]) => raw)
    )
  ),
];

/** Orders the Orders page shows as New Orders or Packed (not yet handed over). */
async function countOrdersToShip(storeIds) {
  if (storeIds.length === 0) return 0;
  const { data, error } = await selectAllPaged('summary-to-ship', (from, to) =>
    supabaseAdmin
      .from('orders')
      .select('id, platform, order_status, payment_method, lazada_cancel_state, tiktok_cancel_state')
      .in('store_id', storeIds)
      .in('order_status', TO_SHIP_RAW)
      .order('id')
      .range(from, to)
  );
  if (error) throw new Error(`count orders to ship: ${error.message}`);
  let n = 0;
  for (const o of data ?? []) {
    const key = statusKeyFor(o.platform, o.order_status, {
      lazadaCancelState: o.lazada_cancel_state,
      tiktokCancelState: o.tiktok_cancel_state,
    });
    if (key === STATUS.PACKED || key === STATUS.RETRY_SHIPMENT || isNewOrderStatusKey(key, o.payment_method)) n += 1;
  }
  return n;
}

/** Yesterday's (Malaysia date) revenue and order count, same rule as the Dashboard. */
async function yesterdaySales(storeIds) {
  if (storeIds.length === 0) return { revenue: 0, orders: 0 };
  const yesterday = klDate(Date.now() - 24 * 60 * 60 * 1000);
  const { data, error } = await supabaseAdmin.rpc('todays_actionable_orders', { p_days: 2 });
  if (error) throw new Error(`todays_actionable_orders: ${error.message}`);
  const ids = new Set(storeIds);
  let revenue = 0;
  let orders = 0;
  for (const row of data ?? []) {
    if (String(row.day) !== yesterday || !row.store_id || !ids.has(row.store_id)) continue;
    revenue += Number(row.revenue) || 0;
    orders += Number(row.order_count) || 0;
  }
  return { revenue, orders };
}

// "Unreplied" = the newest message in the chat is the buyer's, sent in the last
// 3 days. Read straight from Shopee (same SellerChat API Buyerdesk uses), so it
// matches what Shopee's own chat list shows.
const CHAT_LOOKBACK_MS = 3 * 24 * 60 * 60 * 1000;

function nanoToMs(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n < 1e11) return n * 1000;
  if (n < 1e14) return n;
  if (n < 1e17) return n / 1e3;
  return n / 1e6;
}

async function countUnrepliedShopeeChats(store) {
  const fresh = await ensureFreshToken(store);
  const since = Date.now() - CHAT_LOOKBACK_MS;
  let cursor = `${Date.now()}000000`;
  let count = 0;
  for (let page = 0; page < 4; page += 1) {
    const r = await shopeeGet(fresh, '/api/v2/sellerchat/get_conversation_list', {
      direction: 'older',
      type: 'all',
      page_size: '50',
      next_timestamp_nano: cursor,
    });
    const list = r.conversations ?? [];
    let reachedOld = false;
    for (const c of list) {
      const at = nanoToMs(c.last_message_timestamp);
      if (at && at < since) {
        reachedOld = true;
        continue;
      }
      const buyer = c.to_id != null ? String(c.to_id) : null;
      if (buyer && c.latest_message_from_id != null && String(c.latest_message_from_id) === buyer) count += 1;
    }
    const next = r.page_result?.next_cursor?.next_message_time_nano;
    if (reachedOld || !r.page_result?.more || !next || String(next) === cursor) break;
    cursor = String(next);
  }
  return count;
}

function formatRm(n) {
  return `RM ${Number(n || 0).toLocaleString('en-MY', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Builds (does not send) one user's summary. Unreplied chats is null when no
 * Shopee shop could be read, and the line is then left out.
 */
export async function buildMorningSummary(userId) {
  const { data: stores, error } = await supabaseAdmin
    .from('stores')
    .select('*')
    .eq('user_id', userId)
    .eq('is_active', true);
  if (error) throw new Error(`load stores: ${error.message}`);
  const visible = (stores ?? []).filter((s) => s.orders_hidden !== true);
  const storeIds = visible.map((s) => s.id);

  const [sales, toShip] = await Promise.all([yesterdaySales(storeIds), countOrdersToShip(storeIds)]);

  let unreplied = null;
  const chatErrors = [];
  for (const s of visible.filter((x) => x.platform === 'shopee')) {
    try {
      unreplied = (unreplied ?? 0) + (await countUnrepliedShopeeChats(s));
    } catch (err) {
      chatErrors.push(`${s.shop_name || s.shop_id}: ${err.message}`);
    }
  }
  return { ...sales, toShip, unreplied, chatErrors };
}

export function morningSummaryPayload(summary, locale) {
  const z = zh(locale);
  const lines = z
    ? [`昨天：${summary.orders} 单，${formatRm(summary.revenue)}`, `待发货：${summary.toShip} 单`]
    : [`Yesterday: ${summary.orders} order${summary.orders === 1 ? '' : 's'}, ${formatRm(summary.revenue)}`, `To ship: ${summary.toShip}`];
  if (summary.unreplied !== null) {
    lines.push(z ? `未回复 Shopee 聊天：${summary.unreplied}` : `Unreplied Shopee chats: ${summary.unreplied}`);
  }
  return {
    title: z ? '早安，这是今天的概况' : 'Good morning, here’s your day',
    body: lines.join('\n'),
    url: '/',
    tag: `morning-summary-${klDate()}`,
  };
}

async function sendSummaryToUser(userId, { claim }) {
  const summary = await buildMorningSummary(userId);
  const result = await sendUserPush(userId, (locale) => morningSummaryPayload(summary, locale));
  const message =
    `orders ${summary.orders}, revenue ${summary.revenue.toFixed(2)}, to ship ${summary.toShip}, unreplied ${summary.unreplied ?? 'n/a'}` +
    `: ${result.sent} delivered, ${result.failed ?? 0} failed` +
    (result.error ? `, ${result.error}` : '') +
    (summary.chatErrors.length ? ` [chat: ${summary.chatErrors.join('; ').slice(0, 200)}]` : '') +
    (claim ? '' : ' (test)');
  const logId = await logSyncStart(null, 'morning_summary');
  await logSyncComplete(logId, result.failed > 0 || result.error || summary.chatErrors.length ? 'warning' : 'success', `user ${String(userId).slice(0, 8)} ${message}`);
  return { summary, result };
}

/** Settings' "Send test summary": builds and sends now, without using up today's. */
export async function sendTestMorningSummary(userId) {
  try {
    const { summary, result } = await sendSummaryToUser(userId, { claim: false });
    return { ok: !result.error, summary, delivered: result.sent, devices: result.devices };
  } catch (err) {
    console.error('[alerts] test summary failed', err);
    return { ok: false, error: err.message };
  }
}

/**
 * Cron: once per Malaysia day per user, from the user's chosen hour onward.
 * The day is claimed atomically (last_summary_date) before sending, so two
 * overlapping cron runs can't both send.
 */
export async function morningSummaries() {
  const today = klDate();
  const hour = klHour();
  try {
    const { data: owners, error } = await supabaseAdmin.from('stores').select('user_id').eq('is_active', true);
    if (error) throw new Error(`load store owners: ${error.message}`);
    const userIds = [...new Set((owners ?? []).map((o) => o.user_id).filter(Boolean))];
    let sent = 0;

    for (const userId of userIds) {
      const settings = await getAlertSettings(userId);
      if (!settings.morning_summary) continue;
      // Hour window: from the chosen hour until 4 hours later, so a late or
      // missed cron tick still sends that morning but never in the evening.
      const start = Number(settings.morning_summary_hour);
      if (hour < start || hour >= start + 4) continue;
      if (settings.last_summary_date === today) continue;

      // Claim today. Make sure the row exists (defaults) first.
      await supabaseAdmin
        .from('notification_settings')
        .upsert({ user_id: userId }, { onConflict: 'user_id', ignoreDuplicates: true });
      const { data: claimed, error: claimErr } = await supabaseAdmin
        .from('notification_settings')
        .update({ last_summary_date: today })
        .eq('user_id', userId)
        .or(`last_summary_date.is.null,last_summary_date.neq.${today}`)
        .select('user_id');
      if (claimErr) throw new Error(`claim summary day: ${claimErr.message}`);
      if (!claimed?.length) continue;

      await sendSummaryToUser(userId, { claim: true });
      sent += 1;
    }
    return { sent };
  } catch (err) {
    console.error('[alerts] morning summaries failed', err);
    return { sent: 0, error: err.message };
  }
}
