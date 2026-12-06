import crypto from 'node:crypto';
import { trimJntPdf } from './jntLabel.js';
import { supabaseAdmin } from './supabaseAdmin.js';
import { AWB_BUCKET, awbStoragePath, readCachedAwbPdf, CACHE_BLOCKED_STATUSES } from './awbCache.js';
import { notifyStore } from './pushNotify.js';
import { NEW_ORDER_CANDIDATE_RAW_STATUSES } from '../../src/lib/orderStatus.js';

// BigSeller-fed TikTok shop ("TK 2"). The Chrome extension in /extension reads
// BigSeller's own JSON from the user's logged-in tab and pushes it here:
//
//   POST /api/tiktok?action=bigseller-ingest   orders + heartbeat
//   POST /api/tiktok?action=bigseller-awb      one label PDF (base64)
//
// Orders are stored as platform = 'tiktok' with TikTok's raw status names
// (BigSeller's platformState IS TikTok's status verbatim), so every view, RPC,
// tab and the hide-store toggle treat them like any other TikTok order. The
// store row carries ingest_source = 'bigseller', which is what makes the rest
// of the code read-only for it (see authorizeTikTokStore in api/tiktok.js).
//
// Auth is a dedicated shared secret (BIGSELLER_INGEST_TOKEN), never a user
// session. It can only write orders/labels for stores flagged 'bigseller'.

export const BIGSELLER_SOURCE = 'bigseller';

const MAX_ORDERS_PER_PUSH = 300;
const MAX_ITEMS_PER_ORDER = 100;
const MAX_PDF_BYTES = 3 * 1024 * 1024;
const UPSERT_CHUNK = 100;
// How many labels / mark-printed calls the server asks the extension for per
// cycle. Small on purpose: each is a request to BigSeller from the user's tab.
const MAX_LABELS_PER_CYCLE = 5;
const MAX_CONFIRMS_PER_CYCLE = 10;
// Statuses where MyStore Hub still offers the seller something to do; used to
// tell the extension which open orders no BigSeller tab returned.
const OPEN_STATUSES = ['AWAITING_SHIPMENT', 'PARTIALLY_SHIPPING', 'AWAITING_COLLECTION'];
const MAX_OPEN_IDS = 1000;

export function isBigSellerStore(store) {
  return store?.ingest_source === BIGSELLER_SOURCE;
}

/* --------------------------------- Auth ---------------------------------- */

// Writes the failure response itself; returns true only for a valid token.
function authorizeExtension(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ success: false, error: 'Method not allowed' });
    return false;
  }

  const expected = process.env.BIGSELLER_INGEST_TOKEN;
  // Refuse to run with a missing or trivially short secret rather than
  // comparing against it: "no token configured" must never mean "open".
  if (!expected || expected.length < 24) {
    console.error('[bigseller] BIGSELLER_INGEST_TOKEN is missing or shorter than 24 characters');
    res.status(503).json({ success: false, error: 'Ingest is not configured' });
    return false;
  }

  const header = req.headers.authorization;
  const given = header?.startsWith('Bearer ') ? header.slice(7) : '';
  // Hash both sides so timingSafeEqual gets equal-length buffers.
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  if (!given || !crypto.timingSafeEqual(a, b)) {
    res.status(401).json({ success: false, error: 'Unauthorized' });
    return false;
  }
  return true;
}

async function loadBigSellerStore(shopId) {
  const { data, error } = await supabaseAdmin
    .from('stores')
    .select('*')
    .eq('platform', 'tiktok')
    .eq('ingest_source', BIGSELLER_SOURCE)
    .eq('shop_id', String(shopId))
    .order('created_at', { ascending: true })
    .limit(1);
  if (error) throw new Error(`store lookup failed: ${error.message}`);
  return data?.[0] ?? null;
}

/* --------------------------------- Mapping -------------------------------- */

const ORDER_ID_RE = /^\d{6,30}$/;
const STATUS_RE = /^[A-Z][A-Z_]{2,39}$/;

const text = (v, max = 500) => (v == null || v === '' ? null : String(v).slice(0, max));
const money = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
// BigSeller's epoch fields (orderCreateTime, payTime, ...) are Malaysia local
// time (UTC+8) encoded as if it were UTC, so they read 8 hours too late: the
// order shown as "06 Dec 13:24" really happened at 13:24 KL = 05:24 UTC.
// Confirmed against order 17357246772. This is the ONLY place a BigSeller epoch
// becomes a timestamp — every stored time field must go through it, otherwise
// evening orders land on the wrong Kuala Lumpur day in the sales report.
const BIGSELLER_EPOCH_SKEW_MS = 8 * 3600 * 1000;
const isoFromBigSellerMs = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? new Date(n - BIGSELLER_EPOCH_SKEW_MS).toISOString() : null;
};

// One compact order as the extension sends it (the extension drops the fee
// breakdown etc. — only what MyStore Hub shows ever leaves the browser).
// Returns null for anything that isn't a usable order.
//
// EVERY key is present on EVERY row: a batch upsert NULLs a key that is
// missing from some rows, so "leave untouched" can only be done by omitting
// the column from all rows (shipped_at, awb_* are omitted). The buyer-cancel
// columns ARE sent on every row (null when not cancelling) so a request that
// BigSeller no longer lists under In Cancel clears itself.
export function mapOrder(storeId, o) {
  const id = String(o?.platform_order_id ?? '');
  const status = String(o?.status ?? '');
  if (!ORDER_ID_RE.test(id) || !STATUS_RE.test(status)) return null;

  const recipient = text(o.recipient);
  return {
    store_id: storeId,
    platform: 'tiktok',
    platform_order_id: id,
    // TikTok's own status name, verbatim — src/lib/orderStatus.js translates.
    order_status: status,
    buyer_name: text(o.buyer_name, 120),
    shipping_address: recipient,
    region: recipient ? recipient.split(',')[0].trim() || null : null,
    total_amount: money(o.amount),
    currency: text(o.currency, 8) ?? 'MYR',
    payment_method: text(o.payment_method, 40),
    courier_name: text(o.courier, 120),
    tracking_number: text(o.tracking_no, 80),
    package_number: text(o.package_no, 80),
    order_created_at: isoFromBigSellerMs(o.created_ms),
    paid_at: isoFromBigSellerMs(o.paid_ms),
    bigseller_order_id: text(o.bigseller_id, 30),
    // The extension sets `cancel` for rows in BigSeller's "In Cancel" tab.
    // BigSeller doesn't expose TikTok's cancel id / deadline there.
    tiktok_cancel_state: o.cancel === true ? 'awaiting_seller' : null,
    tiktok_cancel_deadline: null,
    tiktok_cancel_id: null,
    buyer_cancel_reason: o.cancel === true ? text(o.cancel_reason) : null,
    synced_at: new Date().toISOString(),
  };
}

function mapItems(orderUuid, o) {
  return (Array.isArray(o.items) ? o.items : []).slice(0, MAX_ITEMS_PER_ORDER).map((it) => ({
    order_id: orderUuid,
    product_name: text(it?.name),
    variant_name: text(it?.variant),
    sku: text(it?.sku, 120),
    quantity: Number.isInteger(Number(it?.qty)) && Number(it.qty) > 0 ? Number(it.qty) : 1,
    price: money(it?.price),
    image_url: text(it?.image, 1000),
  }));
}

/* --------------------------------- Ingest --------------------------------- */

export async function handleBigSellerIngest(req, res) {
  if (!authorizeExtension(req, res)) return;

  const body = req.body ?? {};
  const orders = Array.isArray(body.orders) ? body.orders : [];
  const confirmed = Array.isArray(body.confirmed) ? body.confirmed.map(String) : [];
  if (!body.shop_id) return res.status(400).json({ success: false, error: 'shop_id is required' });
  if (orders.length > MAX_ORDERS_PER_PUSH) {
    return res.status(400).json({ success: false, error: `At most ${MAX_ORDERS_PER_PUSH} orders per push` });
  }

  try {
    const store = await loadBigSellerStore(body.shop_id);
    if (!store) {
      return res.status(404).json({ success: false, error: 'No BigSeller store row for this shop_id — run supabase/bigseller_migration.sql' });
    }

    // --- orders ---
    const valid = [];
    let invalid = 0;
    const seen = new Set();
    for (const o of orders) {
      const row = mapOrder(store.id, o);
      if (!row) {
        invalid += 1;
        continue;
      }
      if (seen.has(row.platform_order_id)) continue; // duplicate inside one push
      seen.add(row.platform_order_id);
      valid.push({ row, raw: o });
    }

    let upserted = 0;
    const printedInBigSeller = [];
    const newCandidate = valid.some((v) => NEW_ORDER_CANDIDATE_RAW_STATUSES.includes(v.row.order_status));

    // order_created_at is the column every sales figure buckets on. It comes
    // only from BigSeller's orderCreateTime (never now()). A row without a
    // usable one is upserted WITHOUT that key, so it can't blank out a good
    // stored date; rows with one overwrite it, so a Full resync corrects old rows.
    const dated = valid.filter((v) => v.row.order_created_at);
    const undated = valid.filter((v) => !v.row.order_created_at);
    for (const v of undated) delete v.row.order_created_at;
    if (undated.length) console.warn(`[bigseller] ${undated.length} order(s) without orderCreateTime — date left untouched`);
    const batches = [];
    for (const group of [dated, undated]) {
      for (let i = 0; i < group.length; i += UPSERT_CHUNK) batches.push(group.slice(i, i + UPSERT_CHUNK));
    }

    for (const chunk of batches) {
      const { data: saved, error } = await supabaseAdmin
        .from('orders')
        .upsert(
          chunk.map((c) => c.row),
          { onConflict: 'store_id,platform_order_id' }
        )
        .select('id, platform_order_id');
      if (error) {
        console.error('[bigseller] order upsert failed', error);
        return res.status(500).json({ success: false, error: 'Failed to save orders' });
      }

      const idByOrderId = new Map((saved ?? []).map((s) => [s.platform_order_id, s.id]));
      upserted += saved?.length ?? 0;

      // Items: replace per order, but never wipe an order's items because one
      // push arrived with an empty list (same guard as the TikTok sync).
      const itemRows = [];
      const itemOrderIds = [];
      for (const c of chunk) {
        const uuid = idByOrderId.get(c.row.platform_order_id);
        if (!uuid) continue;
        const items = mapItems(uuid, c.raw);
        if (items.length === 0) continue;
        itemOrderIds.push(uuid);
        itemRows.push(...items);
      }
      if (itemOrderIds.length > 0) {
        const { error: itemsError } = await supabaseAdmin.rpc('replace_order_items', {
          p_order_ids: itemOrderIds,
          p_items: itemRows,
        });
        if (itemsError) console.error('[bigseller] replace_order_items failed', itemsError);
      }
      for (const c of chunk) {
        const uuid = idByOrderId.get(c.row.platform_order_id);
        if (uuid && Number(c.raw.print_label_mark) === 1) printedInBigSeller.push(uuid);
      }
    }

    // Printed in BigSeller itself -> printed here too (never the reverse, and
    // never un-printed), so Print All doesn't re-print it. confirmed_at is set
    // so the extension doesn't "confirm" something BigSeller already knows.
    if (printedInBigSeller.length > 0) {
      const now = new Date().toISOString();
      const { error } = await supabaseAdmin
        .from('orders')
        .update({ awb_printed: true, awb_printed_at: now, bigseller_print_confirmed_at: now })
        .in('id', printedInBigSeller)
        .or('awb_printed.is.null,awb_printed.eq.false');
      if (error) console.error('[bigseller] failed to carry BigSeller printed flag over', error);
    }

    // --- extension reports it told BigSeller "printed" ---
    if (confirmed.length > 0) {
      const { error } = await supabaseAdmin
        .from('orders')
        .update({ bigseller_print_confirmed_at: new Date().toISOString() })
        .eq('store_id', store.id)
        .in('platform_order_id', confirmed.slice(0, 200));
      if (error) console.error('[bigseller] failed to stamp print confirmation', error);
    }

    // --- heartbeat ---
    await supabaseAdmin.from('stores').update({ ingest_last_push_at: new Date().toISOString() }).eq('id', store.id);

    // --- what the extension should do next ---
    const [labelsRes, confirmRes, openRes] = await Promise.all([
      supabaseAdmin
        .from('orders')
        .select('platform_order_id, bigseller_order_id, tracking_number, awb_cached_path, bigseller_label_tracking_no')
        .eq('store_id', store.id)
        .eq('order_status', 'AWAITING_COLLECTION')
        .not('bigseller_order_id', 'is', null)
        .not('tracking_number', 'is', null)
        .limit(500),
      supabaseAdmin
        .from('orders')
        .select('platform_order_id, bigseller_order_id, bigseller_print_batch_no')
        .eq('store_id', store.id)
        .eq('awb_printed', true)
        .is('bigseller_print_confirmed_at', null)
        .not('bigseller_order_id', 'is', null)
        .not('bigseller_print_batch_no', 'is', null)
        .limit(MAX_CONFIRMS_PER_CYCLE),
      supabaseAdmin
        .from('orders')
        .select('platform_order_id')
        .eq('store_id', store.id)
        .or(`order_status.in.(${OPEN_STATUSES.join(',')}),tiktok_cancel_state.not.is.null`)
        .limit(MAX_OPEN_IDS),
    ]);
    if (openRes.error) console.error('[bigseller] open-order lookup failed', openRes.error);

    const needLabel = (labelsRes.data ?? [])
      .filter((o) => !o.awb_cached_path || o.bigseller_label_tracking_no !== o.tracking_number)
      .slice(0, MAX_LABELS_PER_CYCLE)
      .map((o) => ({
        platform_order_id: o.platform_order_id,
        bigseller_id: o.bigseller_order_id,
        tracking_no: o.tracking_number,
      }));

    const confirmPrint = (confirmRes.data ?? []).map((o) => ({
      platform_order_id: o.platform_order_id,
      bigseller_id: o.bigseller_order_id,
      print_batch_no: o.bigseller_print_batch_no,
    }));

    // Same notification path as the website webhook: the cron skips this store
    // (no tokens), so new-order pushes must be triggered here. notifyStore
    // honours stores.orders_hidden and stamps orders so nothing repeats.
    if (newCandidate) {
      try {
        await notifyStore(store, { deadline: Date.now() + 15_000 });
      } catch (err) {
        console.error('[bigseller] notifyStore failed', err);
      }
    }

    console.log(
      `[bigseller] store=${store.id} orders=${upserted} invalid=${invalid} printed_in_bs=${printedInBigSeller.length} ` +
        `need_label=${needLabel.length} confirm_print=${confirmPrint.length}`
    );
    return res.status(200).json({
      success: true,
      store_id: store.id,
      upserted,
      invalid,
      need_label: needLabel,
      confirm_print: confirmPrint,
      // null (not []) when the lookup failed, so the extension skips its check.
      open_order_ids: openRes.error || (openRes.data?.length ?? 0) >= MAX_OPEN_IDS ? null : openRes.data.map((o) => o.platform_order_id),
    });
  } catch (err) {
    console.error('[bigseller] ingest failed', err);
    return res.status(500).json({ success: false, error: 'Ingest failed' });
  }
}

/* ----------------------------------- AWB ---------------------------------- */

export async function handleBigSellerAwb(req, res) {
  if (!authorizeExtension(req, res)) return;

  const { shop_id, platform_order_id, tracking_no, print_batch_no, pdf_base64 } = req.body ?? {};
  if (!shop_id || !platform_order_id || !tracking_no || typeof pdf_base64 !== 'string') {
    return res.status(400).json({ success: false, error: 'shop_id, platform_order_id, tracking_no and pdf_base64 are required' });
  }
  if (pdf_base64.length > Math.ceil((MAX_PDF_BYTES * 4) / 3) + 8) {
    return res.status(413).json({ success: false, error: 'PDF too large' });
  }

  try {
    const store = await loadBigSellerStore(shop_id);
    if (!store) return res.status(404).json({ success: false, error: 'No BigSeller store row for this shop_id' });

    const pdf = Buffer.from(pdf_base64, 'base64');
    if (pdf.length < 100 || pdf.subarray(0, 5).toString('latin1') !== '%PDF-') {
      return res.status(422).json({ success: false, error: 'Not a PDF' });
    }

    const { data: order, error: orderError } = await supabaseAdmin
      .from('orders')
      .select('id, tracking_number')
      .eq('store_id', store.id)
      .eq('platform_order_id', String(platform_order_id))
      .maybeSingle();
    if (orderError) throw new Error(orderError.message);
    if (!order) return res.status(404).json({ success: false, error: 'Unknown order — push it with bigseller-ingest first' });
    if (order.tracking_number !== String(tracking_no)) {
      // The tracking number moved on since the extension looked; a label for
      // the old number must not be stored as if it were current.
      return res.status(409).json({ success: false, error: 'Tracking number changed — label not stored' });
    }

    const path = awbStoragePath(store.id, String(platform_order_id));
    const { error: uploadError } = await supabaseAdmin.storage
      .from(AWB_BUCKET)
      .upload(path, pdf, { contentType: 'application/pdf', upsert: true });
    if (uploadError) throw new Error(`upload failed: ${uploadError.message}`);

    const { error: updateError } = await supabaseAdmin
      .from('orders')
      .update({
        awb_cached_path: path,
        awb_cached_at: new Date().toISOString(),
        bigseller_label_tracking_no: String(tracking_no),
        bigseller_print_batch_no: print_batch_no ? String(print_batch_no).slice(0, 60) : null,
      })
      .eq('id', order.id);
    if (updateError) throw new Error(`order update failed: ${updateError.message}`);

    console.log(`[bigseller] stored label ${platform_order_id} (${pdf.length} bytes)`);
    return res.status(200).json({ success: true, bytes: pdf.length });
  } catch (err) {
    console.error('[bigseller] awb store failed', err);
    return res.status(500).json({ success: false, error: 'Failed to store label' });
  }
}

/* ------------------------------ Print (hub side) --------------------------- */

/**
 * Print path for a BigSeller store: there is no live label to fetch, so this
 * only serves what the extension already stored. Same return shape as
 * fetchTikTokLabels so api/tiktok.js and Print All treat it alike. Nothing is
 * marked printed here — confirm-awb-printed does that once the PDF reached
 * the device, and the extension then tells BigSeller.
 */
export async function fetchBigSellerLabels(store, orderSns) {
  const sns = orderSns.map(String);
  const { data, error } = await supabaseAdmin
    .from('orders')
    .select('platform_order_id, order_status, tracking_number, courier_name, awb_cached_path, bigseller_label_tracking_no')
    .eq('store_id', store.id)
    .in('platform_order_id', sns);
  if (error) throw new Error(`Could not read orders: ${error.message}`);

  const byId = new Map((data ?? []).map((o) => [o.platform_order_id, o]));
  const pdfs = [];
  const printedOrderSns = [];
  const failed = [];
  const skipped = [];

  for (const sn of sns) {
    const o = byId.get(sn);
    if (!o) {
      skipped.push({ order_sn: sn, reason: 'Order not found' });
    } else if (CACHE_BLOCKED_STATUSES.has(o.order_status)) {
      skipped.push({ order_sn: sn, reason: `Order is ${o.order_status} — not printing a label` });
    } else if (
      !o.awb_cached_path ||
      !o.tracking_number ||
      o.bigseller_label_tracking_no !== o.tracking_number
    ) {
      skipped.push({
        order_sn: sn,
        reason: 'Label not synced from BigSeller yet — keep a BigSeller tab open and try again in a few minutes',
      });
    } else {
      const pdf = await readCachedAwbPdf(o.awb_cached_path);
      if (!pdf) failed.push({ order_sn: sn, reason: 'Stored label could not be read' });
      else {
        pdfs.push(await trimJntPdf(pdf, o.courier_name));
        printedOrderSns.push(sn);
      }
    }
  }

  return { pdfs, printedOrderSns, failed, skipped };
}
