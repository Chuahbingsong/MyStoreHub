import { ensureFreshToken } from './shopeeSync.js';
import { LAZADA_APP_KEY, generateSign as lazadaSign, getValidLazadaToken } from './lazada.js';
import { COUNTRY_GATEWAYS, loadShopCredentials as loadLazadaShop } from './lazadaSync.js';
import {
  TIKTOK_APP_KEY,
  TIKTOK_API_BASE,
  generateSign as tiktokSign,
  getValidTikTokToken,
  loadShopCredentials as loadTikTokShop,
} from './tiktok.js';
import { shopeeGet, num } from './promotions.js';
import { lazadaGetPatient, tiktokCall } from './listingCatalog.js';
import { rateLimitWaitMs } from './lazadaRateLimit.js';

// Listing upload: copies a Shopee product to a Lazada or TikTok store.
//
//   prepare(target, master, itemId) -> a draft the seller checks on the page:
//     the Shopee product (title, description, photos, variations, weight,
//     size) plus the target's suggested category and, for Lazada, the
//     category's required fields.
//   upload(target, draft)            -> creates the listing.
//     TikTok: saved AS A DRAFT (save_mode AS_DRAFT), so buyers see nothing
//             until the seller publishes it in TikTok Seller Center.
//     Lazada: its API has no draft, so the product is created and goes to
//             Lazada's own review.
//
// Only upload() writes anything, and only when the page calls it after the
// seller presses Upload and confirms.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function badInput(message) {
  const err = new Error(message);
  err.badInput = true;
  return err;
}

/* --------------------------------- Shopee --------------------------------- */

export function shopeeDescription(item) {
  if (item.description) return String(item.description);
  const fields = item.description_info?.extended_description?.field_list ?? [];
  return fields
    .filter((f) => f.field_type === 'text')
    .map((f) => f.text)
    .join('\n')
    .trim();
}

export function shopeeDraftFromItem(item, models) {
  const tiers = (models?.tier_variation ?? []).map((t) => ({
    name: t.name,
    options: (t.option_list ?? []).map((o) => o.option),
    images: (t.option_list ?? []).map((o) => o.image?.image_url ?? null),
  }));
  const variants = (models?.model ?? []).map((m) => {
    const priceInfo = Array.isArray(m.price_info) ? m.price_info[0] : m.price_info;
    const options = (m.tier_index ?? []).map((idx, i) => tiers[i]?.options?.[idx]).filter(Boolean);
    const image = (m.tier_index ?? []).map((idx, i) => tiers[i]?.images?.[idx]).find(Boolean) ?? null;
    return {
      sku: m.model_sku || null,
      options,
      price: num(priceInfo?.original_price) ?? num(priceInfo?.current_price),
      stock: num(m.stock_info_v2?.summary_info?.total_available_stock) ?? 0,
      image,
    };
  });
  if (variants.length === 0) {
    variants.push({
      sku: item.item_sku || null,
      options: [],
      price: num(item.price_info?.[0]?.original_price) ?? num(item.price_info?.[0]?.current_price),
      stock: num(item.stock_info_v2?.summary_info?.total_available_stock) ?? 0,
      image: null,
    });
  }
  return {
    itemId: String(item.item_id),
    title: item.item_name ?? '',
    description: shopeeDescription(item),
    images: item.image?.image_url_list ?? [],
    tiers: tiers.map(({ name, options }) => ({ name, options })),
    variants,
    weightKg: num(item.weight) || 0.5,
    lengthCm: num(item.dimension?.package_length) || 10,
    widthCm: num(item.dimension?.package_width) || 10,
    heightCm: num(item.dimension?.package_height) || 10,
  };
}

export async function shopeeDraft(masterStore, itemId) {
  const fresh = await ensureFreshToken(masterStore);
  const base = await shopeeGet(fresh, '/api/v2/product/get_item_base_info', {
    item_id_list: itemId,
    need_tax_info: false,
    need_complaint_policy: false,
  });
  const item = base.response?.item_list?.[0];
  if (!item) throw badInput(`Shopee product ${itemId} was not found`);
  let models = null;
  if (item.has_model) {
    const data = await shopeeGet(fresh, '/api/v2/product/get_model_list', { item_id: itemId });
    models = data.response;
  }
  return shopeeDraftFromItem(item, models);
}

/* --------------------------------- Lazada --------------------------------- */

export async function lazadaContext(store) {
  const { sellerId, country } = await loadLazadaShop(store);
  const host = COUNTRY_GATEWAYS[country];
  if (!host) throw new Error(`No Lazada API gateway known for country "${country}"`);
  const token = await getValidLazadaToken(sellerId);
  return { host, token };
}

export async function lazadaPost(host, path, token, params, deadline = Date.now() + 20_000) {
  for (let attempt = 0; ; attempt++) {
    const signed = {
      app_key: LAZADA_APP_KEY,
      access_token: token,
      sign_method: 'sha256',
      timestamp: String(Date.now()),
      ...params,
    };
    const sign = lazadaSign(path, signed);
    const response = await fetch(`${host}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded;charset=utf-8' },
      body: new URLSearchParams({ ...signed, sign }).toString(),
    });
    const body = await response.json().catch(() => ({}));
    if (String(body.code) === 'ApiCallLimit' && attempt < 4) {
      const wait = rateLimitWaitMs(body.message) ?? 1500;
      if (Date.now() + wait < deadline) {
        await sleep(wait);
        continue;
      }
    }
    if (!response.ok || String(body.code) !== '0') {
      console.error('[listing-upload] lazada call rejected', path, JSON.stringify(body).slice(0, 2000));
      const detail = (body.detail ?? []).map((d) => d.message || d.field).filter(Boolean).join('; ');
      const err = new Error(`${body.message || body.code || `HTTP ${response.status}`}${detail ? `: ${detail}` : ''}`);
      err.platformRejected = true;
      throw err;
    }
    return body;
  }
}

export async function lazadaSuggest(store, title) {
  const { host, token } = await lazadaContext(store);
  const deadline = Date.now() + 20_000;
  let category = null;
  try {
    const body = await lazadaGetPatient(host, '/product/category/suggestion/get', token, { product_name: title }, deadline);
    const s = body.data?.categorySuggestions?.[0] ?? body.data?.category_suggestions?.[0];
    if (s) {
      category = {
        id: String(s.categoryId ?? s.category_id),
        name: s.categoryName ?? s.category_name ?? '',
        path: s.categoryPath ?? s.category_path ?? '',
      };
    }
  } catch (err) {
    console.warn('[listing-upload] lazada category suggestion failed', err.message);
  }
  const required = category ? await lazadaRequired(host, token, category.id, deadline) : [];
  return { category, required };
}

// Fields filled from the Shopee product, so never asked for.
const LAZADA_FILLED = new Set([
  'name', 'description', 'short_description', 'brand', 'sellersku', 'price', 'quantity', 'package_weight',
  'package_length', 'package_width', 'package_height', '__images__', 'special_price', 'package_content',
]);

export async function categoryFields(targetStore, categoryId) {
  if (!categoryId) return [];
  if (targetStore.platform === 'tiktok') {
    const { cipher, token } = await tiktokContext(targetStore);
    return tiktokRequired(cipher, token, String(categoryId));
  }
  if (targetStore.platform !== 'lazada') return [];
  const { host, token } = await lazadaContext(targetStore);
  return lazadaRequired(host, token, String(categoryId), Date.now() + 20_000);
}

// TikTok's required product attributes for a V2 category, e.g. recommended
// age or "Contains Dangerous Goods?". Sales attributes come from the variants.
async function tiktokRequired(cipher, token, categoryId) {
  try {
    const data = await tiktokCall('GET', `/product/202309/categories/${categoryId}/attributes`, cipher, token, { category_version: 'v2' });
    return (data.data?.attributes ?? [])
      .filter((a) => a.type === 'PRODUCT_PROPERTY' && (a.is_requried || a.is_required))
      .map((a) => ({
        name: String(a.id),
        label: a.name,
        level: 'product',
        options: (a.values ?? []).map((v) => v.name).filter(Boolean).slice(0, 200),
        values: (a.values ?? []).slice(0, 200).map((v) => ({ id: String(v.id), name: v.name })),
        custom: !!a.is_customizable,
      }));
  } catch (err) {
    console.warn('[listing-upload] tiktok attributes failed', err.message);
    return [];
  }
}

export function tiktokProductAttributes(draft) {
  const out = [];
  for (const r of draft.required ?? []) {
    const value = draft.attributes?.[r.name];
    if (value === '' || value == null) continue;
    const known = (r.values ?? []).find((v) => v.name === value);
    out.push({ id: String(r.name), values: [known ? { id: known.id } : { name: String(value) }] });
  }
  return out;
}

// Required variation attributes the product's own variations don't cover,
// each with one allowed value (MULTICOLOR / Multicolor where offered).
async function lazadaRequiredSaleDefaults(host, token, categoryId, tiers) {
  try {
    const body = await lazadaGetPatient(host, '/category/attributes/get', token, { primary_category_id: categoryId, language_code: 'en_US' }, Date.now() + 20_000);
    return requiredSaleDefaults(body.data ?? [], tiers);
  } catch (err) {
    console.warn('[listing-upload] lazada sale props failed', err.message);
    return {};
  }
}

export function requiredSaleDefaults(attributes, tiers) {
  const used = new Set((tiers ?? []).map((t) => String(t.name).toLowerCase()));
  const out = {};
  for (const a of attributes) {
    if (Number(a.is_sale_prop) !== 1 || Number(a.is_mandatory) !== 1) continue;
    if (used.has(String(a.name).toLowerCase())) continue;
    const opts = (a.options ?? []).map((o) => o.name).filter(Boolean);
    const pick = opts.find((o) => /^multi\s*colou?r$/i.test(o)) ?? opts.find((o) => /^as picture$/i.test(o)) ?? opts[0];
    if (pick) out[a.name] = pick;
  }
  return out;
}

// The category's variation attributes and their allowed values, so the page
// can show what Lazada accepts (read only).
export async function lazadaSaleProps(targetStore, categoryId) {
  if (targetStore.platform !== 'lazada' || !categoryId) return [];
  const { host, token } = await lazadaContext(targetStore);
  const body = await lazadaGetPatient(host, '/category/attributes/get', token, { primary_category_id: String(categoryId), language_code: 'en_US' }, Date.now() + 20_000);
  return (body.data ?? [])
    .filter((a) => Number(a.is_sale_prop) === 1)
    .map((a) => ({
      name: a.name,
      label: a.label,
      mandatory: Number(a.is_mandatory) === 1,
      inputType: a.input_type,
      type: a.attribute_type,
      options: (a.options ?? []).map((o) => o.name).slice(0, 60),
      optionCount: (a.options ?? []).length,
    }));
}

async function lazadaRequired(host, token, categoryId, deadline) {
  try {
    const body = await lazadaGetPatient(host, '/category/attributes/get', token, { primary_category_id: categoryId, language_code: 'en_US' }, deadline);
    return (body.data ?? [])
      .filter((a) => Number(a.is_mandatory) === 1 && !LAZADA_FILLED.has(String(a.name).toLowerCase()))
      .filter((a) => a.attribute_type !== 'sku' || a.is_sale_prop !== 1)
      .map((a) => ({
        name: a.name,
        label: a.label || a.name,
        level: a.attribute_type === 'sku' ? 'sku' : 'product',
        options: (a.options ?? []).map((o) => o.name).filter(Boolean).slice(0, 200),
      }));
  } catch (err) {
    console.warn('[listing-upload] lazada attributes failed', err.message);
    return [];
  }
}

export async function lazadaImage(host, token, url) {
  const payload = JSON.stringify({ Request: { Image: { Url: url } } });
  const body = await lazadaPost(host, '/image/migrate', token, { payload });
  return body.data?.image?.url;
}

// Sends photos one by one and keeps the ones the platform accepts. A photo it
// refuses (e.g. smaller than its minimum size) is skipped, not fatal, unless
// none are accepted.
export async function usablePhotos(sources, max, send) {
  const urls = [];
  let skipped = 0;
  let firstError = null;
  for (const src of [...new Set(sources ?? [])]) {
    if (urls.length >= max) break;
    try {
      const out = await send(src);
      if (out) urls.push(out);
      else skipped += 1;
    } catch (err) {
      skipped += 1;
      firstError ??= err;
      console.warn('[listing-upload] photo skipped', err.message);
    }
  }
  if (urls.length === 0) {
    if (firstError) throw firstError;
    throw badInput('This product has no photos to upload');
  }
  return { urls, skipped };
}

export function cleanText(s, max) {
  return String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function htmlParagraphs(text) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return String(text ?? '')
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => `<p>${esc(l)}</p>`)
    .join('');
}

export function priceFor(v, draft) {
  const pct = Number(draft.priceAdjustPct) || 0;
  const base = Number(v.price) || 0;
  return Math.max(0.01, Math.round(base * (1 + pct / 100) * 100) / 100);
}

export function stockFor(v, draft) {
  if (draft.stockMode === 'set') return Math.max(0, Math.floor(Number(draft.stockValue) || 0));
  return Math.max(0, Math.floor(Number(v.stock) || 0));
}

// Lazada caps an option at 20 characters and dislikes emoji, so options are
// cleaned the same way for the variation list and each SKU's saleProp.
export function lazadaOption(value) {
  const clean = String(value ?? '')
    .replace(/[^\p{L}\p{N}\s()\-+&/.,'#%:x×]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return [...(clean || 'Option')].slice(0, 20).join('').trim();
}

function lazadaTiers(tiers, saleNames) {
  return tiers.map((t, ti) => {
    const seen = new Map();
    const map = new Map();
    for (const o of t.options ?? []) {
      let v = lazadaOption(o);
      if (seen.has(v)) {
        const n = seen.get(v) + 1;
        seen.set(v, n);
        const tag = ` ${n}`;
        v = `${[...v].slice(0, 20 - tag.length).join('').trim()}${tag}`;
      } else seen.set(v, 1);
      map.set(o, v);
    }
    return { name: saleNames?.[ti] || t.name, map, options: [...map.values()] };
  });
}

export function lazadaPayload(draft, imageUrls, variantImageUrls, saleNames = [], { skuDefaults = {} } = {}) {
  const tiers = lazadaTiers(draft.tiers ?? [], saleNames);
  // Lazada wants a photo on every SKU or on none.
  const anyImage = variantImageUrls.some(Boolean);
  const skuImages = draft.variants.map((_, i) => (anyImage ? variantImageUrls[i] || imageUrls[0] : null));
  const attrs = {
    name: cleanText(draft.title, 255),
    description: htmlParagraphs(draft.description) || cleanText(draft.title, 255),
    brand: draft.brand || 'No Brand',
  };
  for (const [k, v] of Object.entries(draft.attributes ?? {})) {
    if (v !== '' && v != null && !(draft.skuAttributes ?? []).includes(k)) attrs[k] = v;
  }
  const product = {
    PrimaryCategory: String(draft.categoryId),
    Images: { Image: imageUrls },
    Attributes: attrs,
    Skus: {
      Sku: draft.variants.map((v, i) => {
        const sku = {
          SellerSku: v.sku || `${draft.itemId}-${i + 1}`,
          quantity: String(stockFor(v, draft)),
          price: String(priceFor(v, draft)),
          package_weight: String(draft.weightKg),
          package_length: String(draft.lengthCm),
          package_width: String(draft.widthCm),
          package_height: String(draft.heightCm),
          package_content: cleanText(draft.title, 100),
        };
        for (const k of draft.skuAttributes ?? []) {
          if (draft.attributes?.[k]) sku[k] = draft.attributes[k];
        }
        // A variation attribute the category requires but the product doesn't
        // vary by (e.g. color_family) gets one allowed value on every SKU.
        const sale = Object.fromEntries(tiers.map((t, ti) => [t.name, t.map.get(v.options[ti]) ?? lazadaOption(v.options[ti])]));
        for (const [k, val] of Object.entries(skuDefaults)) sale[k] ??= val;
        if (Object.keys(sale).length) sku.saleProp = sale;
        if (skuImages[i]) sku.Images = { Image: [skuImages[i]] };
        return sku;
      }),
    },
  };
  const variations = [
    ...tiers.map((t, ti) => ({ name: t.name, hasImage: ti === 0 && anyImage, customize: true, options: { option: t.options } })),
    ...Object.entries(skuDefaults)
      .filter(([k]) => !tiers.some((t) => t.name === k))
      .map(([k, val]) => ({ name: k, hasImage: false, customize: false, options: { option: [val] } })),
  ];
  if (variations.length) {
    product.variation = Object.fromEntries(variations.map((v, i) => [`Variation${i + 1}`, v]));
  }
  return { Request: { Product: product } };
}

async function lazadaUpload(store, draft) {
  const { host, token } = await lazadaContext(store);
  const { urls: imageUrls, skipped } = await usablePhotos(draft.images, 8, async (url) => {
    const out = await lazadaImage(host, token, url);
    await sleep(250);
    return out;
  });
  // One photo per first-option value, as Lazada shows option photos.
  const optionImage = new Map();
  const variantImageUrls = [];
  for (const v of draft.variants) {
    let url = null;
    if (v.image) {
      if (!optionImage.has(v.image)) {
        optionImage.set(v.image, await lazadaImage(host, token, v.image).catch(() => null));
        await sleep(250);
      }
      url = optionImage.get(v.image);
    }
    variantImageUrls.push(url);
  }
  // Keep the product's own variation names (Lazada takes custom ones). A
  // variation attribute the category requires, like color_family, is filled
  // with one allowed value ("MULTICOLOR" where offered) on every SKU.
  const skuDefaults = await lazadaRequiredSaleDefaults(host, token, String(draft.categoryId), draft.tiers ?? []);
  const payload = JSON.stringify(lazadaPayload(draft, imageUrls, variantImageUrls, [], { skuDefaults }));
  const body = await lazadaPost(host, '/product/create', token, { payload }, Date.now() + 40_000);
  return {
    platform: 'lazada',
    productId: String(body.data?.item_id ?? ''),
    skus: (body.data?.sku_list ?? []).length,
    draft: false,
    skippedPhotos: skipped,
  };
}

/* --------------------------------- TikTok --------------------------------- */

export async function tiktokContext(store) {
  const shop = await loadTikTokShop(store);
  const token = await getValidTikTokToken(shop.shop_id);
  return { cipher: shop.shop_cipher, token };
}

export async function tiktokSuggest(store, title) {
  const { cipher, token } = await tiktokContext(store);
  try {
    const data = await tiktokCall('POST', '/product/202309/categories/recommend', cipher, token, {}, {
      product_title: title,
      // All-region (global) shops only accept V2 categories.
      category_version: 'v2',
    });
    const cats = data.data?.categories ?? [];
    const leaf = cats.find((c) => c.is_leaf) ?? cats[cats.length - 1];
    const id = data.data?.leaf_category_id ?? leaf?.id;
    if (!id) return { category: null, required: [] };
    return {
      category: { id: String(id), name: leaf?.name ?? '', path: cats.map((c) => c.name).join(' > ') },
      required: await tiktokRequired(cipher, token, String(id)),
    };
  } catch (err) {
    console.warn('[listing-upload] tiktok category recommend failed', err.message);
    return { category: null, required: [] };
  }
}

async function tiktokImage(cipher, token, url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not read photo (HTTP ${res.status})`);
  return tiktokImageBlob(cipher, token, await res.blob());
}

export async function tiktokImageBlob(cipher, token, blob, full = false) {
  const path = '/product/202309/images/upload';
  const query = { app_key: TIKTOK_APP_KEY, timestamp: String(Math.floor(Date.now() / 1000)) };
  const sign = tiktokSign(path, query);
  const form = new FormData();
  form.append('data', blob, 'image.jpg');
  form.append('use_case', 'MAIN_IMAGE');
  const response = await fetch(`${TIKTOK_API_BASE}${path}?${new URLSearchParams({ ...query, sign })}`, {
    method: 'POST',
    headers: { 'x-tts-access-token': token },
    body: form,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.code !== 0) {
    const err = new Error(`Photo upload: ${data.message || `HTTP ${response.status}`}`);
    err.platformRejected = true;
    throw err;
  }
  return full ? data.data : data.data?.uri;
}

async function tiktokWarehouse(cipher, token) {
  const data = await tiktokCall('GET', '/logistics/202309/warehouses', cipher, token);
  const list = data.data?.warehouses ?? [];
  const pick = list.find((w) => w.is_default && w.type === 'SALES_WAREHOUSE') ?? list.find((w) => w.type === 'SALES_WAREHOUSE') ?? list[0];
  if (!pick) throw badInput('This TikTok shop has no warehouse set up');
  return pick.id;
}

export function tiktokBody(draft, imageUris, warehouseId) {
  const tiers = draft.tiers ?? [];
  return {
    save_mode: 'AS_DRAFT',
    category_version: 'v2',
    title: cleanText(draft.title, 255),
    description: htmlParagraphs(draft.description) || `<p>${cleanText(draft.title, 255)}</p>`,
    category_id: String(draft.categoryId),
    main_images: imageUris.map((uri) => ({ uri })),
    package_weight: { value: String(draft.weightKg), unit: 'KILOGRAM' },
    package_dimensions: {
      length: String(Math.round(draft.lengthCm)),
      width: String(Math.round(draft.widthCm)),
      height: String(Math.round(draft.heightCm)),
      unit: 'CENTIMETER',
    },
    product_attributes: tiktokProductAttributes(draft),
    skus: draft.variants.map((v, i) => ({
      seller_sku: v.sku || `${draft.itemId}-${i + 1}`,
      sales_attributes: tiers.map((t, ti) => ({ name: t.name, value_name: v.options[ti] })),
      price: { amount: priceFor(v, draft).toFixed(2), currency: 'MYR' },
      inventory: [{ warehouse_id: warehouseId, quantity: stockFor(v, draft) }],
    })),
  };
}

async function tiktokReadyBody(store, draft) {
  const { cipher, token } = await tiktokContext(store);
  const { urls: uris, skipped } = await usablePhotos(draft.images, 9, (url) => tiktokImage(cipher, token, url));
  const warehouseId = await tiktokWarehouse(cipher, token);
  return { cipher, token, skipped, body: tiktokBody(draft, uris, warehouseId) };
}

// Asks TikTok to check a listing without creating anything.
export async function checkListing(targetStore, draft) {
  validateDraft(draft);
  if (targetStore.platform !== 'tiktok') throw badInput('Only TikTok listings can be checked before upload');
  const { cipher, token, body } = await tiktokReadyBody(targetStore, draft);
  const checkBody = { ...body };
  delete checkBody.save_mode;
  const data = await tiktokCall('POST', '/product/202309/products/listing_check', cipher, token, {}, checkBody);
  return data.data ?? {};
}

async function tiktokUpload(store, draft) {
  const { cipher, token, body, skipped } = await tiktokReadyBody(store, draft);
  const data = await tiktokCall('POST', '/product/202309/products', cipher, token, {}, body);
  return {
    platform: 'tiktok',
    productId: String(data.data?.product_id ?? ''),
    skus: (data.data?.skus ?? []).length,
    draft: true,
    skippedPhotos: skipped,
  };
}

/* ---------------------------------- Entry ---------------------------------- */

export async function prepareListing(targetStore, masterStore, itemId) {
  if (masterStore.platform !== 'shopee') throw badInput('The store to copy from must be a Shopee store');
  const draft = await shopeeDraft(masterStore, itemId);
  const suggest = targetStore.platform === 'lazada' ? lazadaSuggest : targetStore.platform === 'tiktok' ? tiktokSuggest : null;
  if (!suggest) throw badInput(`Can't upload to ${targetStore.platform} stores`);
  const { category, required } = await suggest(targetStore, draft.title);
  return { ...draft, category, required };
}

export function validateDraft(draft) {
  if (!draft || typeof draft !== 'object') throw badInput('Nothing to upload');
  if (!draft.categoryId) throw badInput('Pick a category first');
  if (!String(draft.title ?? '').trim()) throw badInput('The product needs a title');
  if (!Array.isArray(draft.variants) || draft.variants.length === 0) throw badInput('The product has no variants');
  if (draft.variants.length > 100) throw badInput('More than 100 variants; this platform takes at most 100');
  for (const v of draft.variants) {
    if (!(Number(v.price) > 0)) throw badInput('Every variant needs a price');
  }
}

export async function uploadListing(targetStore, draft) {
  if (targetStore.platform === 'tiktok' && targetStore.ingest_source === 'bigseller') {
    throw badInput('This TikTok store is read through BigSeller, so products can\'t be uploaded to it here.');
  }
  validateDraft(draft);
  if (targetStore.platform === 'lazada') return lazadaUpload(targetStore, draft);
  if (targetStore.platform === 'tiktok') return tiktokUpload(targetStore, draft);
  throw badInput(`Can't upload to ${targetStore.platform} stores`);
}
