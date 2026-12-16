import { supabaseAdmin } from './supabaseAdmin.js';
import { logSyncStart, logSyncComplete } from './shopeeSync.js';
import { getValidLazadaToken, generateSign as lazadaSign, LAZADA_APP_KEY } from './lazada.js';
import { loadShopCredentials as loadLazadaShop, COUNTRY_GATEWAYS } from './lazadaSync.js';
import { getTikTokContext, tiktokCall } from './tiktokFulfil.js';

// Stock levels for Lazada and TikTok shops, written into `products` like the
// Shopee product sync does, so low-stock alerts (and the Products page) cover
// every shop. Shopee's own product sync already runs every cron tick.
//
// Runs at most once an hour per shop, and in pages across cron ticks: the
// cursor (stores.stock_sync_cursor) is saved after every page, so a big
// catalogue that doesn't fit in one tick's time just carries on next tick.
// When a full pass ends, items not seen in it are marked UNLIST, so a delisted
// item's last stock never raises an alert.

const STOCK_SYNC_EVERY_MS = 60 * 60 * 1000;
const LAZADA_PAGE_SIZE = 50;
const TIKTOK_PAGE_SIZE = 100;

export function isStockSyncDue(store, now = Date.now()) {
  if (store.stock_sync_cursor) return true; // a pass is in progress
  const last = store.stock_synced_at ? new Date(store.stock_synced_at).getTime() : 0;
  return now - last >= STOCK_SYNC_EVERY_MS;
}

function sumStock(values) {
  let total = 0;
  let any = false;
  for (const v of values) {
    const n = Number(v);
    if (Number.isFinite(n)) {
      total += n;
      any = true;
    }
  }
  return any ? total : null;
}

/* --------------------------------- Lazada --------------------------------- */

async function lazadaProductsPage(host, accessToken, offset) {
  const path = '/products/get';
  const params = {
    app_key: LAZADA_APP_KEY,
    access_token: accessToken,
    sign_method: 'sha256',
    timestamp: String(Date.now()),
    filter: 'live',
    offset: String(offset),
    limit: String(LAZADA_PAGE_SIZE),
  };
  const sign = lazadaSign(path, params);
  const res = await fetch(`${host}${path}?${new URLSearchParams({ ...params, sign }).toString()}`, {
    signal: AbortSignal.timeout(15_000),
  });
  const body = await res.json();
  if (!res.ok || body.code !== '0') {
    throw new Error(`Lazada products/get failed (code=${body.code}, message=${body.message ?? 'none'})`);
  }
  return body.data ?? {};
}

function lazadaRow(storeId, p, now) {
  const skus = (p.skus ?? []).filter((s) => !s.Status || String(s.Status).toLowerCase() === 'active');
  return {
    store_id: storeId,
    platform: 'lazada',
    platform_product_id: String(p.item_id),
    title: p.attributes?.name ?? null,
    sku: skus[0]?.SellerSku ?? null,
    price: Number(skus[0]?.special_price || skus[0]?.price) || null,
    stock: sumStock(skus.map((s) => s.Available ?? s.quantity)),
    image_url: p.images?.[0] ?? skus[0]?.Images?.[0] ?? null,
    status: 'NORMAL',
    synced_at: now,
  };
}

async function lazadaPage(store, cursor) {
  const { sellerId, country } = await loadLazadaShop(store);
  const host = COUNTRY_GATEWAYS[country];
  if (!host) throw new Error(`No Lazada gateway for country ${country}`);
  const accessToken = await getValidLazadaToken(sellerId);
  const offset = Number(cursor) || 0;
  const data = await lazadaProductsPage(host, accessToken, offset);
  const products = data.products ?? [];
  const now = new Date().toISOString();
  const rows = products.filter((p) => p?.item_id != null).map((p) => lazadaRow(store.id, p, now));
  const next = offset + products.length;
  const total = Number(data.total_products ?? 0);
  const done = products.length < LAZADA_PAGE_SIZE || (total > 0 && next >= total);
  return { rows, nextCursor: done ? null : String(next) };
}

/* --------------------------------- TikTok --------------------------------- */

function tiktokRow(storeId, p, now) {
  const skus = p.skus ?? [];
  return {
    store_id: storeId,
    platform: 'tiktok',
    platform_product_id: String(p.id),
    title: p.title ?? null,
    sku: skus[0]?.seller_sku || null,
    price: Number(skus[0]?.price?.tax_exclusive_price ?? skus[0]?.price?.sale_price) || null,
    stock: sumStock(skus.flatMap((s) => (s.inventory ?? []).map((i) => i.quantity))),
    image_url: p.main_images?.[0]?.urls?.[0] ?? null,
    status: 'NORMAL',
    synced_at: now,
  };
}

async function tiktokPage(store, cursor, deadline) {
  const ctx = await getTikTokContext(store, { deadline });
  const query = { page_size: String(TIKTOK_PAGE_SIZE) };
  if (cursor) query.page_token = cursor;
  const body = await tiktokCall(ctx, 'POST', '/product/202309/products/search', {
    query,
    body: { status: 'ACTIVATE' },
    step: 'stock_sync',
  });
  const products = body.data?.products ?? [];
  const now = new Date().toISOString();
  const rows = products.filter((p) => p?.id != null).map((p) => tiktokRow(store.id, p, now));
  const next = body.data?.next_page_token || null;
  return { rows, nextCursor: next };
}

/* ---------------------------------- Pass ---------------------------------- */

/**
 * Reads as many pages as fit before `deadline` for one Lazada or TikTok shop.
 * Never throws; returns { pages, rows, finished, error? }.
 */
export async function syncStoreStock(store, { deadline }) {
  if (store.platform !== 'lazada' && store.platform !== 'tiktok') return { pages: 0, rows: 0 };
  if (store.ingest_source === 'bigseller') return { pages: 0, rows: 0 };

  let cursor = store.stock_sync_cursor || null;
  let passStartedAt = store.stock_sync_pass_started_at;
  if (!cursor || !passStartedAt) {
    cursor = null;
    passStartedAt = new Date().toISOString();
  }

  const logId = await logSyncStart(store.id, 'stock');
  let pages = 0;
  let rows = 0;
  let finished = false;

  try {
    while (Date.now() < deadline) {
      const page =
        store.platform === 'lazada' ? await lazadaPage(store, cursor) : await tiktokPage(store, cursor, deadline);
      if (page.rows.length) {
        const { error } = await supabaseAdmin
          .from('products')
          .upsert(page.rows, { onConflict: 'store_id,platform_product_id' });
        if (error) throw new Error(`products upsert: ${error.message}`);
      }
      pages += 1;
      rows += page.rows.length;
      cursor = page.nextCursor;
      if (!cursor) {
        finished = true;
        break;
      }
      await supabaseAdmin
        .from('stores')
        .update({ stock_sync_cursor: cursor, stock_sync_pass_started_at: passStartedAt })
        .eq('id', store.id);
    }

    if (finished) {
      // Items not seen in this full pass are no longer listed.
      await supabaseAdmin
        .from('products')
        .update({ status: 'UNLIST' })
        .eq('store_id', store.id)
        .eq('status', 'NORMAL')
        .lt('synced_at', passStartedAt);
      await supabaseAdmin
        .from('stores')
        .update({ stock_sync_cursor: null, stock_sync_pass_started_at: null, stock_synced_at: new Date().toISOString() })
        .eq('id', store.id);
    }

    await logSyncComplete(logId, 'success', `${rows} product(s) in ${pages} page(s)${finished ? ', pass complete' : ', continues next run'}`);
    return { pages, rows, finished };
  } catch (err) {
    // Wait an hour before retrying a shop that fails (e.g. a missing API
    // permission), instead of failing every 10-minute tick.
    await supabaseAdmin
      .from('stores')
      .update({ stock_sync_cursor: null, stock_sync_pass_started_at: null, stock_synced_at: new Date().toISOString() })
      .eq('id', store.id);
    await logSyncComplete(logId, 'error', err.message);
    console.error('[stock-sync] failed for store', store.id, err.message);
    return { pages, rows, finished: false, error: err.message };
  }
}
