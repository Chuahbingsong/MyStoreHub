import { PDFDocument } from 'pdf-lib';
import { TIKTOK_APP_KEY, TIKTOK_API_BASE, generateSign, getValidTikTokToken } from './tiktok.js';
import { supabaseAdmin } from './supabaseAdmin.js';
import { loadShopCredentials } from './tiktokSync.js';
import { logSyncStart, logSyncComplete } from './shopeeSync.js';

// TikTok Shop fulfilment writes (ship package = "Pack", buyer-cancel
// decisions) and the label fetch, dispatched from api/tiktok.js's ?action=
// branches. A _lib module rather than new serverless functions: the project
// is at the Hobby plan's 12-function cap.
//
// Endpoints, parameters and response shapes come from TikTok's partner docs
// (workspace 3, the 202309+ reference) and read-only live calls on the
// connected MY shop (2026-12-05). The rules every write here follows — the
// same ones lazadaFulfil.js follows:
//
//   1. Never trust a write response. Ship/approve/reject all answer
//      `code: 0, data: {}`, which proves nothing about the order.
//   2. Read back. Whatever the write said, the outcome reported to the seller
//      and written to `orders` comes from a fresh order/package read.
//   3. Success with empty data is a failure (a read that returns no order, a
//      package with no tracking number after ship).
//   4. Throttling (HTTP 429 / code 36009002) is retried with exponential
//      backoff + jitter; nothing else is retried.
//   5. Every action writes a sync_logs row, started -> success|error.
//
// getValidTikTokToken refreshes the access token when it is within 24h of
// expiry, so this module must only ever run server-side (Vercel), never from
// a local script — a local refresh would leave production holding a token
// pair it didn't issue.

/* ------------------------------- Errors -------------------------------- */

/**
 * A failure at a named step, carrying TikTok's full response when there is
 * one — same convention as LazadaStepError / ShopeeStepError, so the HTTP
 * layer can return both to the client.
 */
export class TikTokStepError extends Error {
  constructor(step, message, tiktokResponse = null) {
    super(message);
    this.name = 'TikTokStepError';
    this.step = step;
    this.tiktokResponse = tiktokResponse;
  }
}

/* ------------------------------- Context ------------------------------- */

/**
 * Everything a signed call needs for one `stores` row of platform 'tiktok'.
 * `rateLimit` bounds and counts throttle retries for every call made with
 * this context (deadline: never wait past it; retries: for the summary).
 */
export async function getTikTokContext(store, { deadline = Infinity } = {}) {
  const { shop_cipher: shopCipher } = await loadShopCredentials(store);
  const accessToken = await getValidTikTokToken(store.shop_id);
  return { store, shopCipher, accessToken, rateLimit: { deadline, retries: 0 } };
}

/* ------------------------------ Rate limit ----------------------------- */

// TikTok's documented throttling signals (Rate limits / Common errors docs).
export const TIKTOK_RATE_LIMIT_CODE = 36009002;
export const MAX_RATE_LIMIT_RETRIES = 3;
const BACKOFF_BASE_MS = 500;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function isRateLimited(httpStatus, body) {
  return httpStatus === 429 || Number(body?.code) === TIKTOK_RATE_LIMIT_CODE;
}

/** Exponential backoff with jitter: ~500ms, ~1s, ~2s (+0-300ms each). */
export function backoffMs(retryIndex, random = Math.random) {
  return BACKOFF_BASE_MS * 2 ** retryIndex + Math.floor(random() * 300);
}

function rateLimitNote(stats) {
  const n = stats?.retries ?? 0;
  return n > 0 ? `, ${n} rate-limit ${n === 1 ? 'retry' : 'retries'}` : '';
}

/* ------------------------------- Requests ------------------------------ */

/**
 * Signs and sends one TikTok Shop call; `bodyObj` (POST only) is sent as JSON
 * and is part of the signature. Throttled answers are re-signed and resent
 * (the gateway refuses them before the API runs, so resending a write is
 * safe — and writes are judged by their read-back regardless).
 *
 * Throws TikTokStepError on a network error, a non-JSON body, a non-2xx, or
 * a `code` other than 0. Returns the parsed body.
 */
export async function tiktokCall(ctx, method, path, { query = {}, body: bodyObj, step, sleep = defaultSleep } = {}) {
  const bodyText = bodyObj === undefined ? undefined : JSON.stringify(bodyObj);

  for (let retries = 0; ; retries += 1) {
    const params = {
      app_key: TIKTOK_APP_KEY,
      shop_cipher: ctx.shopCipher,
      timestamp: String(Math.floor(Date.now() / 1000)),
      ...query,
    };
    const sign = generateSign(path, params, bodyText);
    const url = `${TIKTOK_API_BASE}${path}?${new URLSearchParams({ ...params, sign }).toString()}`;

    let res;
    let text;
    try {
      res = await fetch(url, {
        method,
        headers: { 'content-type': 'application/json', 'x-tts-access-token': ctx.accessToken },
        body: bodyText,
      });
      text = await res.text();
    } catch (err) {
      throw new TikTokStepError(step, `Network error calling TikTok ${path}: ${err.message}`);
    }

    let body;
    try {
      body = JSON.parse(text);
    } catch {
      throw new TikTokStepError(step, `TikTok ${path} returned a non-JSON body (HTTP ${res.status})`, {
        _unparsed_body: text.slice(0, 500),
      });
    }
    console.log(`[tiktok-fulfil] ${step} ${method} ${path} HTTP ${res.status}:`, JSON.stringify(body));

    if (isRateLimited(res.status, body)) {
      const wait = backoffMs(retries);
      const deadline = ctx.rateLimit?.deadline ?? Infinity;
      if (retries < MAX_RATE_LIMIT_RETRIES && Date.now() + wait < deadline) {
        if (ctx.rateLimit) ctx.rateLimit.retries += 1;
        console.warn(`[tiktok-fulfil] ${step} ${path} throttled; retry ${retries + 1}/${MAX_RATE_LIMIT_RETRIES} in ${wait}ms`);
        await sleep(wait);
        continue;
      }
      throw new TikTokStepError(
        step,
        `TikTok is rate-limiting ${path} (still throttled after ${retries} ${retries === 1 ? 'retry' : 'retries'}) — try again in a minute.`,
        body
      );
    }

    if (!res.ok || body.code !== 0) {
      throw new TikTokStepError(
        step,
        `TikTok ${path} failed (code=${body.code ?? 'none'}, message=${body.message ?? 'none'}, request_id=${body.request_id ?? 'none'})`,
        body
      );
    }
    return body;
  }
}

/* -------------------------------- Reads -------------------------------- */

/**
 * One order, live, from Get Order Detail. Throws when TikTok returns no order
 * for the id — never treated as "nothing to do".
 */
export async function fetchOrderLive(ctx, orderId, step) {
  const body = await tiktokCall(ctx, 'GET', '/order/202309/orders', { query: { ids: String(orderId) }, step });
  const order = (body.data?.orders ?? []).find((o) => String(o.id) === String(orderId));
  if (!order) {
    throw new TikTokStepError(step, `TikTok returned no order ${orderId}`, body);
  }
  return order;
}

/** One package, live, from Get Package Detail. */
export async function fetchPackageLive(ctx, packageId, step) {
  const body = await tiktokCall(ctx, 'GET', `/fulfillment/202309/packages/${encodeURIComponent(packageId)}`, { step });
  if (!body.data || String(body.data.package_id ?? '') !== String(packageId)) {
    throw new TikTokStepError(step, `TikTok returned no detail for package ${packageId}`, body);
  }
  return body.data;
}

// Get Order Detail takes at most 50 ids per call.
const ORDER_DETAIL_MAX_IDS = 50;

function chunk(array, size) {
  const out = [];
  for (let i = 0; i < array.length; i += size) out.push(array.slice(i, i + size));
  return out;
}

/**
 * Many orders, live, keyed by String(id). An id TikTok didn't return is
 * absent from the Map; callers treat that as "could not verify", never as
 * "nothing to do".
 */
export async function fetchOrdersLive(ctx, orderIds, step) {
  const byId = new Map();
  for (const batch of chunk(orderIds.map(String), ORDER_DETAIL_MAX_IDS)) {
    const body = await tiktokCall(ctx, 'GET', '/order/202309/orders', { query: { ids: batch.join(',') }, step });
    for (const order of body.data?.orders ?? []) byId.set(String(order.id), order);
  }
  return byId;
}

/**
 * Buyer cancellation requests waiting for the seller, keyed by String(order
 * id). TikTok leaves the order status unchanged while one is open (like
 * Lazada), and order detail omits is_buyer_request_cancel on live orders, so
 * Search Cancellations is the reliable source. A code-0 answer with
 * `cancellations` omitted means there are none (observed live).
 *
 * orderIds: restrict to these orders, or null for every pending request in
 * the shop (what the sync uses).
 */
export async function fetchPendingCancellations(ctx, orderIds, step) {
  const byOrder = new Map();
  const groups = orderIds ? chunk(orderIds.map(String), ORDER_DETAIL_MAX_IDS) : [null];
  for (const ids of groups) {
    let pageToken = '';
    do {
      const query = { page_size: '50' };
      if (pageToken) query.page_token = pageToken;
      const body = await tiktokCall(ctx, 'POST', '/return_refund/202309/cancellations/search', {
        query,
        body: { ...(ids ? { order_ids: ids } : {}), cancel_status: ['CANCELLATION_REQUEST_PENDING'] },
        step,
      });
      for (const c of body.data?.cancellations ?? []) {
        if (c.cancel_status === 'CANCELLATION_REQUEST_PENDING') byOrder.set(String(c.order_id), c);
      }
      pageToken = body.data?.next_page_token ?? '';
    } while (pageToken);
  }
  return byOrder;
}

/** The pending buyer cancellation on one order, or null. */
export async function fetchPendingCancellation(ctx, orderId, step) {
  return (await fetchPendingCancellations(ctx, [orderId], step)).get(String(orderId)) ?? null;
}

/* ------------------------------ DB writes ------------------------------ */

/**
 * Updates the one `orders` row for this order and REQUIRES that exactly one
 * row changed. A zero-row update (wrong store, order not synced yet) is an
 * error, not a quiet no-op.
 */
export async function updateOrderRow(storeId, orderId, patch, step) {
  const { data, error } = await supabaseAdmin
    .from('orders')
    .update(patch)
    .eq('store_id', storeId)
    .eq('platform_order_id', String(orderId))
    .select('id');

  if (error) {
    throw new TikTokStepError(step, `Failed to update order ${orderId} in Supabase: ${error.message}`);
  }
  if (!data || data.length !== 1) {
    throw new TikTokStepError(step, `Expected to update 1 orders row for ${orderId}, updated ${data?.length ?? 0}`);
  }
}

/** The packages an order currently has, in TikTok's order. */
export function packageIdsOf(order) {
  return [...new Set((order.packages ?? []).map((p) => p.id).filter(Boolean).map(String))];
}

// Columns refreshed from a live order read, so the app shows TikTok's state
// immediately rather than at the next sync.
function rowPatchFromOrder(order) {
  const firstItem = (order.line_items ?? []).find((li) => li.tracking_number) ?? {};
  return {
    order_status: order.status ?? null,
    tracking_number: order.tracking_number || firstItem.tracking_number || null,
    package_number: packageIdsOf(order)[0] ?? null,
    courier_name: order.shipping_provider || firstItem.shipping_provider_name || null,
    synced_at: new Date().toISOString(),
  };
}

/* --------------------------------- Pack -------------------------------- */

// TikTok's package_status before shipment is arranged. The docs spell it
// "TO FULFILL" in one place and TO_FULFILL elsewhere; accept both.
const UNSHIPPED_PACKAGE_STATUSES = new Set(['TO_FULFILL', 'TO FULFILL']);

// Order statuses that mean shipment has been arranged (or gone further).
const SHIPPED_OR_LATER = new Set(['AWAITING_COLLECTION', 'IN_TRANSIT', 'DELIVERED', 'COMPLETED']);

// Tracking numbers are issued by the carrier after ship; the read-back gives
// TikTok this long to show one before reporting it missing.
const READ_BACK_ATTEMPTS = 4;
const READ_BACK_INTERVAL_MS = 1500;

/**
 * "Pack" a TikTok order = Ship Package (arrange shipment) for each of its
 * unshipped packages. On TikTok Shipping in MY that is the only step: there
 * is no separate ready-to-ship call, and handover (pickup vs drop-off) comes
 * from the warehouse's Seller Center setting — the API's handover_method has
 * been ignored for SEA local sellers since 2024-10-30, so the body is empty.
 *
 * Returns { orderStatus, packageIds, trackingNumber, courier }.
 * Throws TikTokStepError on any failure, including a ship TikTok accepted but
 * the read-back cannot confirm.
 */
export async function packTikTokOrder(store, orderId, { sleep = defaultSleep } = {}) {
  const logId = await logSyncStart(store.id, 'tiktok_manual_pack');
  try {
    const ctx = await getTikTokContext(store, { deadline: Date.now() + 40_000 });

    // 1. Live pre-read.
    const before = await fetchOrderLive(ctx, orderId, 'pre_pack_read');
    if (before.status !== 'AWAITING_SHIPMENT') {
      throw new TikTokStepError(
        'pre_pack_read',
        before.status === 'PARTIALLY_SHIPPING'
          ? 'Part of this order is already shipped — arrange the rest in TikTok Seller Center.'
          : `Nothing to pack — the order is ${before.status} on TikTok.`
      );
    }
    if (before.fulfillment_type && before.fulfillment_type !== 'FULFILLMENT_BY_SELLER') {
      throw new TikTokStepError('pre_pack_read', 'This order is fulfilled by TikTok — there is nothing to pack.');
    }
    if (before.shipping_type && before.shipping_type !== 'TIKTOK') {
      throw new TikTokStepError(
        'pre_pack_read',
        'This order uses seller shipping (your own courier and tracking number) — ship it in TikTok Seller Center.'
      );
    }
    if (before.is_buyer_request_cancel === true) {
      throw new TikTokStepError('pre_pack_read', 'The buyer has asked to cancel this order — answer the request before packing.');
    }
    const pendingCancel = await fetchPendingCancellation(ctx, orderId, 'pre_pack_cancel_check');
    if (pendingCancel) {
      throw new TikTokStepError('pre_pack_cancel_check', 'The buyer has asked to cancel this order — answer the request before packing.');
    }

    const packageIds = packageIdsOf(before);
    if (packageIds.length === 0) {
      throw new TikTokStepError('pre_pack_read', `TikTok shows no package for order ${orderId} yet — try again in a few minutes.`, {
        order_status: before.status,
      });
    }

    const toShip = [];
    for (const packageId of packageIds) {
      const pkg = await fetchPackageLive(ctx, packageId, 'pre_pack_package_read');
      if (UNSHIPPED_PACKAGE_STATUSES.has(String(pkg.package_status ?? '').toUpperCase())) toShip.push(packageId);
    }
    if (toShip.length === 0) {
      throw new TikTokStepError('pre_pack_package_read', 'TikTok shows every package of this order as already arranged — refresh the order.');
    }

    // 2. Ship. Each package's own verdict is recorded but never acted on by
    //    itself — step 3's read-back decides. A thrown write is kept, not
    //    rethrown, so a ship that took on TikTok's side is still recognised.
    const shipErrors = [];
    for (const packageId of toShip) {
      try {
        await tiktokCall(ctx, 'POST', `/fulfillment/202309/packages/${encodeURIComponent(packageId)}/ship`, {
          body: {},
          step: 'ship_package',
        });
      } catch (err) {
        if (!(err instanceof TikTokStepError)) throw err;
        shipErrors.push({ packageId, err });
      }
    }

    // 3. Read back, giving the carrier a few seconds to issue tracking.
    let after = null;
    let unconfirmed = toShip;
    for (let attempt = 0; attempt < READ_BACK_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await sleep(READ_BACK_INTERVAL_MS);
      after = await fetchOrderLive(ctx, orderId, 'post_ship_read');
      const pkgs = await Promise.all(toShip.map((id) => fetchPackageLive(ctx, id, 'post_ship_package_read')));
      unconfirmed = pkgs
        .filter((p) => UNSHIPPED_PACKAGE_STATUSES.has(String(p.package_status ?? '').toUpperCase()) || !p.tracking_number)
        .map((p) => String(p.package_id));
      if (unconfirmed.length === 0) break;
      // Every package still unshipped and every ship call failed: nothing
      // will change by waiting.
      if (shipErrors.length === toShip.length && !SHIPPED_OR_LATER.has(after.status)) break;
    }

    const shipNote = shipErrors.map((e) => `${e.packageId}: ${e.err.message}`).join('; ');
    if (unconfirmed.length > 0) {
      // Persist whatever state TikTok now shows (an arranged order must
      // leave To Pack even without its tracking number), then fail loudly.
      const arranged = SHIPPED_OR_LATER.has(after.status);
      if (arranged) await updateOrderRow(store.id, orderId, rowPatchFromOrder(after), 'save_order');
      throw new TikTokStepError(
        shipErrors[0]?.err.step ?? 'post_ship_read',
        arranged
          ? `TikTok arranged the shipment (now ${after.status}) but has not issued a tracking number for ${unconfirmed.length} package(s) yet. Do NOT pack again — refresh in a minute.`
          : shipErrors.length > 0
            ? shipNote
            : `TikTok accepted the shipment, but ${unconfirmed.length} package(s) still show unshipped on read-back.`,
        shipErrors[0]?.err.tiktokResponse ?? { read_back_status: after.status, unconfirmed }
      );
    }
    if (!SHIPPED_OR_LATER.has(after.status) && after.status !== 'PARTIALLY_SHIPPING') {
      throw new TikTokStepError(
        'post_ship_read',
        `Packages show as shipped but the order is still ${after.status} on TikTok — check Seller Center before retrying.`,
        { read_back_status: after.status }
      );
    }

    // 4. Persist what the read-back shows.
    const patch = { ...rowPatchFromOrder(after), packed_at: new Date().toISOString(), packed_by: 'manual' };
    await updateOrderRow(store.id, orderId, patch, 'save_order');

    const summary = `Packed ${orderId}: ${toShip.length} package(s) ${toShip.join(',')} -> ${patch.order_status}, tracking ${patch.tracking_number}${shipErrors.length > 0 ? ` (ship call reported "${shipNote}" but read-back confirms arranged)` : ''}${rateLimitNote(ctx.rateLimit)}`;
    await logSyncComplete(logId, 'success', summary);
    console.log('[tiktok-fulfil]', summary);

    return {
      orderStatus: patch.order_status,
      packageIds,
      trackingNumber: patch.tracking_number,
      courier: patch.courier_name,
    };
  } catch (err) {
    console.error(`[tiktok-fulfil] pack ${orderId} failed:`, err.message);
    await logSyncComplete(logId, 'error', `Pack ${orderId} failed at ${err.step ?? 'unknown'}: ${err.message}`);
    throw err;
  }
}

/* ------------------------------- Labels -------------------------------- */

// A TikTok label exists only after shipment is arranged and before the
// courier collects the parcel (Fulfillment API overview FAQ; live: a
// collected package answers 21042102). So AWAITING_COLLECTION is the one
// printable order status.
export const TIKTOK_LABEL_STATUSES = new Set(['AWAITING_COLLECTION']);

// Why an order outside that window has no label, in the seller's words.
function noLabelReason(status) {
  if (status === 'AWAITING_SHIPMENT') return 'Not packed yet — Pack it first';
  if (status === 'PARTIALLY_SHIPPING') return 'Partly shipped — print its labels in TikTok Seller Center';
  if (['IN_TRANSIT', 'DELIVERED', 'COMPLETED'].includes(status)) {
    return 'Already collected by the courier — TikTok no longer issues this label';
  }
  if (status === 'CANCELLED') return 'Order is cancelled';
  return `No label for an order that is ${status ?? 'unknown'} on TikTok`;
}

// Shipping-document errors that mean "try again in a moment".
const LABEL_NOT_READY_CODES = new Set([11034037, 11034023, 21023022]);
// ...and ones worth translating for the seller.
const LABEL_ERROR_TEXT = {
  21042102: 'Already collected by the courier — TikTok no longer issues this label',
  21023035: 'Shipment not arranged yet — Pack it first',
  21042104: 'Shipment not arranged yet — Pack it first',
  21023059: 'Package has been cancelled',
};

// Label calls in flight at once. TikTok's suggested starting rate for reads
// is 3-10/s per app+shop (Rate limits doc); 3 parallel calls with a download
// each stays well inside that, and 429s are retried by tiktokCall anyway.
const LABEL_CONCURRENCY = 3;

/**
 * One package's label as verified PDF bytes.
 *
 * Get Package Shipping Document returns `doc_url`, a URL valid for 24 hours
 * (docs) — it is downloaded here, server-side, and never handed to the
 * client, the same way Lazada's pdf_url is. Verified before returning: HTTP
 * 2xx, bytes start with %PDF-, pdf-lib parses it, at least one page.
 */
async function fetchPackageLabel(ctx, packageId, { sleep = defaultSleep } = {}) {
  let body;
  for (let attempt = 0; ; attempt += 1) {
    try {
      body = await tiktokCall(ctx, 'GET', `/fulfillment/202309/packages/${encodeURIComponent(packageId)}/shipping_documents`, {
        query: { document_type: 'SHIPPING_LABEL', document_size: 'A6', document_format: 'PDF' },
        step: 'get_label',
      });
      break;
    } catch (err) {
      const code = Number(err.tiktokResponse?.code);
      if (LABEL_NOT_READY_CODES.has(code) && attempt < 2 && Date.now() + 1500 < (ctx.rateLimit?.deadline ?? Infinity)) {
        await sleep(1500);
        continue;
      }
      if (LABEL_ERROR_TEXT[code]) throw new TikTokStepError('get_label', LABEL_ERROR_TEXT[code], err.tiktokResponse);
      throw err;
    }
  }

  const docUrl = body.data?.doc_url;
  if (!docUrl) {
    throw new TikTokStepError('get_label', 'TikTok reported success but returned no doc_url', body);
  }

  let response;
  let buffer;
  try {
    response = await fetch(docUrl);
    buffer = Buffer.from(await response.arrayBuffer());
  } catch (err) {
    throw new TikTokStepError('download_label', `Failed to download the label PDF: ${err.message}`);
  }
  if (!response.ok || buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new TikTokStepError(
      'download_label',
      `Label download was not a PDF (HTTP ${response.status}, content-type ${response.headers.get('content-type')}, ${buffer.length} bytes)`
    );
  }

  let pageCount;
  try {
    pageCount = (await PDFDocument.load(buffer, { ignoreEncryption: true })).getPageCount();
  } catch (err) {
    throw new TikTokStepError('download_label', `Label PDF could not be parsed: ${err.message}`);
  }
  if (pageCount < 1) throw new TikTokStepError('download_label', 'Label PDF has no pages');

  console.log(`[tiktok-fulfil] label ok: package ${packageId}, ${pageCount} page(s), ${buffer.length} bytes`);
  return buffer;
}

/**
 * Labels for a list of one store's orders, ready to send to the device.
 *
 * Packages come from a live order read, never orders.package_number, so a
 * multi-package order prints every package. There is no batch label call on
 * TikTok: one call (plus one download) per package, LABEL_CONCURRENCY at a
 * time, then merged by the caller — so mixed couriers are no problem.
 *
 * An order counts as printed only when EVERY one of its packages printed;
 * a partly printed order's labels are dropped, not sent.
 *
 * Returns { pdfs: Buffer[] (caller's order), printedOrderSns, failed, skipped },
 * failed/skipped being [{ order_sn, reason }] — the shape the client's
 * describeFailedOrders() reads. Never marks anything printed: that stays with
 * confirm-awb-printed, after the PDF reaches the device.
 */
export async function fetchTikTokLabels(store, orderSns, { deadline = Infinity, sleep = defaultSleep } = {}) {
  const logId = await logSyncStart(store.id, 'tiktok_print_awb');
  try {
    const ctx = await getTikTokContext(store, { deadline });
    const sns = orderSns.map(String);

    // 1. Live order read + pending buyer cancellations.
    const orders = await fetchOrdersLive(ctx, sns, 'label_read_orders');
    const pendingCancels = await fetchPendingCancellations(ctx, sns, 'label_cancel_check');

    const skipped = [];
    const packagesByOrder = new Map();
    for (const sn of sns) {
      const order = orders.get(sn);
      if (!order) {
        skipped.push({ order_sn: sn, reason: 'TikTok returned no order for this id' });
        continue;
      }
      if (pendingCancels.has(sn) || order.is_buyer_request_cancel === true) {
        skipped.push({ order_sn: sn, reason: 'Buyer cancellation is open on this order — not printing a label' });
        continue;
      }
      if (!TIKTOK_LABEL_STATUSES.has(order.status)) {
        skipped.push({ order_sn: sn, reason: noLabelReason(order.status) });
        continue;
      }
      const packages = packageIdsOf(order);
      if (packages.length === 0) {
        skipped.push({ order_sn: sn, reason: 'TikTok shows no package for this order' });
        continue;
      }
      packagesByOrder.set(sn, packages);
    }

    // 2. One label per package, a few at a time.
    const queue = [...packagesByOrder.values()].flat();
    const pdfByPackage = new Map();
    const packageErrors = new Map();
    let next = 0;
    async function worker() {
      while (next < queue.length) {
        const packageId = queue[next++];
        if (Date.now() >= deadline) {
          packageErrors.set(packageId, 'Ran out of time this run — print again to continue');
          continue;
        }
        try {
          pdfByPackage.set(packageId, await fetchPackageLabel(ctx, packageId, { sleep }));
        } catch (err) {
          if (!(err instanceof TikTokStepError)) throw err;
          packageErrors.set(packageId, err.message);
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(LABEL_CONCURRENCY, queue.length) }, worker));

    // 3. Order-level outcome, in the caller's order.
    const pdfs = [];
    const printedOrderSns = [];
    const failed = [];
    for (const [sn, packages] of packagesByOrder) {
      const missing = packages.filter((p) => !pdfByPackage.has(p));
      if (missing.length === 0) {
        packages.forEach((p) => pdfs.push(pdfByPackage.get(p)));
        printedOrderSns.push(sn);
      } else {
        failed.push({ order_sn: sn, reason: missing.map((p) => `${p}: ${packageErrors.get(p) ?? 'not printed'}`).join('; ') });
      }
    }

    const summary = `Labels: ${printedOrderSns.length}/${sns.length} order(s) printed (${pdfs.length} package label(s)), ${failed.length} failed, ${skipped.length} skipped${rateLimitNote(ctx.rateLimit)}`;
    await logSyncComplete(
      logId,
      printedOrderSns.length > 0 ? 'success' : 'error',
      `${summary}${failed.length ? ` | failed: ${failed.map((f) => `${f.order_sn} ${f.reason}`).join(' / ')}` : ''}${skipped.length ? ` | skipped: ${skipped.map((x) => `${x.order_sn} ${x.reason}`).join(' / ')}` : ''}`.slice(0, 4000)
    );
    console.log('[tiktok-fulfil]', summary);

    return { pdfs, printedOrderSns, failed, skipped };
  } catch (err) {
    console.error(`[tiktok-fulfil] labels for store ${store.id} failed:`, err.message);
    await logSyncComplete(logId, 'error', `Labels failed at ${err.step ?? 'unknown'}: ${err.message}`);
    throw err;
  }
}
