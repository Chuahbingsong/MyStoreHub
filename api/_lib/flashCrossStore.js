import { supabaseAdmin } from './supabaseAdmin.js';
import { ensureFreshToken } from './shopeeSync.js';
import { shopeeGet, mapLimit, num } from './promotions.js';
import { shopeeModels } from './listingCatalog.js';
import { selectAllPaged } from './supabaseSelect.js';
import {
  normSku,
  similarity,
  productSkus,
  pairVariants,
  NAME_MATCH,
  POSSIBLE_MATCH,
} from '../../src/lib/listingCompare.js';

// Flash Deals: copy one store's session into ANOTHER Shopee store.
//
// Item and variant ids differ per shop, so a session cannot be sent as is. The
// plan maps each enabled source variant to the target shop's own listing:
//   product -> a seller SKU shared by both (most shared wins), else a title
//              at least NAME_MATCH alike (listingCompare's rules);
//   variant -> listingCompare.pairVariants (SKU, same options, close text).
//
// Prices are the SOURCE session's promo prices, unchanged. The quota is the
// source quota, lowered to the target variant's stock when that is smaller.
// A variant is left out (with a reason) when the target store lacks it, has
// no stock, or its normal (original) price is not above the promo price.
//
// READ ONLY. The write still goes through copyFlashSale with this payload.

const CANDIDATES_BY_NAME = 3;
const SHOPEE_BASE_BATCH = 50;

function clean(s) {
  const v = s == null ? '' : String(s).trim();
  return v || null;
}

/** Live product + variants for a few item ids of one shop, by id. */
export async function readShopeeProducts(store, itemIds, deadline) {
  const out = new Map();
  const ids = [...new Set(itemIds.map(String))];
  const base = [];
  for (let i = 0; i < ids.length; i += SHOPEE_BASE_BATCH) {
    if (Date.now() >= deadline) throw new Error('ran out of time reading products from Shopee');
    const data = await shopeeGet(store, '/api/v2/product/get_item_base_info', {
      item_id_list: ids.slice(i, i + SHOPEE_BASE_BATCH).join(','),
    });
    base.push(...(data.response?.item_list ?? []));
  }
  await mapLimit(base, 6, async (item) => {
    let models = null;
    if (item.has_model) {
      if (Date.now() >= deadline) throw new Error('ran out of time reading variants from Shopee');
      const data = await shopeeGet(store, '/api/v2/product/get_model_list', { item_id: item.item_id });
      models = data.response;
    }
    const variants = shopeeModels(models, item).map((v) => ({ ...v, plain: !item.has_model }));
    out.set(String(item.item_id), {
      id: String(item.item_id),
      title: item.item_name ?? '',
      sku: clean(item.item_sku),
      status: item.item_status ?? null,
      variants,
    });
  });
  return out;
}

/** Source session's ENABLED variants (same rule as a same-store copy). */
export async function loadSourceRows(sourceRowId) {
  const { data, error } = await selectAllPaged(`flashCross.source[${sourceRowId}]`, (from, to) =>
    supabaseAdmin
      .from('flash_sale_items')
      .select('item_id, model_id, item_name, model_name, status, input_promotion_price, campaign_stock, purchase_limit')
      .eq('flash_sale_row_id', sourceRowId)
      .range(from, to)
  );
  if (error) throw new Error(`failed to load source items: ${error.message}`);
  return (data ?? []).filter((r) => r.status === 1);
}

/**
 * Pure. Picks the target product for one source product among candidates:
 * shared SKUs first, else the closest title at or above NAME_MATCH.
 * Returns { target, by, score } or { target: null, possible }.
 */
export function pickTarget(master, candidates) {
  const mSkus = productSkus(master);
  let best = null;
  let bestVotes = 0;
  for (const c of candidates) {
    let votes = 0;
    for (const s of productSkus(c)) if (mSkus.has(s)) votes += 1;
    if (votes > bestVotes) {
      bestVotes = votes;
      best = c;
    }
  }
  if (best) return { target: best, by: 'sku', score: 1 };
  let top = null;
  let topScore = 0;
  for (const c of candidates) {
    const sc = similarity(master.title, c.title);
    if (sc > topScore) {
      topScore = sc;
      top = c;
    }
  }
  if (top && topScore >= NAME_MATCH) return { target: top, by: 'name', score: topScore };
  return { target: null, possible: top && topScore >= POSSIBLE_MATCH ? { title: top.title, score: topScore } : null };
}

/** Shopee's model id for a flash sale: 0 for an item without variations. */
function flashModelId(variant) {
  return variant.plain ? '0' : String(variant.id);
}

/**
 * Pure. Plans one source item against its target product.
 * rows: the source item's enabled flash rows. sourceProduct may be null (then
 * the rows' own names are used).
 */
export function planItem(rows, sourceProduct, target, usedTargetModels) {
  const first = rows[0];
  const sourceVariants = sourceProduct?.variants ?? [];
  const byModel = new Map(sourceVariants.map((v) => [flashModelId(v), v]));
  const masters = rows.map((r) => {
    const v = byModel.get(String(r.model_id)) ?? (sourceVariants.length === 1 ? sourceVariants[0] : null);
    return {
      row: r,
      variant: v ?? {
        id: String(r.model_id),
        sku: null,
        name: r.model_name ?? '',
        options: r.model_name ? String(r.model_name).split(/\s*[,/]\s*/).filter(Boolean) : [],
      },
    };
  });

  const tVariants = target?.variants ?? [];
  let pairs;
  if (!target) {
    pairs = masters.map((m) => ({ m, t: null }));
  } else if (masters.length === 1 && tVariants.length === 1) {
    // One thing on each side: they are the same thing.
    pairs = [{ m: masters[0], t: tVariants[0] }];
  } else {
    const found = pairVariants(
      masters.map((m) => m.variant),
      tVariants
    );
    pairs = masters.map((m, i) => ({ m, t: found[i].target }));
  }

  const models = pairs.map(({ m, t }) => {
    const price = Number(m.row.input_promotion_price);
    const sourceQuota = Number(m.row.campaign_stock ?? 1);
    const out = {
      sourceModelId: String(m.row.model_id),
      sourceModelName: m.row.model_name ?? m.variant.name ?? '',
      price,
      sourceQuota,
      targetModelId: null,
      targetModelName: null,
      targetPrice: null,
      targetStock: null,
      quota: null,
      skip: null,
    };
    if (!t) {
      out.skip = target ? 'variant_missing' : 'item_missing';
      return out;
    }
    const key = `${target.id}:${flashModelId(t)}`;
    out.targetModelId = flashModelId(t);
    out.targetModelName = t.name || '';
    // Against the ORIGINAL price: the current price already includes any
    // discount or flash deal running in that store right now.
    out.targetPrice = num(t.originalPrice) ?? num(t.price);
    out.targetStock = num(t.stock);
    if (usedTargetModels.has(key)) {
      out.skip = 'duplicate';
      return out;
    }
    if (out.targetStock != null && out.targetStock <= 0) {
      out.skip = 'no_stock';
      return out;
    }
    if (out.targetPrice != null && price >= out.targetPrice - 0.005) {
      out.skip = 'price_not_lower';
      return out;
    }
    usedTargetModels.add(key);
    out.quota = out.targetStock != null ? Math.max(1, Math.min(sourceQuota, out.targetStock)) : sourceQuota;
    return out;
  });

  return {
    sourceItemId: String(first.item_id),
    sourceTitle: sourceProduct?.title || first.item_name || '',
    purchaseLimit: first.purchase_limit ?? 0,
    targetItemId: target?.id ?? null,
    targetTitle: target?.title ?? null,
    models,
  };
}

/**
 * Plans copying a source session into a target store. Read only.
 * Returns { items, counts, notes }.
 */
export async function planCrossCopy({ sourceStore, sourceRowId, targetStore, deadline }) {
  const rows = await loadSourceRows(sourceRowId);
  if (rows.length === 0) throw new Error('source session has no enabled items to copy');

  const byItem = new Map();
  for (const r of rows) {
    const k = String(r.item_id);
    if (!byItem.has(k)) byItem.set(k, []);
    byItem.get(k).push(r);
  }

  const [freshSource, freshTarget] = await Promise.all([ensureFreshToken(sourceStore), ensureFreshToken(targetStore)]);
  const sourceProducts = await readShopeeProducts(freshSource, [...byItem.keys()], deadline);

  // Candidates come from the target's synced product list (title + item SKU);
  // only those few are read live, with their variants.
  const { data: products, error } = await selectAllPaged(`flashCross.targetProducts[${targetStore.id}]`, (from, to) =>
    supabaseAdmin
      .from('products')
      .select('platform_product_id, title, sku, status')
      .eq('store_id', targetStore.id)
      .range(from, to)
  );
  if (error) throw new Error(`failed to load the target store's products: ${error.message}`);
  const pool = (products ?? []).filter((p) => !p.status || p.status === 'NORMAL');

  const notes = [];
  if (pool.length === 0) notes.push('no products synced for this store yet');

  const candidatesFor = new Map();
  const wanted = new Set();
  for (const [itemId, itemRows] of byItem) {
    const sp = sourceProducts.get(itemId) ?? { title: itemRows[0].item_name ?? '', sku: null, variants: [] };
    const skus = productSkus(sp);
    const picked = new Set();
    for (const p of pool) if (p.sku && skus.has(normSku(p.sku))) picked.add(String(p.platform_product_id));
    const scored = pool
      .map((p) => ({ id: String(p.platform_product_id), score: similarity(sp.title, p.title) }))
      .filter((x) => x.score >= POSSIBLE_MATCH)
      .sort((a, b) => b.score - a.score)
      .slice(0, CANDIDATES_BY_NAME);
    for (const x of scored) picked.add(x.id);
    candidatesFor.set(itemId, [...picked]);
    for (const id of picked) wanted.add(id);
  }

  const targetProducts = wanted.size ? await readShopeeProducts(freshTarget, [...wanted], deadline) : new Map();

  const used = new Set();
  const items = [];
  for (const [itemId, itemRows] of byItem) {
    const sp = sourceProducts.get(itemId) ?? null;
    const master = sp ?? { title: itemRows[0].item_name ?? '', sku: null, variants: [] };
    const candidates = candidatesFor
      .get(itemId)
      .map((id) => targetProducts.get(id))
      .filter((p) => p && (!p.status || p.status === 'NORMAL'));
    const pick = pickTarget(master, candidates);
    const plan = planItem(itemRows, sp, pick.target, used);
    plan.matchedBy = pick.target ? pick.by : null;
    plan.possible = pick.possible ?? null;
    items.push(plan);
  }

  return { items, counts: countPlan(items), notes };
}

export function countPlan(items) {
  const all = items.flatMap((i) => i.models);
  return {
    items: items.length,
    itemsReady: items.filter((i) => i.models.some((m) => !m.skip)).length,
    variants: all.length,
    variantsReady: all.filter((m) => !m.skip).length,
  };
}

/**
 * Pure. Builds the add_shop_flash_sale_items payload for a target store from
 * the source rows and the pairs the page confirmed. Prices always come from
 * the source rows; the page can only LOWER a quota (stock cap), never raise
 * it or change a price.
 * pairs: [{ source_item_id, source_model_id, target_item_id, target_model_id, quota }]
 */
export function crossPayload(sourceRows, pairs) {
  const rowByKey = new Map(sourceRows.map((r) => [`${r.item_id}:${r.model_id}`, r]));
  const byTarget = new Map();
  const seen = new Set();
  for (const p of pairs ?? []) {
    const row = rowByKey.get(`${p.source_item_id}:${p.source_model_id}`);
    if (!row) continue; // not an enabled source variant
    const targetItem = String(p.target_item_id ?? '');
    const targetModel = String(p.target_model_id ?? '');
    if (!/^\d+$/.test(targetItem) || !/^\d+$/.test(targetModel)) continue;
    const key = `${targetItem}:${targetModel}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const sourceQuota = Number(row.campaign_stock ?? 1);
    const asked = Number(p.quota);
    const stock = Number.isFinite(asked) && asked >= 1 ? Math.min(sourceQuota, Math.floor(asked)) : sourceQuota;
    if (!byTarget.has(targetItem)) {
      byTarget.set(targetItem, { item_id: Number(targetItem), purchase_limit: row.purchase_limit ?? 0, models: [] });
    }
    byTarget.get(targetItem).models.push({
      model_id: Number(targetModel),
      input_promo_price: Number(row.input_promotion_price),
      stock,
    });
  }
  return [...byTarget.values()].map((item) => ({
    ...item,
    // Lets copyFlashSale's per-item fallback retry with exactly these.
    enabledModelIds: item.models.map((m) => m.model_id),
  }));
}
