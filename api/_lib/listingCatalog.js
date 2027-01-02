import { ensureFreshToken } from './shopeeSync.js';
import { getValidLazadaToken } from './lazada.js';
import { COUNTRY_GATEWAYS, loadShopCredentials as loadLazadaShop } from './lazadaSync.js';
import {
  TIKTOK_APP_KEY,
  TIKTOK_API_BASE,
  generateSign as tiktokSign,
  getValidTikTokToken,
  loadShopCredentials as loadTikTokShop,
} from './tiktok.js';
import { shopeeGet, lazadaGet, mapLimit, nowUnix, num } from './promotions.js';
import { rateLimitWaitMs } from './lazadaRateLimit.js';

// Listing check: reads one store's whole product catalogue LIVE from its
// platform (nothing stored, no migration) and returns it in one shape, so the
// page can compare a Shopee "master" store with a Lazada or TikTok store.
//
//   { products: [{ id, title, sku, status, image, variants: [
//       { id, sku, name, options: [string], price, stock } ] }],
//     partial, notes }
//
// A product with no variations still gets one variant (its own id and SKU,
// options []), so every comparison is variant to variant.
//
// READ ONLY. Nothing in this file creates or changes a listing.

const TIME_BUDGET_MS = 50_000;
const MAX_PRODUCTS = 2000;

function clean(s) {
  const v = s == null ? '' : String(s).trim();
  return v || null;
}

/* --------------------------------- Shopee --------------------------------- */

async function shopeeItemIds(store, deadline, status = 'NORMAL') {
  const ids = [];
  let offset = 0;
  let more = true;
  while (more && Date.now() < deadline && ids.length < MAX_PRODUCTS) {
    const data = await shopeeGet(store, '/api/v2/product/get_item_list', {
      offset,
      page_size: 100,
      item_status: status,
    });
    const items = data.response?.item ?? [];
    ids.push(...items.map((i) => i.item_id));
    more = Boolean(data.response?.has_next_page ?? data.response?.more);
    offset = data.response?.next_offset ?? offset + 100;
    if (items.length === 0) break;
  }
  return { ids, more };
}

export function shopeeModels(modelResponse, item) {
  const tiers = modelResponse?.tier_variation ?? [];
  const models = modelResponse?.model ?? [];
  if (models.length === 0) {
    return [
      {
        id: String(item.item_id),
        sku: clean(item.item_sku),
        name: '',
        options: [],
        price: num(item.price_info?.[0]?.current_price),
        originalPrice: num(item.price_info?.[0]?.original_price),
        stock: num(item.stock_info_v2?.summary_info?.total_available_stock),
      },
    ];
  }
  return models.map((m) => {
    const options = (m.tier_index ?? []).map((idx, i) => tiers[i]?.option_list?.[idx]?.option).filter(Boolean);
    const priceInfo = Array.isArray(m.price_info) ? m.price_info[0] : m.price_info;
    return {
      id: String(m.model_id),
      sku: clean(m.model_sku),
      name: options.join(' / '),
      options,
      price: num(priceInfo?.current_price),
      originalPrice: num(priceInfo?.original_price),
      stock: num(m.stock_info_v2?.summary_info?.total_available_stock),
    };
  });
}

async function shopeeCatalog(store, deadline, { withUnlisted = false } = {}) {
  const fresh = await ensureFreshToken(store);
  let { ids, more } = await shopeeItemIds(fresh, deadline);
  // The Products page also shows hidden (unlisted) products; Listing check doesn't.
  if (withUnlisted) {
    const hidden = await shopeeItemIds(fresh, deadline, 'UNLIST');
    ids = [...ids, ...hidden.ids];
    more = more || hidden.more;
  }

  const base = [];
  for (let i = 0; i < ids.length && Date.now() < deadline; i += 50) {
    const data = await shopeeGet(fresh, '/api/v2/product/get_item_base_info', {
      item_id_list: ids.slice(i, i + 50).join(','),
    });
    base.push(...(data.response?.item_list ?? []));
  }

  let modelFailures = 0;
  const products = await mapLimit(base, 8, async (item) => {
    let models = null;
    if (item.has_model && Date.now() < deadline) {
      try {
        const data = await shopeeGet(fresh, '/api/v2/product/get_model_list', { item_id: item.item_id });
        models = data.response;
      } catch (err) {
        modelFailures += 1;
        console.warn('[listing-check] shopee model list failed', item.item_id, err.message);
      }
    }
    return {
      id: String(item.item_id),
      categoryId: item.category_id != null ? String(item.category_id) : null,
      title: item.item_name ?? '',
      sku: clean(item.item_sku),
      status: item.item_status ?? null,
      image: item.image?.image_url_list?.[0] ?? null,
      variants: shopeeModels(models, item),
      variantsUnknown: Boolean(item.has_model && !models),
    };
  });

  const notes = [];
  if (modelFailures) notes.push(`variants not read for ${modelFailures} product(s)`);
  return { products, partial: more || base.length < ids.length || modelFailures > 0, notes };
}

/* --------------------------------- Lazada --------------------------------- */

// Lazada SKU keys that are never a variation value.
const LAZADA_NON_VARIATION = new Set([
  'status', 'quantity', 'images', 'sellersku', 'shopsku', 'url', 'package_width', 'package_height',
  'package_length', 'package_weight', 'package_content', 'special_price', 'price', 'available',
  'skuid', 'allocatedstock', 'special_from_time', 'special_to_time', 'special_from_date',
  'special_to_date', 'multiwarehouseinventories', 'fblwarehouseinventories', 'channelinventories',
  'saleprop', 'sellableStock', 'sellablestock', 'withholdingstock', 'preorderdays', 'preorderenable',
  'occupiedstock', 'fulfilmentstock', 'warehousestock', 'cost_price', 'barcode_ean', 'tax_class',
]);

export function lazadaOptions(sku) {
  if (sku.saleProp && typeof sku.saleProp === 'object') {
    return Object.values(sku.saleProp).map((v) => clean(v)).filter(Boolean);
  }
  const out = [];
  for (const [k, v] of Object.entries(sku)) {
    if (LAZADA_NON_VARIATION.has(k.toLowerCase())) continue;
    if (v == null || typeof v === 'object') continue;
    if (/color|colour|size|variation|model|style|pattern|flavor|type/i.test(k)) {
      const s = clean(v);
      if (s && !/^(not specified|\.\.\.)$/i.test(s)) out.push(s);
    }
  }
  return out;
}

export function lazadaProduct(p) {
  const skus = p.skus ?? [];
  const variants = skus.map((s) => {
    const options = lazadaOptions(s);
    return {
      id: String(s.SkuId ?? s.sku_id ?? s.ShopSku ?? s.SellerSku),
      sku: clean(s.SellerSku),
      name: options.join(' / '),
      options,
      price: num(s.special_price) || num(s.price),
      stock: num(s.quantity),
      status: s.Status ?? null,
    };
  });
  return {
    id: String(p.item_id),
    categoryId: p.primary_category != null ? String(p.primary_category) : null,
    title: p.attributes?.name ?? '',
    sku: null,
    status: p.status ?? skus[0]?.Status ?? null,
    image: p.images?.[0] ?? skus[0]?.Images?.[0] ?? null,
    variants,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Lazada answers ApiCallLimit ("ban will last 1 seconds") when pages come too
// fast. Wait the ban out and ask again, a few times, within the time budget.
export async function lazadaGetPatient(host, path, token, params, deadline) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await lazadaGet(host, path, token, params);
    } catch (err) {
      if (!/ApiCallLimit/.test(err.message) || attempt >= 4) throw err;
      const wait = rateLimitWaitMs(err.message) ?? 1500;
      if (Date.now() + wait >= deadline) throw err;
      console.warn(`[listing-check] lazada ${path} rate-limited, retry ${attempt + 1} in ${wait}ms`);
      await sleep(wait);
    }
  }
}

async function lazadaCatalog(store, deadline) {
  const { sellerId, country } = await loadLazadaShop(store);
  const host = COUNTRY_GATEWAYS[country];
  if (!host) throw new Error(`No Lazada API gateway known for country "${country}"`);
  const token = await getValidLazadaToken(sellerId);

  const products = [];
  let offset = 0;
  let total = null;
  // filter=all covers live, inactive and pending listings, so a product that
  // exists but is switched off isn't reported as missing (and re-added).
  while (Date.now() < deadline && products.length < MAX_PRODUCTS) {
    if (offset > 0) await sleep(300);
    const body = await lazadaGetPatient(host, '/products/get', token, { filter: 'all', offset, limit: 50 }, deadline);
    const list = body.data?.products ?? [];
    total = num(body.data?.total_products) ?? total;
    products.push(...list.map(lazadaProduct));
    if (list.length < 50) break;
    offset += 50;
    if (total != null && offset >= total) break;
  }
  const partial = total != null ? products.length < total : Date.now() >= deadline;
  return { products, partial, notes: [] };
}

/* --------------------------------- TikTok --------------------------------- */

export async function tiktokCall(method, path, shopCipher, accessToken, query = {}, bodyObj) {
  const queryParams = {
    app_key: TIKTOK_APP_KEY,
    shop_cipher: shopCipher,
    timestamp: String(nowUnix()),
    ...Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)])),
  };
  const body = bodyObj === undefined ? undefined : JSON.stringify(bodyObj);
  const sign = tiktokSign(path, queryParams, body);
  const url = `${TIKTOK_API_BASE}${path}?${new URLSearchParams({ ...queryParams, sign }).toString()}`;
  const response = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', 'x-tts-access-token': accessToken },
    body,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.code !== 0) {
    console.error('[listing-check] tiktok call rejected', path, data);
    throw new Error(`${data.message || `HTTP ${response.status}`}${data.code ? ` (code ${data.code})` : ''}`);
  }
  return data;
}

export function tiktokProduct(p) {
  const skus = p.skus ?? [];
  return {
    id: String(p.id),
    categoryId: (() => {
      const chain = p.category_chains ?? [];
      const leaf = chain.find((c) => c.is_leaf) ?? chain[chain.length - 1];
      return leaf?.id != null ? String(leaf.id) : null;
    })(),
    categoryName: (() => {
      const chain = p.category_chains ?? [];
      return chain.length ? chain.map((c) => c.local_name ?? c.name).filter(Boolean).join(' > ') : null;
    })(),
    title: p.title ?? '',
    sku: null,
    status: p.status ?? null,
    image: p.main_images?.[0]?.urls?.[0] ?? null,
    variants: skus.map((s) => {
      const options = (s.sales_attributes ?? []).map((a) => clean(a.value_name)).filter(Boolean);
      return {
        id: String(s.id),
        sku: clean(s.seller_sku),
        name: options.join(' / '),
        options,
        price: num(s.price?.sale_price) ?? num(s.price?.tax_exclusive_price),
        stock: (s.inventory ?? []).reduce((sum, i) => sum + (num(i.quantity) ?? 0), 0),
      };
    }),
  };
}

async function tiktokCatalog(store, deadline) {
  const shop = await loadTikTokShop(store);
  const token = await getValidTikTokToken(shop.shop_id);

  const found = [];
  const seen = new Set();
  let pageToken = '';
  do {
    const query = { page_size: 100 };
    if (pageToken) query.page_token = pageToken;
    const data = await tiktokCall('POST', '/product/202309/products/search', shop.shop_cipher, token, query, {});
    let added = 0;
    for (const p of data.data?.products ?? []) {
      if (seen.has(p.id) || p.status === 'DELETED') continue;
      seen.add(p.id);
      found.push(p);
      added += 1;
    }
    const next = data.data?.next_page_token ?? '';
    if (!added || next === pageToken) break;
    pageToken = next;
  } while (pageToken && found.length < MAX_PRODUCTS && Date.now() < deadline);

  // The search list has SKU ids and seller SKUs but no variation names, so
  // read each product's detail for those (and its image).
  let detailFailures = 0;
  const products = await mapLimit(found, 8, async (p) => {
    if (Date.now() < deadline) {
      try {
        const data = await tiktokCall('GET', `/product/202309/products/${p.id}`, shop.shop_cipher, token);
        return tiktokProduct({ ...p, ...data.data });
      } catch (err) {
        detailFailures += 1;
        console.warn('[listing-check] tiktok product detail failed', p.id, err.message);
      }
    } else {
      detailFailures += 1;
    }
    return { ...tiktokProduct(p), variantsUnknown: (p.skus ?? []).length > 1 };
  });

  const notes = [];
  if (detailFailures) notes.push(`variant names not read for ${detailFailures} product(s)`);
  return { products, partial: Boolean(pageToken) || detailFailures > 0, notes };
}

/* ---------------------------------- Entry ---------------------------------- */

const LOADERS = { shopee: shopeeCatalog, lazada: lazadaCatalog, tiktok: tiktokCatalog };

export async function loadCatalog(store, opts = {}) {
  if (store.platform === 'tiktok' && store.ingest_source === 'bigseller') {
    const err = new Error('This TikTok store is read through BigSeller, so its products can\'t be read here.');
    err.badInput = true;
    throw err;
  }
  const loader = LOADERS[store.platform];
  if (!loader) {
    const err = new Error(`Listing check doesn't support ${store.platform} stores`);
    err.badInput = true;
    throw err;
  }
  const t0 = Date.now();
  const result = await loader(store, t0 + TIME_BUDGET_MS, opts);
  console.log(
    `[listing-check] ${store.platform} ${store.id}: ${result.products.length} products in ${Date.now() - t0}ms, partial=${result.partial}`
  );
  return result;
}
