import { supabaseAdmin } from './supabaseAdmin.js';
import { ensureFreshToken } from './shopeeSync.js';
import { shopeeGet, toIso, deriveStatus, money, num, mapLimit } from './promotions.js';

// Shopee Add-on Deals and Bundle Deals, shown on the Discounts page next to
// product discounts. Lazada and TikTok have no add-on or bundle deal API
// this app can call, so those platforms list none.
//
// Read:  v2.bundle_deal.get_bundle_deal_list / get_bundle_deal / get_bundle_deal_item
//        v2.add_on_deal.get_add_on_deal_list / get_add_on_deal /
//        get_add_on_deal_main_item / get_add_on_deal_sub_item
// Write: see promotionActions.js (edit / duplicate / end / delete).

const MAX_DEALS = 100;

// Our status word -> bundle deal list's time_status number.
const BUNDLE_TIME_STATUS = { upcoming: 1, ongoing: 2, expired: 3 };

export const BUNDLE_RULES = { 1: 'fixPrice', 2: 'percent', 3: 'amount' };
export const BUNDLE_RULE_TYPE = { fixPrice: 1, percent: 2, amount: 3 };

/** One bundle tier ({min_amount, fix_price, ...}) as a detail line. */
function tierDetail(ruleType, tier) {
  const count = num(tier?.min_amount);
  if (!count) return null;
  if (ruleType === 1) return { key: 'bundleFixed', count, value: money(tier.fix_price) };
  if (ruleType === 2) return { key: 'bundlePercent', count, value: money(tier.discount_percentage) };
  if (ruleType === 3) return { key: 'bundleAmount', count, value: money(tier.discount_value) };
  return null;
}

/** All of a bundle's tiers, the main rule first, as detail lines. */
export function bundleRuleDetail(rule) {
  if (!rule) return [];
  const type = num(rule.rule_type);
  const tiers = [rule, ...(Array.isArray(rule.additional_tiers) ? rule.additional_tiers : [])];
  return tiers.map((t) => tierDetail(type, t)).filter(Boolean);
}

/** A bundle's rule as the edit form's fields: rule kind and its tiers. */
export function bundleRuleForm(rule) {
  const type = num(rule?.rule_type);
  const valueOf = (t) =>
    type === 1 ? num(t.fix_price) : type === 2 ? num(t.discount_percentage) : num(t.discount_value);
  const tiers = [rule ?? {}, ...(Array.isArray(rule?.additional_tiers) ? rule.additional_tiers : [])]
    .filter((t) => num(t.min_amount))
    .map((t) => ({ minAmount: num(t.min_amount), value: valueOf(t) }));
  return { ruleKind: BUNDLE_RULES[type] ?? 'fixPrice', tiers };
}

export async function shopeeBundles(store, status, deadline) {
  const out = [];
  let page = 1;
  let more = true;
  while (more && out.length < MAX_DEALS && Date.now() < deadline) {
    const data = await shopeeGet(store, '/api/v2/bundle_deal/get_bundle_deal_list', {
      time_status: BUNDLE_TIME_STATUS[status] ?? 2,
      page_no: page,
      page_size: 100,
    });
    const list = data.response?.bundle_deal_list ?? [];
    for (const b of list) {
      const start = toIso(b.start_time);
      const end = toIso(b.end_time);
      out.push({
        id: String(b.bundle_deal_id),
        kind: 'bundle',
        name: b.name || `#${b.bundle_deal_id}`,
        code: null,
        status: deriveStatus(start, end, null),
        start,
        end,
        typeLabel: 'bundle_deal',
        detail: bundleRuleDetail(b.bundle_deal_rule),
        used: null,
        total: null,
        hasItems: true,
      });
    }
    more = Boolean(data.response?.more) && list.length > 0;
    page += 1;
  }
  return out.slice(0, MAX_DEALS);
}

export async function shopeeAddOns(store, status, deadline) {
  const out = [];
  let page = 1;
  let more = true;
  while (more && out.length < MAX_DEALS && Date.now() < deadline) {
    const data = await shopeeGet(store, '/api/v2/add_on_deal/get_add_on_deal_list', {
      promotion_status: status,
      page_no: page,
      page_size: 100,
    });
    const list = data.response?.add_on_deal_list ?? [];
    for (const a of list) {
      const start = toIso(a.start_time);
      const end = toIso(a.end_time);
      out.push({
        id: String(a.add_on_deal_id),
        kind: 'addon',
        name: a.add_on_deal_name || `#${a.add_on_deal_id}`,
        code: null,
        status: deriveStatus(start, end, a.status),
        start,
        end,
        // promotion_type 1 is "gift with minimum spend"; 0 is the add-on discount.
        typeLabel: num(a.promotion_type) === 1 ? 'gift_with_min_spend' : 'add_on_deal',
        detail: null,
        used: null,
        total: null,
        hasItems: true,
      });
    }
    more = Boolean(data.response?.more) && list.length > 0;
    page += 1;
  }
  return out.slice(0, MAX_DEALS);
}

/* ------------------------------ Deal products ------------------------------ */

// Names, prices and pictures come from the products we already sync, so a
// deal's product list costs no extra Shopee calls for that.
async function productInfo(store, itemIds) {
  if (itemIds.length === 0) return new Map();
  const { data } = await supabaseAdmin
    .from('products')
    .select('platform_product_id, title, price, image_url')
    .eq('store_id', store.id)
    .in('platform_product_id', itemIds);
  return new Map((data ?? []).map((p) => [String(p.platform_product_id), p]));
}

// Variant names for add-on sub items, which Shopee lists by model id only.
async function modelNames(store, itemIds) {
  const names = new Map();
  await mapLimit(itemIds.slice(0, 20), 4, async (itemId) => {
    try {
      const data = await shopeeGet(store, '/api/v2/product/get_model_list', { item_id: itemId });
      const tiers = data.response?.tier_variation ?? [];
      for (const m of data.response?.model ?? []) {
        const parts = (m.tier_index ?? []).map((idx, i) => tiers[i]?.option_list?.[idx]?.option).filter(Boolean);
        const priceInfo = Array.isArray(m.price_info) ? m.price_info[0] : m.price_info;
        names.set(`${itemId}:${m.model_id}`, {
          name: parts.join(' / ') || m.model_sku || null,
          originalPrice: num(priceInfo?.original_price),
        });
      }
    } catch (err) {
      console.warn('[promotion-deals] model names failed', itemId, err.message);
    }
  });
  return names;
}

function describeItem(itemId, info) {
  return {
    itemId: String(itemId),
    name: info?.title || `#${itemId}`,
    originalPrice: info?.price != null ? money(info.price) : null,
    imageUrl: info?.image_url ?? null,
  };
}

/** A bundle deal with its rule and products, for the expand view and edit form. */
export async function shopeeBundleDetail(store, bundleId) {
  const fresh = await ensureFreshToken(store);
  const [deal, items] = await Promise.all([
    shopeeGet(fresh, '/api/v2/bundle_deal/get_bundle_deal', { bundle_deal_id: bundleId }),
    shopeeGet(fresh, '/api/v2/bundle_deal/get_bundle_deal_item', { bundle_deal_id: bundleId }),
  ]);
  const b = deal.response ?? {};
  const rawItems = items.response?.item_list ?? items.response?.item_id_list ?? [];
  const ids = rawItems.map((it) => String(typeof it === 'object' ? it.item_id : it));
  const info = await productInfo(store, ids);
  return {
    dealKind: 'bundle',
    dealId: String(bundleId),
    name: b.name ?? '',
    start: toIso(b.start_time),
    end: toIso(b.end_time),
    purchaseLimit: num(b.purchase_limit) ?? 0,
    ...bundleRuleForm(b.bundle_deal_rule),
    detail: bundleRuleDetail(b.bundle_deal_rule),
    items: ids.map((id) => describeItem(id, info.get(id))),
  };
}

/** An add-on deal with its main products and add-on (sub) products. */
export async function shopeeAddOnDetail(store, addOnId) {
  const fresh = await ensureFreshToken(store);
  const [deal, mains, subs] = await Promise.all([
    shopeeGet(fresh, '/api/v2/add_on_deal/get_add_on_deal', { add_on_deal_id: addOnId }),
    shopeeGet(fresh, '/api/v2/add_on_deal/get_add_on_deal_main_item', { add_on_deal_id: addOnId }),
    shopeeGet(fresh, '/api/v2/add_on_deal/get_add_on_deal_sub_item', { add_on_deal_id: addOnId }),
  ]);
  const a = deal.response ?? {};
  const mainList = mains.response?.main_item_list ?? [];
  const subList = subs.response?.sub_item_list ?? [];
  const ids = [...new Set([...mainList, ...subList].map((it) => String(it.item_id)))];
  const info = await productInfo(store, ids);
  const subItemIds = [...new Set(subList.filter((s) => num(s.model_id)).map((s) => String(s.item_id)))];
  const models = await modelNames(fresh, subItemIds);

  return {
    dealKind: 'addon',
    dealId: String(addOnId),
    name: a.add_on_deal_name ?? '',
    start: toIso(a.start_time),
    end: toIso(a.end_time),
    promotionType: num(a.promotion_type) ?? 0,
    purchaseLimit: num(a.promotion_purchase_limit) ?? 0,
    minSpend: num(a.purchase_min_spend),
    giftNum: num(a.per_gift_num),
    mainItems: mainList.map((it) => describeItem(it.item_id, info.get(String(it.item_id)))),
    subItems: subList.map((s) => {
      const base = describeItem(s.item_id, info.get(String(s.item_id)));
      const model = num(s.model_id) ? models.get(`${s.item_id}:${s.model_id}`) : null;
      return {
        ...base,
        modelId: String(s.model_id ?? 0),
        variant: model?.name ?? null,
        originalPrice: model?.originalPrice != null ? money(model.originalPrice) : base.originalPrice,
        addOnPrice: num(s.sub_item_input_price),
        limit: num(s.sub_item_limit),
      };
    }),
  };
}

export function dealDetail(store, dealKind, dealId) {
  if (dealKind === 'bundle') return shopeeBundleDetail(store, String(dealId));
  if (dealKind === 'addon') return shopeeAddOnDetail(store, String(dealId));
  const err = new Error(`Unknown deal kind "${dealKind}"`);
  err.badInput = true;
  throw err;
}
