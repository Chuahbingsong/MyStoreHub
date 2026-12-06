import { supabaseAdmin } from './supabaseAdmin.js';
import { cacheEligibility } from './awbCache.js';
import { fetchCachedPdfs, mergePdfBuffers, sortForMerge, trimJntForOrders } from './awbMerge.js';
import {
  createShippingDocumentsWithTypeFallback,
  downloadShippingDocument,
  ensureFreshToken,
  makePerfTracker,
  persistTrackingNumbers,
  resolveTrackingNumbers,
  waitForDocumentReady,
} from './shopeeAwb.js';
import { fetchLazadaLabels } from './lazadaFulfil.js';
import { fetchTikTokLabels } from './tiktokFulfil.js';
import { isBigSellerStore, fetchBigSellerLabels } from './bigseller.js';

// Raw Lazada statuses that have a package (and so a label) but are still
// with the seller. Shipped orders are out the door, like Shopee's SHIPPED.
export const LAZADA_UNPRINTED_STATUSES = ['packed', 'ready_to_ship'];

// TikTok: a label exists only after Pack and before courier pickup.
export const TIKTOK_UNPRINTED_STATUSES = ['AWAITING_COLLECTION'];

// Platforms whose labels come from a per-store live fetcher (no Storage
// cache) that verifies every PDF and reports per-order failures. Both mix
// couriers in one store's output, so each store is one group.
const STORE_LABEL_FETCHERS = {
  lazada: { fetch: fetchLazadaLabels, name: 'Lazada' },
  // BigSeller-fed TikTok stores serve the label stored by the extension.
  tiktok: {
    fetch: (store, sns, opts) =>
      isBigSellerStore(store) ? fetchBigSellerLabels(store, sns, opts) : fetchTikTokLabels(store, sns, opts),
    name: 'TikTok',
  },
};

// --- Print All Unprinted -----------------------------------------------------
//
// One merged PDF covering every not-yet-printed order across all of a user's
// stores: Shopee PROCESSED orders, Lazada packed / ready_to_ship ones and
// TikTok AWAITING_COLLECTION ones. Lazada and TikTok labels are always
// generated live (no Storage cache for them yet) and grouped per store only —
// unlike Shopee, couriers mix freely in their output.
//
// Unlike the per-store print paths, this one DOES mix cached and freshly
// generated labels in a single document. That is the point of the feature: the
// operator wants one file for the whole backlog, and refusing to mix would mean
// regenerating labels already sitting in Storage.

// Ceiling on how many orders one press can print. Past this the rest are
// reported back so the user knows to press again, rather than the function
// being killed partway through a 60s merge.
export const MAX_PRINT_ALL_ORDERS = 50;

// Live generation is the slow half (~3.5s per store+courier group). Once this
// much of the window is gone no further groups are started, and their orders
// come back as skipped — a smaller file now beats a timeout.
export const PRINT_ALL_LIVE_BUDGET_MS = 40_000;

/**
 * Runs the live pipeline for one store+courier group, returning the combined
 * PDF Shopee produces plus the orders it actually covers. Throws only on a
 * genuine pipeline failure; the caller treats that as "skip this group"
 * rather than failing the whole sweep.
 */
async function generateLiveGroup(store, orders, perf) {
  const orderSns = orders.map((order) => order.platform_order_id);
  const storedTracking = Object.fromEntries(
    orders.filter((o) => o.tracking_number).map((o) => [o.platform_order_id, o.tracking_number])
  );

  const { trackingByOrderSn, skipped, freshlyFetchedOrderSns } = await resolveTrackingNumbers(
    store,
    storedTracking,
    orderSns,
    perf
  );

  if (freshlyFetchedOrderSns.length > 0) {
    await persistTrackingNumbers(
      store.id,
      Object.fromEntries(freshlyFetchedOrderSns.map((sn) => [sn, trackingByOrderSn[sn]]))
    );
  }

  const printable = orderSns.filter((sn) => trackingByOrderSn[sn]);
  if (printable.length === 0) return { pdf: null, printed: [], skipped };

  const { created, typeByOrderSn } = await createShippingDocumentsWithTypeFallback(
    store,
    printable,
    trackingByOrderSn,
    perf
  );

  const { ready } = await waitForDocumentReady(store, created, typeByOrderSn, perf);
  const readySet = new Set(ready);
  const pdf = await trimJntForOrders(
    await downloadShippingDocument(store, ready),
    orders.filter((o) => readySet.has(o.platform_order_id)).map((o) => o.courier_name)
  );

  return { pdf, printed: ready, skipped: skipped ?? [] };
}

/**
 * Builds the merged backlog PDF for one user. Returns a plain result object;
 * the HTTP handler turns it into a response.
 */
export async function printAllUnprinted(user) {
  const requestStart = Date.now();
  const perf = makePerfTracker();

  const { data: stores, error: storesError } = await supabaseAdmin
    .from('stores')
    .select('*')
    .eq('user_id', user.id)
    .in('platform', ['shopee', 'lazada', 'tiktok'])
    // Hidden stores (stores.orders_hidden) are left out of the sweep, the
    // same as BulkPrint's on-screen list — the button must never print a
    // label the operator can't see. Their orders still sync and stay
    // printable once the store is shown again.
    .eq('orders_hidden', false);

  if (storesError) {
    console.error('[print-awb] print-all: failed to load stores', storesError);
    return { httpStatus: 500, body: { success: false, error: 'Failed to load stores' } };
  }

  if (!stores || stores.length === 0) {
    return {
      httpStatus: 200,
      body: {
        success: true,
        pdf_base64: null,
        printed_order_sn_list: [],
        printed_by_store: [],
        failed: [],
        skipped_orders: [],
        remaining_unprinted: 0,
        message: 'No connected Shopee, Lazada or TikTok stores.',
      },
    };
  }

  const storeIds = stores.map((s) => s.id);
  const storesById = Object.fromEntries(stores.map((s) => [s.id, s]));

  // Ownership is enforced by scoping to this user's store ids — an order can
  // only enter the sweep through a store the caller owns.
  const ORDER_COLUMNS =
    'id, store_id, platform, platform_order_id, tracking_number, order_status, courier_name, shipping_address, order_created_at, awb_cached_path, awb_cache_fingerprint';

  const { data: shopeeOrders, error: ordersError } = await supabaseAdmin
    .from('orders')
    .select(ORDER_COLUMNS)
    .in('store_id', storeIds)
    .eq('platform', 'shopee')
    .eq('order_status', 'PROCESSED')
    .or('awb_printed.is.null,awb_printed.eq.false')
    .not('platform_order_id', 'is', null);

  if (ordersError) {
    console.error('[print-awb] print-all: failed to load orders', ordersError);
    return { httpStatus: 500, body: { success: false, error: 'Failed to load orders' } };
  }

  const { data: lazadaOrders, error: lazadaOrdersError } = await supabaseAdmin
    .from('orders')
    .select(ORDER_COLUMNS)
    .in('store_id', storeIds)
    .eq('platform', 'lazada')
    .in('order_status', LAZADA_UNPRINTED_STATUSES)
    // Open buyer cancellation -> Cancel Requests, not printable.
    .is('lazada_cancel_state', null)
    .or('awb_printed.is.null,awb_printed.eq.false')
    .not('platform_order_id', 'is', null);

  if (lazadaOrdersError) {
    console.error('[print-awb] print-all: failed to load Lazada orders', lazadaOrdersError);
    return { httpStatus: 500, body: { success: false, error: 'Failed to load orders' } };
  }

  const { data: tiktokOrders, error: tiktokOrdersError } = await supabaseAdmin
    .from('orders')
    .select(ORDER_COLUMNS)
    .in('store_id', storeIds)
    .eq('platform', 'tiktok')
    .in('order_status', TIKTOK_UNPRINTED_STATUSES)
    // Open buyer cancellation -> Cancel Requests, not printable.
    .is('tiktok_cancel_state', null)
    .or('awb_printed.is.null,awb_printed.eq.false')
    .not('platform_order_id', 'is', null);

  if (tiktokOrdersError) {
    console.error('[print-awb] print-all: failed to load TikTok orders', tiktokOrdersError);
    return { httpStatus: 500, body: { success: false, error: 'Failed to load orders' } };
  }

  const sortedAll = sortForMerge([...(shopeeOrders ?? []), ...(lazadaOrders ?? []), ...(tiktokOrders ?? [])]);
  const batch = sortedAll.slice(0, MAX_PRINT_ALL_ORDERS);
  const remaining = sortedAll.length - batch.length;

  if (batch.length === 0) {
    console.log('[print-awb][path] RESULT=print_all_empty');
    return {
      httpStatus: 200,
      body: {
        success: true,
        pdf_base64: null,
        printed_order_sn_list: [],
        printed_by_store: [],
        failed: [],
        skipped_orders: [],
        remaining_unprinted: 0,
        message: 'Nothing to print — every processed order already has its label.',
      },
    };
  }

  const cachedOrders = [];
  const liveOrders = [];
  const storeLabelBatch = [];
  for (const order of batch) {
    if (STORE_LABEL_FETCHERS[order.platform]) storeLabelBatch.push(order);
    else if (cacheEligibility(order).ok) cachedOrders.push(order);
    else liveOrders.push(order);
  }

  console.log(
    `[print-awb] print-all: ${batch.length} order(s) — ${cachedOrders.length} cached, ${liveOrders.length} live, ${storeLabelBatch.length} Lazada/TikTok, ${remaining} left over`
  );

  const cachedBuffers = await fetchCachedPdfs(cachedOrders);

  // Live orders group per store+courier: Shopee refuses to put different
  // logistics channels in one document.
  const liveGroups = new Map();
  for (const order of liveOrders) {
    const key = `${order.store_id}::${order.courier_name || ''}`;
    if (!liveGroups.has(key)) liveGroups.set(key, []);
    liveGroups.get(key).push(order);
  }

  const livePdfByGroupKey = new Map();
  const printedLiveSns = new Set();
  const skippedOrders = [];
  const liveDeadline = requestStart + PRINT_ALL_LIVE_BUDGET_MS;

  for (const [key, group] of liveGroups) {
    if (Date.now() >= liveDeadline) {
      console.log(`[print-awb] print-all: live budget spent, skipping group ${key}`);
      for (const order of group) {
        skippedOrders.push({
          order_sn: order.platform_order_id,
          reason: 'Ran out of time this run — print again to continue',
        });
      }
      continue;
    }

    const freshStore = await ensureFreshToken(storesById[group[0].store_id]);

    try {
      const { pdf, printed, skipped } = await generateLiveGroup(freshStore, group, perf);
      if (pdf) {
        livePdfByGroupKey.set(key, pdf);
        printed.forEach((sn) => printedLiveSns.add(sn));
      }
      skippedOrders.push(...skipped);
    } catch (err) {
      console.error(`[print-awb] print-all: live group ${key} failed:`, err.message);
      for (const order of group) {
        skippedOrders.push({ order_sn: order.platform_order_id, reason: err.message });
      }
    }
  }

  // Lazada / TikTok: one live label run per store (couriers can share a
  // document). The fetchers verify every PDF and report per-order failures;
  // an order is printed only if all of its packages are in the document.
  const storePdfByStore = new Map();
  const printedStoreLabelSns = new Set();
  const storeLabelGroups = new Map();
  for (const order of storeLabelBatch) {
    if (!storeLabelGroups.has(order.store_id)) storeLabelGroups.set(order.store_id, []);
    storeLabelGroups.get(order.store_id).push(order);
  }

  for (const [storeId, group] of storeLabelGroups) {
    const sns = group.map((o) => o.platform_order_id);
    const fetcher = STORE_LABEL_FETCHERS[group[0].platform];
    if (Date.now() >= liveDeadline) {
      for (const sn of sns) skippedOrders.push({ order_sn: sn, reason: 'Ran out of time this run — print again to continue' });
      continue;
    }
    try {
      const { pdfs, printedOrderSns, failed, skipped } = await fetcher.fetch(storesById[storeId], sns, {
        deadline: liveDeadline,
      });
      const pdf = pdfs.length > 0 ? await mergePdfBuffers(pdfs) : null;
      if (pdf) {
        storePdfByStore.set(storeId, pdf);
        printedOrderSns.forEach((sn) => printedStoreLabelSns.add(sn));
      }
      skippedOrders.push(...failed, ...skipped);
    } catch (err) {
      console.error(`[print-awb] print-all: ${fetcher.name} store ${storeId} failed:`, err.message);
      for (const sn of sns) skippedOrders.push({ order_sn: sn, reason: err.message });
    }
  }

  // Assemble in merge order. Cached labels slot in individually; a live
  // group's combined PDF is emitted at the position of its first order, which
  // keeps couriers contiguous even though its internal page order is Shopee's.
  const pieces = [];
  const printedOrderSns = [];
  const emittedGroups = new Set();

  for (const order of batch) {
    const sn = order.platform_order_id;

    if (STORE_LABEL_FETCHERS[order.platform]) {
      const storeKey = `${order.platform}::${order.store_id}`;
      if (storePdfByStore.has(order.store_id) && printedStoreLabelSns.has(sn)) {
        if (!emittedGroups.has(storeKey)) {
          pieces.push(storePdfByStore.get(order.store_id));
          emittedGroups.add(storeKey);
        }
        printedOrderSns.push(sn);
      } else if (!skippedOrders.some((s) => s.order_sn === sn)) {
        skippedOrders.push({
          order_sn: sn,
          reason: `No ${STORE_LABEL_FETCHERS[order.platform].name} label could be produced for this order`,
        });
      }
      continue;
    }

    const cached = cachedBuffers.get(sn);
    if (cached) {
      pieces.push(cached);
      printedOrderSns.push(sn);
      continue;
    }

    const key = `${order.store_id}::${order.courier_name || ''}`;
    if (livePdfByGroupKey.has(key)) {
      if (!emittedGroups.has(key)) {
        pieces.push(livePdfByGroupKey.get(key));
        emittedGroups.add(key);
      }
      if (printedLiveSns.has(sn)) {
        printedOrderSns.push(sn);
      } else if (!skippedOrders.some((s) => s.order_sn === sn)) {
        // Its group produced a document, but Shopee did not mark this
        // particular order READY — it is not in the PDF, so it must not be
        // reported as printed, and it must not vanish silently either.
        skippedOrders.push({ order_sn: sn, reason: 'Shopee did not have this label ready' });
      }
      continue;
    }

    if (!skippedOrders.some((s) => s.order_sn === sn)) {
      skippedOrders.push({ order_sn: sn, reason: 'No label could be produced for this order' });
    }
  }

  const mergeStart = Date.now();
  const merged = await mergePdfBuffers(pieces);
  const mergeMs = Date.now() - mergeStart;

  if (!merged || printedOrderSns.length === 0) {
    console.log(
      `[print-awb][path] RESULT=print_all_failed orders=${batch.length} skipped=${skippedOrders.length} total_ms=${Date.now() - requestStart}`
    );
    return {
      httpStatus: 502,
      body: {
        success: false,
        error: 'Could not produce any labels for this batch.',
        skipped_orders: skippedOrders,
        remaining_unprinted: remaining,
      },
    };
  }

  const liveCount = livePdfByGroupKey.size + storePdfByStore.size;
  const source =
    cachedBuffers.size > 0 && liveCount > 0
      ? 'mixed'
      : liveCount > 0
        ? 'live'
        : 'cache';

  console.log(
    `[print-awb][path] RESULT=merge source=${source} scope=print_all orders=${printedOrderSns.length} cached=${cachedBuffers.size} live_groups=${livePdfByGroupKey.size} merge_ms=${mergeMs} bytes=${merged.length} total_ms=${Date.now() - requestStart} skipped=${skippedOrders.length} remaining=${remaining}`
  );

  // Grouped per store so the client can confirm each against the store it
  // belongs to — confirm-awb-printed is scoped to a single store.
  const printedSet = new Set(printedOrderSns);
  const printedByStore = stores
    .map((store) => ({
      store_id: store.id,
      order_sn_list: batch
        .filter((o) => o.store_id === store.id && printedSet.has(o.platform_order_id))
        .map((o) => o.platform_order_id),
    }))
    .filter((entry) => entry.order_sn_list.length > 0);

  return {
    httpStatus: 200,
    body: {
      success: true,
      pdf_base64: merged.toString('base64'),
      printed_order_sn_list: printedOrderSns,
      printed_by_store: printedByStore,
      failed: [],
      skipped_orders: skippedOrders,
      remaining_unprinted: remaining,
      source,
    },
  };
}
