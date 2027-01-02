import { ensureFreshToken } from './shopeeSync.js';
import { SHOPEE_PARTNER_ID, SHOPEE_API_BASE, generateSign as shopeeSign } from './shopee.js';
import { LAZADA_APP_KEY, generateSign as lazadaSign } from './lazada.js';
import { shopeeGet, num } from './promotions.js';
import { shopeePost } from './promotionActions.js';
import { lazadaGetPatient, tiktokCall, shopeeModels, lazadaOptions } from './listingCatalog.js';
import {
  shopeeDescription,
  lazadaContext,
  lazadaPost,
  lazadaSuggest,
  tiktokContext,
  tiktokSuggest,
  tiktokImageBlob,
  usablePhotos,
  cleanText,
  htmlParagraphs,
  priceFor,
  stockFor,
  validateDraft,
  uploadListing,
  categoryFields as otherCategoryFields,
} from './listingUpload.js';

// Products page: one product on any connected store, read live, edited in
// place, or copied to another store.
//
//   productDetail(store, id)          -> read only
//   updateProduct(store, id, changes) -> writes only the parts in `changes`
//   createProduct(target, draft)      -> creates one listing
//   uploadPhoto(store, base64, type)  -> puts a phone photo on the platform's
//                                        own image host and returns its URL
//
// Nothing here writes unless the page calls update/create/photo after the
// seller presses a button and confirms.

function badInput(message) {
  const err = new Error(message);
  err.badInput = true;
  return err;
}

function rejected(message) {
  const err = new Error(message);
  err.platformRejected = true;
  return err;
}

// HTML description -> plain text with one line per paragraph.
export function htmlToText(html) {
  return String(html ?? '')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*(p|div|li|h[1-6])\s*>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Variation names from variants' option lists, in first-seen order.
export function tiersFromVariants(variants, names = []) {
  const count = Math.max(0, ...variants.map((v) => v.options.length));
  return Array.from({ length: count }, (_, i) => ({
    name: names[i] || (count === 1 ? 'Variation' : `Variation ${i + 1}`),
    options: [...new Set(variants.map((v) => v.options[i]).filter(Boolean))],
  }));
}

/* ================================ Detail ================================ */

async function shopeeItem(store, id) {
  const fresh = await ensureFreshToken(store);
  const base = await shopeeGet(fresh, '/api/v2/product/get_item_base_info', {
    item_id_list: id,
    need_tax_info: false,
    need_complaint_policy: false,
  });
  const item = base.response?.item_list?.[0];
  if (!item) throw badInput(`Product ${id} was not found on this Shopee store`);
  let models = null;
  if (item.has_model) {
    const data = await shopeeGet(fresh, '/api/v2/product/get_model_list', { item_id: id });
    models = data.response;
  }
  return { fresh, item, models };
}

export function shopeeDetailFrom(store, item, models) {
  const tiers = (models?.tier_variation ?? []).map((t) => ({
    name: t.name,
    options: (t.option_list ?? []).map((o) => o.option),
    images: (t.option_list ?? []).map((o) => o.image?.image_url ?? null),
  }));
  const rows = shopeeModels(models, item);
  const rawModels = models?.model ?? [];
  const variants = rows.map((r, i) => {
    const m = rawModels[i];
    const image = m ? (m.tier_index ?? []).map((idx, ti) => tiers[ti]?.images?.[idx]).find(Boolean) ?? null : null;
    return {
      id: r.id,
      sku: r.sku,
      options: r.options,
      // Shopee's update_price sets the normal (original) price; a running
      // discount shows as the lower current price.
      price: r.originalPrice ?? r.price,
      salePrice: r.price != null && r.originalPrice != null && r.price < r.originalPrice ? r.price : null,
      stock: r.stock ?? 0,
      image,
    };
  });
  const status = item.item_status ?? null;
  return {
    platform: 'shopee',
    storeId: store.id,
    id: String(item.item_id),
    title: item.item_name ?? '',
    description: shopeeDescription(item),
    descriptionExtended: item.description_type === 'extended',
    images: item.image?.image_url_list ?? [],
    category: item.category_id ? { id: String(item.category_id), name: null } : null,
    brand: item.brand?.original_brand_name ?? null,
    status,
    listed: status === 'NORMAL',
    canToggleListed: status === 'NORMAL' || status === 'UNLIST',
    weightKg: num(item.weight),
    lengthCm: num(item.dimension?.package_length),
    widthCm: num(item.dimension?.package_width),
    heightCm: num(item.dimension?.package_height),
    tiers: tiers.map(({ name, options }) => ({ name, options })),
    variants,
    url: `https://shopee.com.my/product/${store.shop_id}/${item.item_id}`,
    hasSalePrice: false,
  };
}

async function shopeeDetail(store, id) {
  const { item, models } = await shopeeItem(store, id);
  return shopeeDetailFrom(store, item, models);
}

export function lazadaDetailFrom(store, p) {
  const skus = p.skus ?? [];
  const saleNames = [];
  const variants = skus.map((s) => {
    if (s.saleProp && typeof s.saleProp === 'object') {
      Object.keys(s.saleProp).forEach((k, i) => {
        saleNames[i] ??= k;
      });
    }
    return {
      id: String(s.SkuId ?? s.sku_id),
      sku: s.SellerSku ?? null,
      options: lazadaOptions(s),
      price: num(s.price),
      salePrice: num(s.special_price) || null,
      stock: num(s.quantity) ?? 0,
      image: s.Images?.[0] ?? null,
      status: s.Status ?? null,
    };
  });
  const first = skus[0] ?? {};
  const niceName = (k) => String(k).replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  return {
    platform: 'lazada',
    storeId: store.id,
    id: String(p.item_id),
    title: p.attributes?.name ?? '',
    description: htmlToText(p.attributes?.description ?? p.attributes?.short_description ?? ''),
    descriptionExtended: false,
    images: (p.images ?? []).filter(Boolean),
    category: p.primary_category != null ? { id: String(p.primary_category), name: null } : null,
    brand: p.attributes?.brand ?? null,
    status: p.status ?? first.Status ?? null,
    listed: String(p.status ?? first.Status ?? '').toLowerCase() === 'active',
    canToggleListed: false,
    weightKg: num(first.package_weight),
    lengthCm: num(first.package_length),
    widthCm: num(first.package_width),
    heightCm: num(first.package_height),
    tiers: tiersFromVariants(variants, saleNames.map(niceName)),
    variants,
    url: first.Url ?? null,
    hasSalePrice: true,
  };
}

async function lazadaDetail(store, id) {
  const { host, token } = await lazadaContext(store);
  const body = await lazadaGetPatient(host, '/product/item/get', token, { item_id: id }, Date.now() + 20_000);
  if (!body.data?.item_id) throw badInput(`Product ${id} was not found on this Lazada store`);
  return lazadaDetailFrom(store, body.data);
}

export function tiktokDetailFrom(store, p) {
  const skus = p.skus ?? [];
  const names = [];
  const variants = skus.map((s) => {
    (s.sales_attributes ?? []).forEach((a, i) => {
      names[i] ??= a.name;
    });
    return {
      id: String(s.id),
      sku: s.seller_sku || null,
      options: (s.sales_attributes ?? []).map((a) => a.value_name).filter(Boolean),
      price: num(s.price?.sale_price) ?? num(s.price?.tax_exclusive_price),
      salePrice: null,
      stock: (s.inventory ?? []).reduce((sum, i) => sum + (num(i.quantity) ?? 0), 0),
      warehouseId: s.inventory?.[0]?.warehouse_id ?? null,
      image: (s.sales_attributes ?? []).map((a) => a.sku_img?.urls?.[0]).find(Boolean) ?? null,
    };
  });
  const chain = p.category_chains ?? [];
  const leaf = chain.find((c) => c.is_leaf) ?? chain[chain.length - 1];
  const weight = num(p.package_weight?.value);
  const weightKg = weight == null ? null : String(p.package_weight?.unit).toUpperCase() === 'GRAM' ? weight / 1000 : weight;
  const status = p.status ?? null;
  return {
    platform: 'tiktok',
    storeId: store.id,
    id: String(p.id),
    title: p.title ?? '',
    description: htmlToText(p.description ?? ''),
    descriptionExtended: false,
    images: (p.main_images ?? []).map((i) => i.urls?.[0]).filter(Boolean),
    category: leaf ? { id: String(leaf.id), name: chain.map((c) => c.local_name ?? c.name).filter(Boolean).join(' > ') } : null,
    brand: p.brand?.name ?? null,
    status,
    listed: status === 'ACTIVATE',
    canToggleListed: ['ACTIVATE', 'SELLER_DEACTIVATED', 'DRAFT'].includes(status),
    weightKg,
    lengthCm: num(p.package_dimensions?.length),
    widthCm: num(p.package_dimensions?.width),
    heightCm: num(p.package_dimensions?.height),
    tiers: tiersFromVariants(variants, names),
    variants,
    url: null,
    hasSalePrice: false,
  };
}

async function tiktokDetail(store, id) {
  const { cipher, token } = await tiktokContext(store);
  const data = await tiktokCall('GET', `/product/202309/products/${id}`, cipher, token);
  if (!data.data?.id) throw badInput(`Product ${id} was not found on this TikTok store`);
  return tiktokDetailFrom(store, data.data);
}

function assertWritable(store) {
  if (store.platform === 'tiktok' && store.ingest_source === 'bigseller') {
    throw badInput('This TikTok store is read through BigSeller, so its products can\'t be changed here.');
  }
}

export async function productDetail(store, id) {
  if (!id) throw badInput('Which product?');
  if (store.platform === 'tiktok' && store.ingest_source === 'bigseller') {
    throw badInput('This TikTok store is read through BigSeller, so its products can\'t be read here.');
  }
  if (store.platform === 'shopee') return shopeeDetail(store, String(id));
  if (store.platform === 'lazada') return lazadaDetail(store, String(id));
  if (store.platform === 'tiktok') return tiktokDetail(store, String(id));
  throw badInput(`Products on ${store.platform} stores can't be read here`);
}

/* ================================ Update ================================ */

// changes: { title?, description?, variants?: [{ id, price?, salePrice?, stock? }], listed? }
// Each part is sent on its own, so one refused part doesn't stop the others.
// Returns [{ part, ok, error? }].

function cleanVariantChanges(list) {
  return (Array.isArray(list) ? list : [])
    .map((v) => ({
      id: String(v.id ?? ''),
      price: v.price === undefined || v.price === '' ? undefined : Number(v.price),
      salePrice: v.salePrice === undefined ? undefined : v.salePrice === '' || v.salePrice === null ? null : Number(v.salePrice),
      stock: v.stock === undefined || v.stock === '' ? undefined : Number(v.stock),
    }))
    .filter((v) => v.id);
}

export function validateChanges(changes) {
  if (!changes || typeof changes !== 'object') throw badInput('Nothing to save');
  if (changes.title !== undefined && !String(changes.title).trim()) throw badInput('The title can\'t be empty');
  for (const v of cleanVariantChanges(changes.variants)) {
    if (v.price !== undefined && !(v.price > 0)) throw badInput('Every price must be more than 0');
    if (v.salePrice != null && !(v.salePrice > 0)) throw badInput('A sale price must be more than 0');
    if (v.stock !== undefined && !(Number.isInteger(v.stock) && v.stock >= 0)) throw badInput('Stock must be a whole number, 0 or more');
  }
}

async function runPart(results, part, fn) {
  try {
    await fn();
    results.push({ part, ok: true });
  } catch (err) {
    console.error('[products] update part failed', part, err.message);
    results.push({ part, ok: false, error: err.message });
  }
}

// Shopee answers per-model problems inside a 200 response.
function shopeeFailures(data) {
  const list = data?.response?.failure_list ?? [];
  if (list.length) throw rejected(list.map((f) => f.failed_reason || f.fail_reason || 'refused').join('; '));
}

async function shopeeUpdate(store, id, changes) {
  const results = [];
  const fresh = await ensureFreshToken(store);
  const itemId = Number(id);
  const variants = cleanVariantChanges(changes.variants);
  // A product with no variations has one row whose id is the item id.
  const modelIdOf = (vid) => (String(vid) === String(id) ? 0 : Number(vid));

  if (changes.title !== undefined || changes.description !== undefined) {
    await runPart(results, 'details', async () => {
      const body = { item_id: itemId };
      if (changes.title !== undefined) body.item_name = cleanText(changes.title, 120);
      if (changes.description !== undefined) {
        const base = await shopeeGet(fresh, '/api/v2/product/get_item_base_info', { item_id_list: id });
        const item = base.response?.item_list?.[0];
        if (item?.description_type === 'extended') {
          // Keep the description's photos; swap its text for the new text.
          const fields = item.description_info?.extended_description?.field_list ?? [];
          body.description_type = 'extended';
          body.description_info = {
            extended_description: {
              field_list: [{ field_type: 'text', text: String(changes.description) }, ...fields.filter((f) => f.field_type === 'image')],
            },
          };
        } else {
          body.description = String(changes.description);
        }
      }
      await shopeePost(fresh, '/api/v2/product/update_item', body);
    });
  }

  const priced = variants.filter((v) => v.price !== undefined);
  if (priced.length) {
    await runPart(results, 'price', async () => {
      const data = await shopeePost(fresh, '/api/v2/product/update_price', {
        item_id: itemId,
        price_list: priced.map((v) => ({ model_id: modelIdOf(v.id), original_price: v.price })),
      });
      shopeeFailures(data);
    });
  }

  const stocked = variants.filter((v) => v.stock !== undefined);
  if (stocked.length) {
    await runPart(results, 'stock', async () => {
      const data = await shopeePost(fresh, '/api/v2/product/update_stock', {
        item_id: itemId,
        stock_list: stocked.map((v) => ({ model_id: modelIdOf(v.id), seller_stock: [{ stock: v.stock }] })),
      });
      shopeeFailures(data);
    });
  }

  if (changes.listed !== undefined) {
    await runPart(results, 'listed', async () => {
      const data = await shopeePost(fresh, '/api/v2/product/unlist_item', {
        item_list: [{ item_id: itemId, unlist: !changes.listed }],
      });
      const fails = data?.response?.failure_list ?? [];
      if (fails.length) throw rejected(fails.map((f) => f.failed_reason || 'refused').join('; '));
    });
  }
  return results;
}

async function lazadaUpdate(store, id, changes) {
  const results = [];
  const { host, token } = await lazadaContext(store);
  const current = await lazadaGetPatient(host, '/product/item/get', token, { item_id: id }, Date.now() + 20_000);
  const skus = current.data?.skus ?? [];
  const skuOf = (vid) => skus.find((s) => String(s.SkuId) === String(vid));
  const variants = cleanVariantChanges(changes.variants);

  if (changes.title !== undefined || changes.description !== undefined) {
    await runPart(results, 'details', async () => {
      const attrs = {};
      if (changes.title !== undefined) attrs.name = cleanText(changes.title, 255);
      if (changes.description !== undefined) attrs.description = htmlParagraphs(changes.description) || cleanText(changes.title ?? current.data?.attributes?.name, 255);
      const payload = {
        Request: {
          Product: {
            ItemId: String(id),
            Attributes: attrs,
            Skus: { Sku: skus.map((s) => ({ SkuId: String(s.SkuId), SellerSku: s.SellerSku })) },
          },
        },
      };
      await lazadaPost(host, '/product/update', token, { payload: JSON.stringify(payload) });
    });
  }

  const touched = variants.filter((v) => v.price !== undefined || v.salePrice !== undefined || v.stock !== undefined);
  if (touched.length) {
    await runPart(results, 'price_stock', async () => {
      const list = touched.map((v) => {
        const s = skuOf(v.id);
        if (!s) throw badInput(`Variant ${v.id} is no longer on this product`);
        const row = { ItemId: String(id), SkuId: String(s.SkuId), SellerSku: s.SellerSku };
        if (v.price !== undefined) row.Price = String(v.price);
        if (v.salePrice !== undefined && v.salePrice !== null) row.SalePrice = String(v.salePrice);
        if (v.stock !== undefined) row.Quantity = String(v.stock);
        return row;
      });
      const payload = { Request: { Product: { Skus: { Sku: list } } } };
      await lazadaPost(host, '/product/price_quantity/update', token, { payload: JSON.stringify(payload) });
    });
  }
  return results;
}

async function tiktokUpdate(store, id, changes) {
  const results = [];
  const { cipher, token } = await tiktokContext(store);
  const variants = cleanVariantChanges(changes.variants);

  if (changes.title !== undefined || changes.description !== undefined) {
    await runPart(results, 'details', async () => {
      const body = {};
      if (changes.title !== undefined) body.title = cleanText(changes.title, 255);
      if (changes.description !== undefined) body.description = htmlParagraphs(changes.description) || `<p>${cleanText(changes.title ?? '', 255)}</p>`;
      await tiktokCall('POST', `/product/202309/products/${id}/partial_edit`, cipher, token, {}, body);
    });
  }

  const priced = variants.filter((v) => v.price !== undefined);
  if (priced.length) {
    await runPart(results, 'price', async () => {
      await tiktokCall('POST', `/product/202309/products/${id}/prices/update`, cipher, token, {}, {
        skus: priced.map((v) => ({ id: v.id, price: { amount: v.price.toFixed(2), currency: 'MYR' } })),
      });
    });
  }

  const stocked = variants.filter((v) => v.stock !== undefined);
  if (stocked.length) {
    await runPart(results, 'stock', async () => {
      const detail = await tiktokCall('GET', `/product/202309/products/${id}`, cipher, token);
      const skus = detail.data?.skus ?? [];
      await tiktokCall('POST', `/product/202309/products/${id}/inventory/update`, cipher, token, {}, {
        skus: stocked.map((v) => {
          const s = skus.find((x) => String(x.id) === v.id);
          const warehouseId = s?.inventory?.[0]?.warehouse_id;
          if (!warehouseId) throw badInput(`No warehouse found for variant ${v.id}`);
          return { id: v.id, inventory: [{ warehouse_id: warehouseId, quantity: v.stock }] };
        }),
      });
    });
  }

  if (changes.listed !== undefined) {
    await runPart(results, 'listed', async () => {
      const path = changes.listed ? '/product/202309/products/activate' : '/product/202309/products/deactivate';
      const data = await tiktokCall('POST', path, cipher, token, {}, { product_ids: [String(id)] });
      const errs = data.data?.errors ?? [];
      if (errs.length) throw rejected(errs.map((e) => e.message || e.code).join('; '));
    });
  }
  return results;
}

export async function updateProduct(store, id, changes) {
  assertWritable(store);
  if (!id) throw badInput('Which product?');
  validateChanges(changes);
  if (store.platform === 'shopee') return shopeeUpdate(store, String(id), changes);
  if (store.platform === 'lazada') {
    if (changes.listed !== undefined) throw badInput('Switching a Lazada product on or off isn\'t supported here yet');
    return lazadaUpdate(store, String(id), changes);
  }
  if (store.platform === 'tiktok') return tiktokUpdate(store, String(id), changes);
  throw badInput(`Products on ${store.platform} stores can't be changed here`);
}

/* ============================ Copy: source draft ============================ */

// Same draft shape as listingUpload's shopeeDraftFromItem, from any platform.
export function draftFromDetail(d) {
  return {
    itemId: d.id,
    title: d.title,
    description: d.description,
    images: d.images,
    tiers: d.tiers,
    variants: d.variants.map((v) => ({
      sku: v.sku,
      options: v.options,
      price: v.price,
      stock: v.stock,
      image: v.image,
    })),
    weightKg: d.weightKg || 0.5,
    lengthCm: d.lengthCm || 10,
    widthCm: d.widthCm || 10,
    heightCm: d.heightCm || 10,
  };
}

export async function suggestFor(targetStore, title) {
  if (targetStore.platform === 'lazada') return lazadaSuggest(targetStore, title);
  if (targetStore.platform === 'tiktok') return tiktokSuggest(targetStore, title);
  if (targetStore.platform === 'shopee') return shopeeSuggest(targetStore, title);
  throw badInput(`Can't add products to ${targetStore.platform} stores`);
}

/* ============================ Shopee: categories ============================ */

let shopeeCategoryCache = null;

async function shopeeCategories(fresh) {
  if (shopeeCategoryCache && Date.now() - shopeeCategoryCache.at < 6 * 3600_000) return shopeeCategoryCache.map;
  const data = await shopeeGet(fresh, '/api/v2/product/get_category', { language: 'en' });
  const map = new Map();
  for (const c of data.response?.category_list ?? []) {
    map.set(String(c.category_id), {
      id: String(c.category_id),
      parent: c.parent_category_id ? String(c.parent_category_id) : null,
      name: c.display_category_name || c.original_category_name || String(c.category_id),
      leaf: !c.has_children,
    });
  }
  shopeeCategoryCache = { at: Date.now(), map };
  return map;
}

function categoryPath(map, id) {
  const names = [];
  let cur = map.get(String(id));
  let guard = 0;
  while (cur && guard++ < 10) {
    names.unshift(cur.name);
    cur = cur.parent ? map.get(cur.parent) : null;
  }
  return names.join(' > ');
}

// Shopee's attribute list for a category, in the same shape as the Lazada and
// TikTok required fields. Brand is its own field (brand_id 0 = No brand).
export function shopeeAttributesFrom(tree) {
  return (tree ?? [])
    .filter((a) => a.mandatory || a.is_mandatory)
    .map((a) => {
      const values = (a.attribute_value_list ?? []).map((v) => ({
        id: String(v.value_id),
        name: v.display_value_name || v.name || v.original_value_name || String(v.value_id),
      }));
      const inputType = a.attribute_info?.input_type ?? a.input_type;
      return {
        name: String(a.attribute_id),
        label: a.display_attribute_name || a.name || a.original_attribute_name || String(a.attribute_id),
        level: 'product',
        options: values.map((v) => v.name).slice(0, 200),
        values: values.slice(0, 200),
        // Free text where Shopee takes it (text field or combo box) or no list.
        custom: values.length === 0 || [3, 4, 5, 'TEXT_FILED', 'COMBO_BOX', 'MULTIPLE_SELECT_COMBO_BOX'].includes(inputType),
      };
    });
}

async function shopeeRequired(fresh, categoryId) {
  let required = [];
  try {
    const data = await shopeeGet(fresh, '/api/v2/product/get_attribute_tree', { category_id_list: categoryId, language: 'en' });
    const entry = (data.response?.list ?? [])[0];
    required = shopeeAttributesFrom(entry?.attribute_tree ?? []);
  } catch (err) {
    console.warn('[products] shopee attribute tree failed, trying get_attributes', err.message);
    try {
      const data = await shopeeGet(fresh, '/api/v2/product/get_attributes', { category_id: categoryId, language: 'en' });
      required = shopeeAttributesFrom(data.response?.attribute_list ?? []);
    } catch (err2) {
      console.warn('[products] shopee attributes failed', err2.message);
    }
  }
  // Brand: offered as a choice; "No brand" is always first and the default.
  let brands = [];
  try {
    const data = await shopeeGet(fresh, '/api/v2/product/get_brand_list', { category_id: categoryId, status: 1, offset: 0, page_size: 100 });
    brands = (data.response?.brand_list ?? []).map((b) => ({ id: String(b.brand_id), name: b.display_brand_name || b.original_brand_name }));
  } catch (err) {
    console.warn('[products] shopee brand list failed', err.message);
  }
  required.unshift({
    name: '__brand',
    label: 'Brand',
    level: 'product',
    options: ['No brand', ...brands.map((b) => b.name)],
    values: [{ id: '0', name: 'No brand' }, ...brands],
    custom: false,
    defaultValue: 'No brand',
  });
  return required;
}

async function shopeeSuggest(store, title) {
  const fresh = await ensureFreshToken(store);
  let category = null;
  try {
    const data = await shopeeGet(fresh, '/api/v2/product/category_recommend', { item_name: cleanText(title, 120) });
    const id = (data.response?.category_id ?? [])[0];
    if (id) {
      const map = await shopeeCategories(fresh).catch(() => new Map());
      category = { id: String(id), name: map.get(String(id))?.name ?? '', path: categoryPath(map, id) };
    }
  } catch (err) {
    console.warn('[products] shopee category recommend failed', err.message);
  }
  const required = category ? await shopeeRequired(fresh, category.id) : [];
  return { category, required };
}

export async function categoryFieldsFor(targetStore, categoryId) {
  if (targetStore.platform === 'shopee') {
    if (!categoryId) return [];
    const fresh = await ensureFreshToken(targetStore);
    return shopeeRequired(fresh, String(categoryId));
  }
  return otherCategoryFields(targetStore, categoryId);
}

// Category search by name, for when no suggestion fits (Shopee only; the
// others pick from suggestions or "same as" listings).
export async function searchCategories(targetStore, query) {
  if (targetStore.platform !== 'shopee') return [];
  const fresh = await ensureFreshToken(targetStore);
  const map = await shopeeCategories(fresh);
  const q = String(query ?? '').toLowerCase().trim();
  if (q.length < 2) return [];
  const out = [];
  for (const c of map.values()) {
    if (!c.leaf || !c.name.toLowerCase().includes(q)) continue;
    out.push({ id: c.id, path: categoryPath(map, c.id) });
    if (out.length >= 30) break;
  }
  return out;
}

/* ============================== Shopee: create ============================== */

function shopeeUploadUrl(path, { shopLevel, store } = {}) {
  const timestamp = Math.floor(Date.now() / 1000);
  const params = { partner_id: SHOPEE_PARTNER_ID, timestamp: String(timestamp) };
  if (shopLevel) {
    params.access_token = store.access_token;
    params.shop_id = String(store.shop_id);
    params.sign = shopeeSign(path, timestamp, store.access_token, store.shop_id);
  } else {
    params.sign = shopeeSign(path, timestamp);
  }
  return `${SHOPEE_API_BASE}${path}?${new URLSearchParams(params)}`;
}

// Shopee's media space: upload_image is signed as a public call; a shop-level
// signature is tried if Shopee refuses the first.
async function shopeeImageBlob(fresh, blob) {
  const path = '/api/v2/media_space/upload_image';
  let lastError = null;
  for (const shopLevel of [false, true]) {
    const form = new FormData();
    form.append('image', blob, 'image.jpg');
    const res = await fetch(shopeeUploadUrl(path, { shopLevel, store: fresh }), { method: 'POST', body: form });
    const data = await res.json().catch(() => ({}));
    if (res.ok && !data.error) {
      const info = data.response?.image_info ?? data.response?.image_info_list?.[0]?.image_info ?? {};
      const url = (info.image_url_list ?? []).find((u) => /MY/i.test(u.image_url_region ?? ''))?.image_url ?? info.image_url_list?.[0]?.image_url ?? null;
      if (info.image_id) return { imageId: info.image_id, url };
    }
    lastError = data.message || data.error || `HTTP ${res.status}`;
  }
  throw rejected(`Photo upload: ${lastError}`);
}

async function shopeeImageFromUrl(fresh, url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not read photo (HTTP ${res.status})`);
  return shopeeImageBlob(fresh, await res.blob());
}

// Shopee caps a variation name at 14 and an option at 20 characters.
export function shopeeOption(value, max = 20) {
  const clean = String(value ?? '')
    .replace(/[^\p{L}\p{N}\s()\-+&/.,'#%:x×]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return [...(clean || 'Option')].slice(0, max).join('').trim();
}

export function shopeeTierPlan(tiers) {
  return (tiers ?? []).map((t) => {
    const seen = new Map();
    const map = new Map();
    for (const o of t.options ?? []) {
      let v = shopeeOption(o);
      if (seen.has(v)) {
        const n = seen.get(v) + 1;
        seen.set(v, n);
        const tag = ` ${n}`;
        v = `${[...v].slice(0, 20 - tag.length).join('').trim()}${tag}`;
      } else seen.set(v, 1);
      map.set(o, v);
    }
    return { name: shopeeOption(t.name || 'Variation', 14), map, options: [...map.values()] };
  });
}

export function shopeeAttributeList(draft) {
  const out = [];
  for (const r of draft.required ?? []) {
    if (r.name === '__brand') continue;
    const value = draft.attributes?.[r.name];
    if (value === '' || value == null) continue;
    const known = (r.values ?? []).find((v) => v.name === value);
    out.push({
      attribute_id: Number(r.name),
      attribute_value_list: [known ? { value_id: Number(known.id) } : { value_id: 0, original_value_name: String(value) }],
    });
  }
  return out;
}

function shopeeBrand(draft) {
  const r = (draft.required ?? []).find((x) => x.name === '__brand');
  const value = draft.attributes?.__brand;
  const known = r?.values?.find((v) => v.name === value);
  if (known && known.id !== '0') return { brand_id: Number(known.id), original_brand_name: known.name };
  return { brand_id: 0, original_brand_name: 'NoBrand' };
}

// The store's own delivery channels, read from one of its listings so the new
// product ships the same way; the channel list is the fallback.
async function shopeeLogistics(fresh) {
  try {
    const list = await shopeeGet(fresh, '/api/v2/product/get_item_list', { offset: 0, page_size: 5, item_status: 'NORMAL' });
    const ids = (list.response?.item ?? []).map((i) => i.item_id);
    if (ids.length) {
      const base = await shopeeGet(fresh, '/api/v2/product/get_item_base_info', { item_id_list: ids.join(',') });
      for (const item of base.response?.item_list ?? []) {
        const on = (item.logistic_info ?? []).filter((l) => l.enabled);
        if (on.length) return on.map((l) => ({ logistic_id: l.logistic_id, enabled: true }));
      }
    }
  } catch (err) {
    console.warn('[products] shopee logistics from listing failed', err.message);
  }
  const data = await shopeeGet(fresh, '/api/v2/logistics/get_channel_list');
  const on = (data.response?.logistics_channel_list ?? []).filter((c) => c.enabled && !c.mask_channel_id);
  if (!on.length) throw badInput('This Shopee store has no delivery channel switched on');
  return on.map((c) => ({ logistic_id: c.logistics_channel_id, enabled: true }));
}

async function shopeeCreate(store, draft) {
  const fresh = await ensureFreshToken(store);
  const { urls: imageIds, skipped } = await usablePhotos(draft.images, 9, async (url) => (await shopeeImageFromUrl(fresh, url)).imageId);
  const logistic = await shopeeLogistics(fresh);
  const tiers = shopeeTierPlan(draft.tiers ?? []);
  const hasTiers = tiers.length > 0 && draft.variants.some((v) => v.options.length);
  const first = draft.variants[0];
  const listNow = draft.listNow !== false;

  const body = {
    item_name: cleanText(draft.title, 120),
    description: String(draft.description || draft.title || '').slice(0, 3000),
    original_price: priceFor(first, draft),
    seller_stock: [{ stock: hasTiers ? 0 : stockFor(first, draft) }],
    weight: Number(draft.weightKg) || 0.5,
    dimension: {
      package_length: Math.max(1, Math.round(Number(draft.lengthCm) || 10)),
      package_width: Math.max(1, Math.round(Number(draft.widthCm) || 10)),
      package_height: Math.max(1, Math.round(Number(draft.heightCm) || 10)),
    },
    image: { image_id_list: imageIds },
    logistic_info: logistic,
    category_id: Number(draft.categoryId),
    attribute_list: shopeeAttributeList(draft),
    brand: shopeeBrand(draft),
    condition: 'NEW',
    // Hidden until the variations are on; listed afterwards if asked.
    item_status: hasTiers || !listNow ? 'UNLIST' : 'NORMAL',
  };
  if (!hasTiers && first.sku) body.item_sku = String(first.sku).slice(0, 100);

  const created = await shopeePost(fresh, '/api/v2/product/add_item', body);
  const itemId = created.response?.item_id;
  if (!itemId) throw rejected('Shopee did not return the new product id');

  if (hasTiers) {
    try {
      // Option photos on the first variation, when every option has one.
      const optionImages = new Map();
      for (const v of draft.variants) {
        const key = v.options[0];
        if (v.image && key != null && !optionImages.has(key)) optionImages.set(key, v.image);
      }
      const firstTier = draft.tiers[0];
      const withImages = firstTier.options.every((o) => optionImages.has(o));
      const imageIdFor = new Map();
      if (withImages) {
        for (const [opt, url] of optionImages) {
          const out = await shopeeImageFromUrl(fresh, url).catch(() => null);
          if (!out) {
            imageIdFor.clear();
            break;
          }
          imageIdFor.set(opt, out.imageId);
        }
      }
      const tierVariation = tiers.map((t, ti) => ({
        name: t.name,
        option_list: draft.tiers[ti].options.map((o) => {
          const entry = { option: t.map.get(o) };
          if (ti === 0 && imageIdFor.size === draft.tiers[0].options.length) entry.image = { image_id: imageIdFor.get(o) };
          return entry;
        }),
      }));
      const model = draft.variants.map((v, i) => ({
        tier_index: draft.tiers.map((t, ti) => Math.max(0, t.options.indexOf(v.options[ti]))),
        original_price: priceFor(v, draft),
        model_sku: v.sku ? String(v.sku).slice(0, 100) : `${draft.itemId || 'NEW'}-${i + 1}`,
        seller_stock: [{ stock: stockFor(v, draft) }],
      }));
      await shopeePost(fresh, '/api/v2/product/init_tier_variation', { item_id: itemId, tier_variation: tierVariation, model });
    } catch (err) {
      // Don't leave a half product behind: it was created hidden a moment ago.
      await shopeePost(fresh, '/api/v2/product/delete_item', { item_id: itemId }).catch((e) =>
        console.error('[products] cleanup of half-made shopee item failed', itemId, e.message)
      );
      throw rejected(`Variations refused, so the product was not kept: ${err.message}`);
    }
    if (listNow) {
      await shopeePost(fresh, '/api/v2/product/unlist_item', { item_list: [{ item_id: itemId, unlist: false }] }).catch((e) =>
        console.warn('[products] listing new shopee item failed', itemId, e.message)
      );
    }
  }
  return { platform: 'shopee', productId: String(itemId), skus: draft.variants.length, draft: false, hidden: !listNow, skippedPhotos: skipped };
}

export async function createProduct(targetStore, draft) {
  assertWritable(targetStore);
  if (targetStore.platform === 'shopee') {
    validateDraft(draft);
    if (draft.variants.length > 50) throw badInput('Shopee takes at most 50 variants');
    if ((draft.tiers ?? []).length > 2) throw badInput('Shopee takes at most 2 variation types');
    return shopeeCreate(targetStore, draft);
  }
  return uploadListing(targetStore, draft);
}

/* ============================== Phone photos ============================== */

const MAX_PHOTO_BYTES = 3_000_000;

async function lazadaImageBlob(store, blob) {
  const { host, token } = await lazadaContext(store);
  const path = '/image/upload';
  const params = { app_key: LAZADA_APP_KEY, access_token: token, sign_method: 'sha256', timestamp: String(Date.now()) };
  const sign = lazadaSign(path, params);
  const form = new FormData();
  form.append('image', blob, 'image.jpg');
  const res = await fetch(`${host}${path}?${new URLSearchParams({ ...params, sign })}`, { method: 'POST', body: form });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || String(body.code) !== '0') throw rejected(`Photo upload: ${body.message || body.code || `HTTP ${res.status}`}`);
  return body.data?.image?.url;
}

export async function uploadPhoto(store, base64, type = 'image/jpeg') {
  assertWritable(store);
  const buf = Buffer.from(String(base64 ?? '').replace(/^data:[^,]*,/, ''), 'base64');
  if (!buf.length) throw badInput('No photo received');
  if (buf.length > MAX_PHOTO_BYTES) throw badInput('Photo is too big (over 3 MB)');
  if (!/^image\/(jpeg|png|webp)$/.test(type)) throw badInput('Only JPG, PNG or WebP photos');
  const blob = new Blob([buf], { type });
  let url;
  if (store.platform === 'shopee') url = (await shopeeImageBlob(await ensureFreshToken(store), blob)).url;
  else if (store.platform === 'lazada') url = await lazadaImageBlob(store, blob);
  else if (store.platform === 'tiktok') {
    const { cipher, token } = await tiktokContext(store);
    const out = await tiktokImageBlob(cipher, token, blob, true);
    url = out?.url ?? null;
  } else throw badInput(`Photos can't be sent to ${store.platform} stores`);
  if (!url) throw rejected('The platform took the photo but returned no link to it');
  return { url };
}

