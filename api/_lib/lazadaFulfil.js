import { PDFDocument } from 'pdf-lib';
import { LAZADA_APP_KEY, generateSign, getValidLazadaToken } from './lazada.js';
import { trimJntPdf, isJntCourier } from './jntLabel.js';
import { supabaseAdmin } from './supabaseAdmin.js';
import { COUNTRY_GATEWAYS, loadShopCredentials, collapseStatuses, lazadaCancelFields } from './lazadaSync.js';
import { logSyncStart, logSyncComplete } from './shopeeSync.js';
import { retryOnRateLimit, rateLimitFailureNote, rateLimitSuccessNote } from './lazadaRateLimit.js';

// Lazada fulfilment writes (pack, ready-to-ship, buyer-cancel decisions) and
// the label fetch, dispatched from api/lazada.js's ?action= branches. A _lib
// module rather than new serverless functions: the project is at the Hobby
// plan's 12-function cap.
//
// Endpoint names, parameters and response shapes come from Lazada's own API
// spec (open.lazada.com's getApi JSON) and, where a call is read-only, a live
// call on a connected shop (2026-12-05). The rules every write here follows:
//
//   1. Never trust `code: "0"`. Lazada wraps the real outcome in
//      `result.success` and, per item/package, `item_err_code` ("0" = ok).
//      Observed live: a non-existent package came back with top-level
//      code "0" and result.success false / error_code 30012.
//   2. Success with empty data is a failure (a missing item in the result
//      list counts as not done).
//   3. Read back. Whatever the write said, the outcome reported to the seller
//      and written to `orders` comes from a fresh /orders/items/get read.
//   4. Every action writes a sync_logs row, started -> success|error.

/* ------------------------------- Errors -------------------------------- */

/**
 * A failure at a named step, carrying Lazada's full response when there is
 * one — the HTTP layer returns both to the client, same convention as
 * shopeeShip.js's ShopeeStepError.
 */
export class LazadaStepError extends Error {
  constructor(step, message, lazadaResponse = null) {
    super(message);
    this.name = 'LazadaStepError';
    this.step = step;
    this.lazadaResponse = lazadaResponse;
  }
}

/* ------------------------------- Context ------------------------------- */

/**
 * Everything a signed call needs for one `stores` row of platform 'lazada'.
 * getValidLazadaToken refreshes the access token when it is within 24h of
 * expiry — this module must therefore only ever run server-side (Vercel), never
 * from a local script: Lazada rotates the refresh token on use, so a refresh
 * from anywhere else would strand production's stored token.
 *
 * `rateLimit` bounds and counts ApiCallLimit retries for every lazadaCall made
 * with this context (deadline: never wait past it; retries: for the summary).
 */
export async function getLazadaContext(store, { deadline = Infinity } = {}) {
  const { sellerId, country } = await loadShopCredentials(store);
  const host = COUNTRY_GATEWAYS[country];
  if (!host) {
    throw new LazadaStepError('context', `No Lazada API gateway known for country "${country}" (seller ${sellerId})`);
  }
  const accessToken = await getValidLazadaToken(sellerId);
  return { store, sellerId, country, host, accessToken, rateLimit: { deadline, retries: 0 } };
}

/* ------------------------------- Requests ------------------------------ */

/**
 * Signs and sends one Lazada call. GET puts everything on the query string;
 * POST sends the same signed parameter set as a form body (confirmed live for
 * /order/package/document/get and /order/shipment/providers/get).
 *
 * Throws LazadaStepError on a network error, a non-JSON body, a non-2xx, or a
 * top-level code other than "0". A top-level "0" is NOT success on its own —
 * callers that write must still check result.success via requireResult().
 */
export async function lazadaCall(ctx, path, params, { method = 'GET', step }) {
  // ApiCallLimit is refused at Lazada's gateway before the API runs, so even a
  // write is safe to resend (lazadaRateLimit.js); each attempt is re-signed
  // with a fresh timestamp. Network errors and non-JSON bodies still throw at
  // once — those may have reached the API, so they are never resent here.
  const { response, body, rateLimitRetries } = await retryOnRateLimit(
    async () => {
      const signedParams = {
        app_key: LAZADA_APP_KEY,
        access_token: ctx.accessToken,
        sign_method: 'sha256',
        timestamp: String(Date.now()),
        ...params,
      };
      const sign = generateSign(path, signedParams);
      const query = new URLSearchParams({ ...signedParams, sign }).toString();

      let res;
      let text;
      try {
        res =
          method === 'GET'
            ? await fetch(`${ctx.host}${path}?${query}`)
            : await fetch(`${ctx.host}${path}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: query,
              });
        text = await res.text();
      } catch (err) {
        throw new LazadaStepError(step, `Network error calling Lazada ${path}: ${err.message}`);
      }

      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new LazadaStepError(step, `Lazada ${path} returned a non-JSON body (HTTP ${res.status})`, {
          _unparsed_body: text.slice(0, 500),
        });
      }

      console.log(`[lazada-fulfil] ${step} ${path} HTTP ${res.status}:`, JSON.stringify(parsed));
      return { response: res, body: parsed };
    },
    { label: `${step} ${path}`, deadline: ctx.rateLimit?.deadline, stats: ctx.rateLimit }
  );

  if (!response.ok || body.code !== '0') {
    throw new LazadaStepError(
      step,
      `Lazada ${path} failed (code=${body.code ?? 'none'}, message=${body.message ?? 'none'}, request_id=${body.request_id ?? 'none'})${rateLimitFailureNote(body, rateLimitRetries)}`,
      body
    );
  }

  return body;
}

/**
 * For the fulfilment-API family, which nests its real outcome in
 * `result: { success, data, error_code, error_msg }`. Returns result.data, or
 * throws when success isn't exactly true or data is missing.
 */
export function requireResult(body, step) {
  const result = body?.result;
  if (!result || result.success !== true) {
    throw new LazadaStepError(
      step,
      `Lazada reported failure at ${step}: ${result?.error_code ?? 'no error_code'} ${result?.error_msg ?? ''}`.trim(),
      body
    );
  }
  if (!result.data || typeof result.data !== 'object') {
    throw new LazadaStepError(step, `Lazada reported success at ${step} but returned no data`, body);
  }
  return result.data;
}

/* ------------------------------ Item reads ----------------------------- */

/**
 * Fresh per-item state for up to 50 orders from /orders/items/get. Returns a
 * Map keyed by String(order_id). The source of truth for every read-back in
 * this file — never the orders table, which is only as fresh as the last sync.
 *
 * An order missing from the response is absent from the Map; callers treat
 * that as "could not verify", never as "nothing to do".
 */
export async function fetchItemsLive(ctx, orderIds, step = 'get_order_items') {
  const body = await lazadaCall(
    ctx,
    '/orders/items/get',
    { order_ids: JSON.stringify(orderIds.map(Number)) },
    { step }
  );
  const byOrderId = new Map();
  for (const entry of Array.isArray(body.data) ? body.data : []) {
    byOrderId.set(String(entry.order_id), entry.order_items ?? []);
  }
  return byOrderId;
}

/** De-duplicated item statuses collapsed exactly the way the sync does it. */
export function collapseItemStatus(items, orderId) {
  const statuses = [...new Set(items.map((i) => i.status).filter((s) => typeof s === 'string' && s))];
  return collapseStatuses(statuses, orderId);
}

// True while a buyer's cancellation is open on Lazada's side — either waiting
// for the seller (need_cancel_confirm) or approved and still being processed
// (is_cancel_pending). No fulfilment write should touch the order then.
export function hasOpenCancellation(items) {
  return items.some(
    (i) => i.need_cancel_confirm === true || i.is_cancel_pending === true || i.is_cancel_pending === 'true'
  );
}

// The packages an order's items currently sit in, in first-seen order.
export function packageIdsOf(items) {
  return [...new Set(items.map((i) => i.package_id).filter(Boolean))];
}

/* ------------------------------ DB writes ------------------------------ */

/**
 * Updates the one `orders` row for this order and REQUIRES that exactly one
 * row changed. A zero-row update (wrong store, order not synced yet) is an
 * error, not a quiet no-op.
 */
export async function updateOrderRow(storeId, orderSn, patch, step) {
  const { data, error } = await supabaseAdmin
    .from('orders')
    .update(patch)
    .eq('store_id', storeId)
    .eq('platform_order_id', String(orderSn))
    .select('id');

  if (error) {
    throw new LazadaStepError(step, `Failed to update order ${orderSn} in Supabase: ${error.message}`);
  }
  if (!data || data.length !== 1) {
    throw new LazadaStepError(step, `Expected to update 1 orders row for ${orderSn}, updated ${data?.length ?? 0}`);
  }
}

// Columns the read-back refreshes after any fulfilment write, so the app
// shows Lazada's state immediately rather than at the next sync.
function rowPatchFromItems(items, orderId) {
  const first = items.find((i) => i.package_id) ?? items[0] ?? {};
  return {
    order_status: collapseItemStatus(items, orderId),
    tracking_number: first.tracking_code || null,
    package_number: first.package_id || null,
    courier_name: first.shipment_provider || null,
    // Same cancellation columns the sync writes, from the same read.
    ...lazadaCancelFields({ order_id: orderId }, items),
    synced_at: new Date().toISOString(),
  };
}

/* --------------------------------- Pack -------------------------------- */

// Only these item statuses may go to /order/fulfill/pack (Lazada's Order
// Status Flow doc).
const PACKABLE_ITEM_STATUSES = new Set(['pending', 'repacked']);

// Statuses that mean an item has been packed (or gone further). Used by the
// read-back to decide whether a pack actually took.
const PACKED_OR_LATER = new Set(['packed', 'ready_to_ship', 'shipped', 'delivered', 'confirmed']);

/**
 * Asks Lazada how this order must be packed. For a local (TFS) shop Lazada
 * allocates the courier itself (platform_default 1, observed live), so the
 * only value needed is shipping_allocate_type. Anything that would need the
 * seller to pick a transferring warehouse is refused rather than guessed.
 */
async function resolveShippingAllocateType(ctx, orderId, itemIds) {
  const body = await lazadaCall(
    ctx,
    '/order/shipment/providers/get',
    {
      getShipmentProvidersReq: JSON.stringify({
        orders: [{ order_id: Number(orderId), order_item_ids: itemIds.map(Number) }],
      }),
    },
    { method: 'POST', step: 'get_shipment_provider' }
  );
  const data = requireResult(body, 'get_shipment_provider');

  if (Number(data.platform_default) !== 1) {
    throw new LazadaStepError(
      'get_shipment_provider',
      'Lazada wants a transferring warehouse chosen for this order (platform_default != 1). Pack it in Lazada Seller Center.',
      body
    );
  }
  if (!data.shipping_allocate_type) {
    throw new LazadaStepError('get_shipment_provider', 'Lazada returned no shipping_allocate_type', body);
  }
  return data.shipping_allocate_type;
}

/**
 * Packs one Lazada order (every pending/repacked item in it), then reads the
 * order back to decide what happened.
 *
 * Returns { orderStatus, packageIds, trackingNumber, courier, packedItemCount }.
 * Throws LazadaStepError on any failure, including a pack that Lazada said
 * succeeded but the read-back cannot confirm.
 */
export async function packLazadaOrder(store, orderSn) {
  const logId = await logSyncStart(store.id, 'lazada_manual_pack');
  try {
    const ctx = await getLazadaContext(store);

    // 1. Live pre-read: which items are packable right now. Lazada's own
    //    fulfilment guide says to call GetOrderItems before packing.
    const before = (await fetchItemsLive(ctx, [orderSn], 'pre_pack_read')).get(String(orderSn));
    if (!before || before.length === 0) {
      throw new LazadaStepError('pre_pack_read', `Lazada returned no items for order ${orderSn}`);
    }
    if (hasOpenCancellation(before)) {
      throw new LazadaStepError(
        'pre_pack_read',
        'The buyer has asked to cancel this order — answer the request (or wait for Lazada to finish the cancellation) before packing.'
      );
    }

    const packable = before.filter((i) => PACKABLE_ITEM_STATUSES.has(i.status));
    if (packable.length === 0) {
      const statuses = [...new Set(before.map((i) => i.status))].join(', ');
      throw new LazadaStepError('pre_pack_read', `Nothing to pack — the order's items are ${statuses} on Lazada.`);
    }
    const itemIds = packable.map((i) => Number(i.order_item_id));

    // 2. Pack.
    const allocateType = await resolveShippingAllocateType(ctx, orderSn, itemIds);

    // The write's own verdict is recorded but never acted on by itself —
    // step 3's read-back decides. A thrown write is kept, not rethrown, so a
    // pack that actually took on Lazada's side is still recognised.
    let packError = null;
    let itemResults = [];
    try {
      const body = await lazadaCall(
        ctx,
        '/order/fulfill/pack',
        {
          packReq: JSON.stringify({
            pack_order_list: [{ order_id: Number(orderSn), order_item_list: itemIds }],
            delivery_type: 'dropship',
            shipping_allocate_type: allocateType,
          }),
        },
        { method: 'POST', step: 'pack' }
      );
      const data = requireResult(body, 'pack');
      itemResults = (data.pack_order_list ?? []).flatMap((o) => o.order_item_list ?? []);

      const byId = new Map(itemResults.map((r) => [String(r.order_item_id), r]));
      const bad = itemIds
        .map((id) => byId.get(String(id)) ?? { order_item_id: id, item_err_code: 'missing', msg: 'not in pack response' })
        .filter((r) => String(r.item_err_code) !== '0');
      if (bad.length > 0) {
        packError = new LazadaStepError(
          'pack',
          `Lazada did not pack ${bad.length} of ${itemIds.length} item(s): ${bad.map((r) => `${r.order_item_id} ${r.item_err_code} ${r.msg ?? ''}`.trim()).join('; ')}`,
          body
        );
      }
    } catch (err) {
      if (!(err instanceof LazadaStepError)) throw err;
      packError = err;
    }

    // 3. Read back.
    const after = (await fetchItemsLive(ctx, [orderSn], 'post_pack_read')).get(String(orderSn));
    if (!after || after.length === 0) {
      throw new LazadaStepError(
        'post_pack_read',
        `Could not read order ${orderSn} back from Lazada after packing — check Seller Center before retrying.${packError ? ` Pack call said: ${packError.message}` : ''}`,
        packError?.lazadaResponse ?? null
      );
    }
    const afterById = new Map(after.map((i) => [String(i.order_item_id), i]));
    const unconfirmed = itemIds.filter((id) => {
      const item = afterById.get(String(id));
      return !item || !PACKED_OR_LATER.has(item.status) || !item.package_id || !item.tracking_code;
    });

    if (unconfirmed.length > 0) {
      throw new LazadaStepError(
        packError?.step ?? 'post_pack_read',
        packError
          ? packError.message
          : `Lazada accepted the pack, but ${unconfirmed.length} item(s) still show no package/tracking number on read-back.`,
        packError?.lazadaResponse ?? { read_back: after }
      );
    }

    // 4. Persist what the read-back shows.
    const patch = {
      ...rowPatchFromItems(after, orderSn),
      packed_at: new Date().toISOString(),
      packed_by: 'manual',
    };
    await updateOrderRow(store.id, orderSn, patch, 'save_order');

    const packageIds = packageIdsOf(after);
    const summary = `Packed ${orderSn}: ${itemIds.length} item(s) -> ${patch.order_status}, package ${packageIds.join(',')}, tracking ${patch.tracking_number}${packError ? ` (pack call reported "${packError.message}" but read-back confirms packed)` : ''}${rateLimitSuccessNote(ctx.rateLimit)}`;
    await logSyncComplete(logId, 'success', summary);
    console.log('[lazada-fulfil]', summary);

    return {
      orderStatus: patch.order_status,
      packageIds,
      trackingNumber: patch.tracking_number,
      courier: patch.courier_name,
      packedItemCount: itemIds.length,
    };
  } catch (err) {
    console.error(`[lazada-fulfil] pack ${orderSn} failed:`, err.message);
    await logSyncComplete(logId, 'error', `Pack ${orderSn} failed at ${err.step ?? 'unknown'}: ${err.message}`);
    throw err;
  }
}

/* ------------------------------- Labels -------------------------------- */

// /order/package/document/get takes at most 20 packages per call.
const LABEL_BATCH_SIZE = 20;
// /orders/items/get takes at most 50 order ids per call.
const ITEMS_BATCH_SIZE = 50;

// Item statuses that can carry a printable label: anything from packed
// onward that still has a package. Reprints of shipped/delivered labels were
// confirmed live.
const LABEL_ITEM_STATUSES = new Set(['packed', 'ready_to_ship', 'shipped', 'delivered', 'confirmed']);

function chunk(array, size) {
  const out = [];
  for (let i = 0; i < array.length; i += size) out.push(array.slice(i, i + size));
  return out;
}

/**
 * One label call for up to 20 packages, returning the PDF bytes.
 *
 * Confirmed live: with doc_type PDF, result.data.file is base64 of an HTML
 * <iframe> wrapper, NOT the PDF. The PDF itself is behind result.data.pdf_url,
 * a signed URL on sellercenter.lazada.com.my that a plain GET downloads
 * (HTTP 200, application/pdf, no cookie needed) and that expires in about two
 * weeks — so it is fetched here, server-side, and never handed to the client.
 *
 * Verified before returning: the bytes start with %PDF-, pdf-lib can parse
 * them, and the page count is at least the number of packages asked for
 * (Lazada returns one A6 page per package). A shorter document means a label
 * is missing, and the batch is treated as failed rather than partly printed.
 */
async function fetchLabelPdf(ctx, packageIds) {
  const body = await lazadaCall(
    ctx,
    '/order/package/document/get',
    {
      getDocumentReq: JSON.stringify({
        doc_type: 'PDF',
        packages: packageIds.map((package_id) => ({ package_id })),
      }),
    },
    { method: 'POST', step: 'get_label' }
  );
  const data = requireResult(body, 'get_label');

  if (!data.pdf_url) {
    throw new LazadaStepError('get_label', 'Lazada reported success but returned no pdf_url', body);
  }

  const url = String(data.pdf_url).replace(/&amp;/g, '&');
  let response;
  let buffer;
  try {
    response = await fetch(url);
    buffer = Buffer.from(await response.arrayBuffer());
  } catch (err) {
    throw new LazadaStepError('download_label', `Failed to download the label PDF: ${err.message}`);
  }

  if (!response.ok || buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new LazadaStepError(
      'download_label',
      `Label download was not a PDF (HTTP ${response.status}, content-type ${response.headers.get('content-type')}, ${buffer.length} bytes)`
    );
  }

  let pageCount;
  try {
    pageCount = (await PDFDocument.load(buffer, { ignoreEncryption: true })).getPageCount();
  } catch (err) {
    throw new LazadaStepError('download_label', `Label PDF could not be parsed: ${err.message}`);
  }
  if (pageCount < packageIds.length) {
    throw new LazadaStepError(
      'download_label',
      `Label PDF has ${pageCount} page(s) for ${packageIds.length} package(s) — a label is missing`
    );
  }

  console.log(`[lazada-fulfil] label ok: ${packageIds.length} package(s), ${pageCount} page(s), ${buffer.length} bytes`);
  return buffer;
}

/**
 * Labels for a list of one store's orders, ready to send to the device.
 *
 * Package ids come from a live item read, not from orders.package_number,
 * so a repacked parcel can never print its old label and a multi-package order
 * prints every package. Lazada lets couriers mix in one document (a LEX + J&T
 * batch came back as one PDF live), so the only split is the 20-package
 * limit. A failed batch is retried one package at a time, so one bad
 * package doesn't block the rest.
 *
 * An order counts as printed only when EVERY one of its packages printed.
 *
 * Returns { pdfs: Buffer[] (in order), printedOrderSns, failed, skipped },
 * where failed/skipped are [{ order_sn, reason }] — the shape the client's
 * describeFailedOrders() reads. Never marks anything printed: that stays
 * with confirm-awb-printed, after the PDF reaches the device.
 */
export async function fetchLazadaLabels(store, orderSns, { deadline = Infinity } = {}) {
  const logId = await logSyncStart(store.id, 'lazada_print_awb');
  try {
    const ctx = await getLazadaContext(store, { deadline });

    // 1. Live item read -> packages per order.
    const itemsByOrder = new Map();
    for (const batch of chunk(orderSns.map(String), ITEMS_BATCH_SIZE)) {
      const got = await fetchItemsLive(ctx, batch, 'label_read_items');
      for (const [id, items] of got) itemsByOrder.set(id, items);
    }

    const skipped = [];
    const packagesByOrder = new Map();
    // Packages whose shipment_provider is J&T: fetched one at a time so their
    // PDF maps 1:1 to the package and page 1 can be kept.
    const jntPackages = new Set();
    for (const sn of orderSns.map(String)) {
      const items = itemsByOrder.get(sn);
      if (!items || items.length === 0) {
        skipped.push({ order_sn: sn, reason: 'Lazada returned no items for this order' });
        continue;
      }
      if (hasOpenCancellation(items)) {
        skipped.push({ order_sn: sn, reason: 'Buyer cancellation is open on this order — not printing a label' });
        continue;
      }
      const packages = packageIdsOf(items.filter((i) => LABEL_ITEM_STATUSES.has(i.status)));
      if (packages.length === 0) {
        const statuses = [...new Set(items.map((i) => i.status))].join(', ');
        skipped.push({ order_sn: sn, reason: `No label yet — order is ${statuses} on Lazada (pack it first)` });
        continue;
      }
      packagesByOrder.set(sn, packages);
      for (const item of items) {
        if (item.package_id && isJntCourier(item.shipment_provider)) jntPackages.add(item.package_id);
      }
    }

    // 2. Labels, 20 packages at a time, in the caller's order.
    const allPackages = [...packagesByOrder.values()].flat();
    const printedPackages = new Set();
    const packageErrors = new Map();
    // Each entry remembers which packages it covers, so a single-package PDF
    // can be dropped below if its order did not fully print.
    const pieces = [];
    const trimBatch = (pdf, batch) => (batch.length === 1 && jntPackages.has(batch[0]) ? trimJntPdf(pdf, 'J&T') : pdf);

    // Same order as before, but each J&T package becomes its own batch of one
    // (a mixed PDF gives no page-to-package mapping to trim against).
    const batches = [];
    let run = [];
    for (const p of allPackages) {
      if (jntPackages.has(p)) {
        batches.push(...chunk(run, LABEL_BATCH_SIZE), [p]);
        run = [];
      } else {
        run.push(p);
      }
    }
    batches.push(...chunk(run, LABEL_BATCH_SIZE));

    for (const batch of batches) {
      if (Date.now() >= deadline) {
        for (const p of batch) packageErrors.set(p, 'Ran out of time this run — print again to continue');
        continue;
      }
      try {
        pieces.push({ pdf: await trimBatch(await fetchLabelPdf(ctx, batch), batch), packages: batch });
        batch.forEach((p) => printedPackages.add(p));
      } catch (err) {
        if (batch.length === 1) {
          packageErrors.set(batch[0], err.message);
          continue;
        }
        console.error(`[lazada-fulfil] label batch of ${batch.length} failed (${err.message}); retrying one package at a time`);
        for (const p of batch) {
          try {
            pieces.push({ pdf: await trimBatch(await fetchLabelPdf(ctx, [p]), [p]), packages: [p] });
            printedPackages.add(p);
          } catch (single) {
            packageErrors.set(p, single.message);
          }
        }
      }
    }

    // 3. Order-level outcome.
    const printedOrderSns = [];
    const failed = [];
    for (const [sn, packages] of packagesByOrder) {
      const missing = packages.filter((p) => !printedPackages.has(p));
      if (missing.length === 0) printedOrderSns.push(sn);
      else failed.push({ order_sn: sn, reason: missing.map((p) => `${p}: ${packageErrors.get(p) ?? 'not printed'}`).join('; ') });
    }

    // A partly printed multi-package order is reported failed and stays
    // unprinted, so its surviving labels must not go out either — otherwise
    // half an order gets a label nobody records. Only per-package fallback
    // PDFs can be partial (a multi-package PDF only exists when its whole
    // batch succeeded), so dropping is per piece.
    const failedOrderPackages = new Set(
      failed.flatMap((f) => packagesByOrder.get(f.order_sn) ?? [])
    );
    const pdfs = pieces
      .filter((piece) => !piece.packages.some((p) => failedOrderPackages.has(p)))
      .map((piece) => piece.pdf);

    const summary = `Labels: ${printedOrderSns.length}/${orderSns.length} order(s) printed (${printedPackages.size} package(s), ${pdfs.length} PDF(s)), ${failed.length} failed, ${skipped.length} skipped${rateLimitSuccessNote(ctx.rateLimit)}`;
    await logSyncComplete(
      logId,
      printedOrderSns.length > 0 ? 'success' : 'error',
      `${summary}${failed.length ? ` | failed: ${failed.map((f) => `${f.order_sn} ${f.reason}`).join(' / ')}` : ''}${skipped.length ? ` | skipped: ${skipped.map((s) => `${s.order_sn} ${s.reason}`).join(' / ')}` : ''}`.slice(0, 4000)
    );
    console.log('[lazada-fulfil]', summary);

    return { pdfs, printedOrderSns, failed, skipped };
  } catch (err) {
    console.error(`[lazada-fulfil] labels for store ${store.id} failed:`, err.message);
    await logSyncComplete(logId, 'error', `Labels failed at ${err.step ?? 'unknown'}: ${err.message}`);
    throw err;
  }
}

/* ---------------------------- Ready to Ship ---------------------------- */

// Statuses at or past ready_to_ship. Used by the RTS read-back.
const RTS_OR_LATER = new Set(['ready_to_ship', 'shipped', 'delivered', 'confirmed']);

/**
 * Marks every `packed` package of one order Ready to Ship
 * (/order/package/rts, which only accepts packed items), then reads the order
 * back to decide what happened — same structure and rules as packLazadaOrder.
 *
 * Returns { orderStatus, packageIds }. Throws LazadaStepError otherwise.
 */
export async function readyToShipLazadaOrder(store, orderSn) {
  const logId = await logSyncStart(store.id, 'lazada_ready_to_ship');
  try {
    const ctx = await getLazadaContext(store);

    const before = (await fetchItemsLive(ctx, [orderSn], 'pre_rts_read')).get(String(orderSn));
    if (!before || before.length === 0) {
      throw new LazadaStepError('pre_rts_read', `Lazada returned no items for order ${orderSn}`);
    }
    if (hasOpenCancellation(before)) {
      throw new LazadaStepError(
        'pre_rts_read',
        'The buyer has asked to cancel this order — answer the request (or wait for Lazada to finish the cancellation) first.'
      );
    }

    const packageIds = packageIdsOf(before.filter((i) => i.status === 'packed'));
    if (packageIds.length === 0) {
      const statuses = [...new Set(before.map((i) => i.status))].join(', ');
      throw new LazadaStepError(
        'pre_rts_read',
        `Nothing to mark Ready to Ship — the order's items are ${statuses} on Lazada (only packed items can be).`
      );
    }

    let rtsError = null;
    try {
      const body = await lazadaCall(
        ctx,
        '/order/package/rts',
        { readyToShipReq: JSON.stringify({ packages: packageIds.map((package_id) => ({ package_id })) }) },
        { method: 'POST', step: 'ready_to_ship' }
      );
      const data = requireResult(body, 'ready_to_ship');
      const byId = new Map((data.packages ?? []).map((p) => [String(p.package_id), p]));
      const bad = packageIds
        .map((id) => byId.get(id) ?? { package_id: id, item_err_code: 'missing', msg: 'not in RTS response' })
        .filter((p) => String(p.item_err_code) !== '0');
      if (bad.length > 0) {
        rtsError = new LazadaStepError(
          'ready_to_ship',
          `Lazada did not mark ${bad.length} of ${packageIds.length} package(s) Ready to Ship: ${bad.map((p) => `${p.package_id} ${p.item_err_code} ${p.msg ?? ''}`.trim()).join('; ')}`,
          body
        );
      }
    } catch (err) {
      if (!(err instanceof LazadaStepError)) throw err;
      rtsError = err;
    }

    const after = (await fetchItemsLive(ctx, [orderSn], 'post_rts_read')).get(String(orderSn));
    if (!after || after.length === 0) {
      throw new LazadaStepError(
        'post_rts_read',
        `Could not read order ${orderSn} back from Lazada after Ready to Ship — check Seller Center before retrying.${rtsError ? ` RTS call said: ${rtsError.message}` : ''}`,
        rtsError?.lazadaResponse ?? null
      );
    }

    const notReady = packageIds.filter((pkg) => {
      const items = after.filter((i) => i.package_id === pkg);
      return items.length === 0 || items.some((i) => !RTS_OR_LATER.has(i.status));
    });
    if (notReady.length > 0) {
      throw new LazadaStepError(
        rtsError?.step ?? 'post_rts_read',
        rtsError
          ? rtsError.message
          : `Lazada accepted Ready to Ship, but package(s) ${notReady.join(', ')} still show as not ready on read-back.`,
        rtsError?.lazadaResponse ?? { read_back: after }
      );
    }

    const patch = rowPatchFromItems(after, orderSn);
    await updateOrderRow(store.id, orderSn, patch, 'save_order');

    const summary = `Ready to Ship ${orderSn}: package(s) ${packageIds.join(',')} -> ${patch.order_status}${rtsError ? ` (RTS call reported "${rtsError.message}" but read-back confirms)` : ''}${rateLimitSuccessNote(ctx.rateLimit)}`;
    await logSyncComplete(logId, 'success', summary);
    console.log('[lazada-fulfil]', summary);

    return { orderStatus: patch.order_status, packageIds };
  } catch (err) {
    console.error(`[lazada-fulfil] ready-to-ship ${orderSn} failed:`, err.message);
    await logSyncComplete(logId, 'error', `Ready to Ship ${orderSn} failed at ${err.step ?? 'unknown'}: ${err.message}`);
    throw err;
  }
}

/* --------------------------- Buyer cancellation --------------------------- */

/**
 * Approves or rejects a buyer's cancellation request
 * (/order/reverse/cancel/seller/decide), then reads the order back.
 *
 * The decide API is in Lazada's Return & Refund family. It has no
 * result.success wrapper: its spec returns `data: null` with the top-level
 * code. So the top-level code is the only write signal, and the read-back is
 * what proves anything happened:
 *   accept -> the request is gone (need_cancel_confirm false) and the items are
 *             canceled or is_cancel_pending (Lazada finishing it)
 *   reject -> the request is gone and nothing is canceled
 *
 * If the request had already gone away before the call (buyer withdrew, or
 * Lazada auto-cancelled at cancel_trigger_time), that is reported as
 * alreadyResolved with the order's real state — same as Shopee's flow.
 *
 * reason_code is optional in the spec and is not sent. If Lazada turns out to
 * require it for a reject, the failure surfaces with Lazada's own message.
 *
 * Returns { orderStatus, cancelState, alreadyResolved }.
 */
export async function decideLazadaBuyerCancel(store, orderSn, decision) {
  if (decision !== 'accept' && decision !== 'reject') {
    throw new LazadaStepError('validate', `decision must be accept or reject, got ${decision}`);
  }
  const agree = decision === 'accept';
  const logId = await logSyncStart(store.id, 'lazada_buyer_cancellation');

  try {
    const ctx = await getLazadaContext(store);

    const before = (await fetchItemsLive(ctx, [orderSn], 'pre_decide_read')).get(String(orderSn));
    if (!before || before.length === 0) {
      throw new LazadaStepError('pre_decide_read', `Lazada returned no items for order ${orderSn}`);
    }

    const awaiting = before.filter((i) => i.need_cancel_confirm === true);
    if (awaiting.length === 0) {
      // Nothing to decide any more. Record the real state and say so.
      const patch = rowPatchFromItems(before, orderSn);
      await updateOrderRow(store.id, orderSn, patch, 'save_order');
      const summary = `${decision} ${orderSn}: no open request on Lazada (already resolved) -> ${patch.order_status}, cancel_state=${patch.lazada_cancel_state}${rateLimitSuccessNote(ctx.rateLimit)}`;
      await logSyncComplete(logId, 'success', summary);
      return { orderStatus: patch.order_status, cancelState: patch.lazada_cancel_state, alreadyResolved: true };
    }

    const reverseOrderIds = [...new Set(awaiting.map((i) => i.reverse_order_id).filter(Boolean).map(String))];
    if (reverseOrderIds.length === 0) {
      throw new LazadaStepError(
        'pre_decide_read',
        'Lazada flags a cancellation request on this order but gives no reverse_order_id to answer it with — decide it in Seller Center.',
        { items: before }
      );
    }

    // One decide per reverse order. As with pack, a thrown write is kept and
    // the read-back decides.
    const decideErrors = [];
    for (const reverseOrderId of reverseOrderIds) {
      try {
        await lazadaCall(
          ctx,
          '/order/reverse/cancel/seller/decide',
          { reverse_order_id: reverseOrderId, agree_cancel: agree ? 'true' : 'false' },
          { step: 'decide_buyer_cancel' }
        );
      } catch (err) {
        if (!(err instanceof LazadaStepError)) throw err;
        decideErrors.push(err);
      }
    }

    const after = (await fetchItemsLive(ctx, [orderSn], 'post_decide_read')).get(String(orderSn));
    if (!after || after.length === 0) {
      throw new LazadaStepError(
        'post_decide_read',
        `Could not read order ${orderSn} back from Lazada after the decision — check Seller Center.${decideErrors.length ? ` Decide call said: ${decideErrors.map((e) => e.message).join('; ')}` : ''}`,
        decideErrors[0]?.lazadaResponse ?? null
      );
    }

    // Judged on the items that HAD the request: a buyer can cancel part of
    // a multi-item order, and the other items legitimately stay live.
    const requestedIds = new Set(awaiting.map((i) => String(i.order_item_id)));
    const requestedAfter = after.filter((i) => requestedIds.has(String(i.order_item_id)));
    const isCancelling = (i) => i.status === 'canceled' || i.is_cancel_pending === true || i.is_cancel_pending === 'true';

    const stillAwaiting = after.some((i) => i.need_cancel_confirm === true);
    const applied =
      !stillAwaiting &&
      requestedAfter.length === requestedIds.size &&
      (agree ? requestedAfter.every(isCancelling) : !requestedAfter.some(isCancelling));
    if (!applied) {
      const reason = decideErrors.length
        ? decideErrors.map((e) => e.message).join('; ')
        : stillAwaiting
          ? 'Lazada still shows the request as waiting for you.'
          : `Read-back does not match the ${decision}: item statuses ${[...new Set(after.map((i) => i.status))].join(', ')}.`;
      // Save the real state, even though the decision failed.
      await updateOrderRow(store.id, orderSn, rowPatchFromItems(after, orderSn), 'save_order').catch((e) =>
        console.error('[lazada-fulfil] could not save read-back after failed decision', e.message)
      );
      throw new LazadaStepError(
        decideErrors[0]?.step ?? 'post_decide_read',
        reason,
        decideErrors[0]?.lazadaResponse ?? { read_back: after }
      );
    }

    const patch = rowPatchFromItems(after, orderSn);
    await updateOrderRow(store.id, orderSn, patch, 'save_order');

    const summary = `${decision} ${orderSn} (reverse ${reverseOrderIds.join(',')}) -> ${patch.order_status}, cancel_state=${patch.lazada_cancel_state}${decideErrors.length ? ` (decide call reported "${decideErrors.map((e) => e.message).join('; ')}" but read-back confirms)` : ''}${rateLimitSuccessNote(ctx.rateLimit)}`;
    await logSyncComplete(logId, 'success', summary);
    console.log('[lazada-fulfil]', summary);

    return { orderStatus: patch.order_status, cancelState: patch.lazada_cancel_state, alreadyResolved: false };
  } catch (err) {
    console.error(`[lazada-fulfil] buyer-cancel ${decision} ${orderSn} failed:`, err.message);
    await logSyncComplete(logId, 'error', `${decision} ${orderSn} failed at ${err.step ?? 'unknown'}: ${err.message}`);
    throw err;
  }
}
