import { LAZADA_APP_KEY, generateSign, getValidLazadaToken } from './lazada.js';
import { supabaseAdmin } from './supabaseAdmin.js';
import { COUNTRY_GATEWAYS, loadShopCredentials, collapseStatuses } from './lazadaSync.js';
import { logSyncStart, logSyncComplete } from './shopeeSync.js';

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
 */
export async function getLazadaContext(store) {
  const { sellerId, country } = await loadShopCredentials(store);
  const host = COUNTRY_GATEWAYS[country];
  if (!host) {
    throw new LazadaStepError('context', `No Lazada API gateway known for country "${country}" (seller ${sellerId})`);
  }
  const accessToken = await getValidLazadaToken(sellerId);
  return { store, sellerId, country, host, accessToken };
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
  const signedParams = {
    app_key: LAZADA_APP_KEY,
    access_token: ctx.accessToken,
    sign_method: 'sha256',
    timestamp: String(Date.now()),
    ...params,
  };
  const sign = generateSign(path, signedParams);
  const query = new URLSearchParams({ ...signedParams, sign }).toString();

  let response;
  let text;
  try {
    response =
      method === 'GET'
        ? await fetch(`${ctx.host}${path}?${query}`)
        : await fetch(`${ctx.host}${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: query,
          });
    text = await response.text();
  } catch (err) {
    throw new LazadaStepError(step, `Network error calling Lazada ${path}: ${err.message}`);
  }

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new LazadaStepError(step, `Lazada ${path} returned a non-JSON body (HTTP ${response.status})`, {
      _unparsed_body: text.slice(0, 500),
    });
  }

  console.log(`[lazada-fulfil] ${step} ${path} HTTP ${response.status}:`, JSON.stringify(body));

  if (!response.ok || body.code !== '0') {
    throw new LazadaStepError(
      step,
      `Lazada ${path} failed (code=${body.code ?? 'none'}, message=${body.message ?? 'none'}, request_id=${body.request_id ?? 'none'})`,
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
    if (before.some((i) => i.need_cancel_confirm === true)) {
      throw new LazadaStepError(
        'pre_pack_read',
        'The buyer has asked to cancel this order — approve or reject the request before packing.'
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
    const summary = `Packed ${orderSn}: ${itemIds.length} item(s) -> ${patch.order_status}, package ${packageIds.join(',')}, tracking ${patch.tracking_number}${packError ? ` (pack call reported "${packError.message}" but read-back confirms packed)` : ''}`;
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
