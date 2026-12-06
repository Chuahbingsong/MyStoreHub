import crypto from 'crypto';
import { PDFDocument } from 'pdf-lib';
import { trimJntPdf } from './jntLabel.js';
import { TIKTOK_APP_KEY, TIKTOK_API_BASE, generateSign, getValidTikTokToken, loadShopCredentials } from './tiktok.js';
import { supabaseAdmin } from './supabaseAdmin.js';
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

// Search Cancellations statuses that count as an OPEN buyer cancellation:
// waiting for the seller, or approved and still being processed by TikTok.
// (CANCELLATION_REQUEST_CANCEL = request withdrawn/rejected, _COMPLETE = done;
// both observed live.)
const OPEN_CANCEL_STATE = {
  CANCELLATION_REQUEST_PENDING: 'awaiting_seller',
  CANCELLATION_REQUEST_SUCCESS: 'accepted_pending',
};

/** 'awaiting_seller' | 'accepted_pending' | null for one cancellation record. */
export function cancelStateOf(cancellation) {
  return OPEN_CANCEL_STATE[cancellation?.cancel_status] ?? null;
}

/**
 * Open buyer cancellations, keyed by String(order id). TikTok leaves the
 * order status unchanged while one is open (like Lazada), and order detail
 * omits is_buyer_request_cancel on live orders, so Search Cancellations is
 * the reliable source. A code-0 answer with `cancellations` omitted means
 * there are none (observed live).
 *
 * Buyer-initiated only (role BUYER): a system or seller cancel in progress
 * (unpaid timeout, failed delivery) needs no decision and isn't a request.
 *
 * orderIds: restrict to these orders, or null for every open request in the
 * shop (what the post-sync reconcile uses).
 */
export async function fetchOpenCancellations(ctx, orderIds, step) {
  const byOrder = new Map();
  const groups = orderIds ? chunk(orderIds.map(String), ORDER_DETAIL_MAX_IDS) : [null];
  for (const ids of groups) {
    let pageToken = '';
    do {
      const query = { page_size: '50' };
      if (pageToken) query.page_token = pageToken;
      const body = await tiktokCall(ctx, 'POST', '/return_refund/202309/cancellations/search', {
        query,
        body: { ...(ids ? { order_ids: ids } : {}), cancel_status: Object.keys(OPEN_CANCEL_STATE) },
        step,
      });
      for (const c of body.data?.cancellations ?? []) {
        if (cancelStateOf(c) && c.role === 'BUYER') byOrder.set(String(c.order_id), c);
      }
      pageToken = body.data?.next_page_token ?? '';
    } while (pageToken);
  }
  return byOrder;
}

/** The open buyer cancellation on one order, or null. */
export async function fetchOpenCancellation(ctx, orderId, step) {
  return (await fetchOpenCancellations(ctx, [orderId], step)).get(String(orderId)) ?? null;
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
    const openCancel = await fetchOpenCancellation(ctx, orderId, 'pre_pack_cancel_check');
    if (openCancel) {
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
    const openCancels = await fetchOpenCancellations(ctx, sns, 'label_cancel_check');

    const skipped = [];
    const packagesByOrder = new Map();
    for (const sn of sns) {
      const order = orders.get(sn);
      if (!order) {
        skipped.push({ order_sn: sn, reason: 'TikTok returned no order for this id' });
        continue;
      }
      if (openCancels.has(sn) || order.is_buyer_request_cancel === true) {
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
        const order = orders.get(sn);
        const courier = order.shipping_provider || (order.line_items ?? []).find((li) => li.shipping_provider_name)?.shipping_provider_name;
        for (const p of packages) pdfs.push(await trimJntPdf(pdfByPackage.get(p), courier));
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

/* ------------------------- Buyer cancellations ------------------------- */

// Cleared cancellation columns (supabase/tiktok_buyer_cancel_migration.sql).
const NO_CANCEL = { tiktok_cancel_state: null, tiktok_cancel_deadline: null, tiktok_cancel_id: null };

// The seller's deadline on an open request: TikTok decides for the seller
// after it (live: requests left unanswered close as "seller_no_response").
function cancelDeadlineOf(cancellation) {
  const actions = cancellation?.seller_next_action_response ?? [];
  const next = actions.find((a) => a.action === 'SELLER_RESPOND_BUYER_CANCEL') ?? actions[0];
  return next?.deadline ? new Date(next.deadline * 1000).toISOString() : null;
}

/** orders-row columns for one open cancellation (never nulls the reason). */
export function cancelFieldsOf(cancellation) {
  const reason = cancellation.cancel_reason_text || cancellation.cancel_reason;
  return {
    tiktok_cancel_state: cancelStateOf(cancellation),
    tiktok_cancel_deadline: cancelDeadlineOf(cancellation),
    tiktok_cancel_id: cancellation.cancel_id ? String(cancellation.cancel_id) : null,
    ...(reason ? { buyer_cancel_reason: reason } : {}),
  };
}

/**
 * Brings orders.tiktok_cancel_* in line with TikTok's open buyer
 * cancellations for one store. Run after every order sync (tiktokSync.js),
 * because a cancellation request doesn't change the order's own status and
 * so can't ride on the order upsert.
 *
 * Sets the columns on every order with an open request and clears them on
 * every flagged order whose request is no longer open. Writes its own
 * sync_logs row (tiktok_cancel_sync); throws on any failure.
 */
export async function reconcileTikTokCancellations(store, { deadline = Infinity } = {}) {
  const logId = await logSyncStart(store.id, 'tiktok_cancel_sync');
  try {
    const ctx = await getTikTokContext(store, { deadline });
    const open = await fetchOpenCancellations(ctx, null, 'cancel_sync_search');

    const { data: flagged, error: flaggedError } = await supabaseAdmin
      .from('orders')
      .select('platform_order_id')
      .eq('store_id', store.id)
      .not('tiktok_cancel_state', 'is', null);
    if (flaggedError) throw new TikTokStepError('cancel_sync_read', `Failed to read flagged orders: ${flaggedError.message}`);

    let set = 0;
    const notInDb = [];
    for (const [orderId, cancellation] of open) {
      const { data, error } = await supabaseAdmin
        .from('orders')
        .update(cancelFieldsOf(cancellation))
        .eq('store_id', store.id)
        .eq('platform_order_id', orderId)
        .select('id');
      if (error) throw new TikTokStepError('cancel_sync_write', `Failed to flag order ${orderId}: ${error.message}`);
      if (!data || data.length === 0) notInDb.push(orderId);
      else set += 1;
    }

    const stale = (flagged ?? []).map((r) => r.platform_order_id).filter((id) => !open.has(String(id)));
    if (stale.length > 0) {
      const { data, error } = await supabaseAdmin
        .from('orders')
        .update(NO_CANCEL)
        .eq('store_id', store.id)
        .in('platform_order_id', stale)
        .select('id');
      if (error) throw new TikTokStepError('cancel_sync_write', `Failed to clear ${stale.length} resolved cancellation(s): ${error.message}`);
      if ((data?.length ?? 0) !== stale.length) {
        throw new TikTokStepError('cancel_sync_write', `Expected to clear ${stale.length} order(s), cleared ${data?.length ?? 0}`);
      }
    }

    // An open request on an order the DB doesn't hold yet is picked up on a
    // later run, once the order sync has written it — reported, not dropped.
    const summary = `Open buyer cancellations: ${open.size} (${set} flagged, ${stale.length} cleared${notInDb.length ? `, not in DB yet: ${notInDb.join(',')}` : ''})${rateLimitNote(ctx.rateLimit)}`;
    await logSyncComplete(logId, 'success', summary);
    console.log('[tiktok-fulfil]', summary);
    return { open: open.size, set, cleared: stale.length, notInDb };
  } catch (err) {
    console.error(`[tiktok-fulfil] cancel reconcile for store ${store.id} failed:`, err.message);
    await logSyncComplete(logId, 'error', `Cancel reconcile failed at ${err.step ?? 'unknown'}: ${err.message}`);
    throw err;
  }
}

const DECISION_NAMES = { accept: 'APPROVE_REQUEST_CANCEL', reject: 'REJECT_REQUEST_CANCEL' };

/**
 * TikTok's Get Decision Eligibility for one cancellation: whether approve /
 * reject are currently allowed and, for reject, the reason keys TikTok
 * accepts right now (SEA sellers must pick from this list since 2025-09-24;
 * the list changes, so it is never hard-coded). Verified live 2026-12-05.
 */
async function fetchDecisionEligibility(ctx, cancelId, step) {
  const body = await tiktokCall(ctx, 'GET', '/return_refund/202601/decision_eligibility', {
    query: { return_or_cancel_id: String(cancelId), check_decisions: Object.values(DECISION_NAMES).join(',') },
    step,
  });
  const decisions = body.data?.decisions;
  if (!Array.isArray(decisions) || decisions.length === 0) {
    throw new TikTokStepError(step, 'TikTok returned no decision eligibility for this cancellation', body);
  }
  const of = (name) => {
    const d = decisions.find((x) => x.decision === name);
    return d
      ? {
          eligible: d.eligible === true,
          reason: d.eligible ? null : `${d.ineligible_reason ?? 'not allowed'} (${d.ineligible_code ?? '?'})`,
          rejectReasons: (d.available_reject_reasons ?? []).map((r) => ({ name: r.name, text: r.text || r.name })),
        }
      : { eligible: false, reason: 'TikTok did not evaluate this decision', rejectReasons: [] };
  };
  return { approve: of(DECISION_NAMES.accept), reject: of(DECISION_NAMES.reject), body };
}

/**
 * What the seller may do about one order's buyer cancellation request —
 * read-only, for the Approve/Reject UI (the reject-reason picker in
 * particular). Throws when there is no request waiting for the seller.
 */
export async function getTikTokCancelOptions(store, orderId) {
  const ctx = await getTikTokContext(store, { deadline: Date.now() + 20_000 });
  const open = await fetchOpenCancellation(ctx, orderId, 'cancel_options_search');
  if (!open || cancelStateOf(open) !== 'awaiting_seller') {
    throw new TikTokStepError(
      'cancel_options_search',
      open
        ? 'This cancellation is already approved — TikTok is finishing it.'
        : 'No cancellation request is waiting for you on this order — refresh the order.'
    );
  }
  const { approve, reject } = await fetchDecisionEligibility(ctx, open.cancel_id, 'cancel_options_eligibility');
  return {
    cancelId: String(open.cancel_id),
    buyerReason: open.cancel_reason_text || open.cancel_reason || null,
    deadline: cancelDeadlineOf(open),
    approve: { eligible: approve.eligible, reason: approve.reason },
    reject: { eligible: reject.eligible, reason: reject.reason, reasons: reject.rejectReasons },
  };
}

// Search Cancellations statuses that confirm each decision on read-back.
// Approve: SUCCESS (approved, TikTok processing) or COMPLETE. Reject: the
// request closes as CANCEL — the same status a withdrawn request shows live.
const DECIDED_STATUSES = {
  accept: new Set(['CANCELLATION_REQUEST_SUCCESS', 'CANCELLATION_REQUEST_COMPLETE']),
  reject: new Set(['CANCELLATION_REQUEST_CANCEL']),
};

async function fetchCancellationById(ctx, cancelId, step) {
  const body = await tiktokCall(ctx, 'POST', '/return_refund/202309/cancellations/search', {
    query: { page_size: '10' },
    body: { cancel_ids: [String(cancelId)] },
    step,
  });
  return (body.data?.cancellations ?? []).find((c) => String(c.cancel_id) === String(cancelId)) ?? null;
}

/**
 * Approves or rejects the buyer's cancellation request on one order, then
 * reads it back. decision: 'accept' | 'reject'; reject needs rejectReason, a
 * `name` from getTikTokCancelOptions (checked against TikTok's current list
 * before writing).
 *
 * Returns { orderStatus, cancelState, alreadyResolved }.
 */
export async function decideTikTokBuyerCancel(store, orderId, decision, { rejectReason, comment } = {}, { sleep = defaultSleep } = {}) {
  const logId = await logSyncStart(store.id, 'tiktok_buyer_cancel');
  try {
    if (!DECISION_NAMES[decision]) throw new TikTokStepError('validate', `Unknown decision "${decision}"`);
    const ctx = await getTikTokContext(store, { deadline: Date.now() + 40_000 });

    // 1. Live pre-read: is there still a request waiting for the seller?
    const before = await fetchOpenCancellation(ctx, orderId, 'pre_decide_search');
    if (!before || cancelStateOf(before) !== 'awaiting_seller') {
      const order = await fetchOrderLive(ctx, orderId, 'pre_decide_order_read');
      const patch = {
        order_status: order.status ?? null,
        ...(before ? cancelFieldsOf(before) : NO_CANCEL),
        synced_at: new Date().toISOString(),
      };
      await updateOrderRow(store.id, orderId, patch, 'save_order');
      const summary = `Buyer cancel ${decision} ${orderId}: nothing waiting for the seller (order ${order.status}, cancellation ${before?.cancel_status ?? 'none open'}) — already resolved`;
      await logSyncComplete(logId, 'success', summary);
      return { orderStatus: order.status ?? null, cancelState: patch.tiktok_cancel_state, alreadyResolved: true };
    }
    const cancelId = String(before.cancel_id);

    // 2. Eligibility (and, for reject, the reason TikTok accepts right now).
    const eligibility = await fetchDecisionEligibility(ctx, cancelId, 'decision_eligibility');
    const allowed = decision === 'accept' ? eligibility.approve : eligibility.reject;
    if (!allowed.eligible) {
      throw new TikTokStepError('decision_eligibility', `TikTok won't allow this right now: ${allowed.reason}`, eligibility.body);
    }
    if (decision === 'reject') {
      if (!rejectReason) throw new TikTokStepError('validate', 'Choose a reason for rejecting the cancellation.');
      if (!allowed.rejectReasons.some((r) => r.name === rejectReason)) {
        throw new TikTokStepError(
          'validate',
          'That reject reason is no longer offered by TikTok for this order — reopen Reject and choose again.',
          { offered: allowed.rejectReasons.map((r) => r.name) }
        );
      }
    }

    // 3. Write, with one idempotency key across tiktokCall's throttle
    //    retries. Its verdict is recorded, never acted on by itself.
    let writeError = null;
    try {
      await tiktokCall(ctx, 'POST', `/return_refund/202309/cancellations/${encodeURIComponent(cancelId)}/${decision === 'accept' ? 'approve' : 'reject'}`, {
        query: { idempotency_key: crypto.randomUUID() },
        body:
          decision === 'reject'
            ? { reject_reason: rejectReason, ...(comment ? { comment: String(comment).slice(0, 500) } : {}) }
            : undefined,
        step: decision === 'accept' ? 'approve_cancel' : 'reject_cancel',
      });
    } catch (err) {
      if (!(err instanceof TikTokStepError)) throw err;
      writeError = err;
    }

    // 4. Read back the cancellation itself (polled briefly), then the order.
    let after = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (attempt > 0) await sleep(1500);
      after = await fetchCancellationById(ctx, cancelId, 'post_decide_read');
      if (after && DECIDED_STATUSES[decision].has(after.cancel_status)) break;
      if (writeError && after?.cancel_status === 'CANCELLATION_REQUEST_PENDING') break;
    }
    if (!after || !DECIDED_STATUSES[decision].has(after.cancel_status)) {
      throw new TikTokStepError(
        writeError?.step ?? 'post_decide_read',
        writeError
          ? writeError.message
          : `TikTok accepted the ${decision === 'accept' ? 'approval' : 'rejection'}, but the request still shows ${after?.cancel_status ?? 'nothing'} on read-back — check Seller Center before retrying.`,
        writeError?.tiktokResponse ?? { read_back: after }
      );
    }

    const order = await fetchOrderLive(ctx, orderId, 'post_decide_order_read');
    const cancelState = cancelStateOf(after);
    const patch = {
      order_status: order.status ?? null,
      ...(cancelState ? cancelFieldsOf(after) : NO_CANCEL),
      synced_at: new Date().toISOString(),
    };
    await updateOrderRow(store.id, orderId, patch, 'save_order');

    const summary = `Buyer cancel ${decision === 'accept' ? 'approved' : `rejected (${rejectReason})`} ${orderId}: cancellation ${after.cancel_status}, order ${order.status}${writeError ? ` (write reported "${writeError.message}" but read-back confirms)` : ''}${rateLimitNote(ctx.rateLimit)}`;
    await logSyncComplete(logId, 'success', summary);
    console.log('[tiktok-fulfil]', summary);
    return { orderStatus: order.status ?? null, cancelState, alreadyResolved: false };
  } catch (err) {
    console.error(`[tiktok-fulfil] buyer cancel ${decision} ${orderId} failed:`, err.message);
    await logSyncComplete(logId, 'error', `Buyer cancel ${decision} ${orderId} failed at ${err.step ?? 'unknown'}: ${err.message}`);
    throw err;
  }
}
