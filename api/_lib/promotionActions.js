import { supabaseAdmin } from './supabaseAdmin.js';
import { SHOPEE_PARTNER_ID, SHOPEE_API_BASE, generateSign as shopeeSign } from './shopee.js';
import { ensureFreshToken } from './shopeeSync.js';
import { getValidLazadaToken } from './lazada.js';
import { COUNTRY_GATEWAYS, loadShopCredentials as loadLazadaShop } from './lazadaSync.js';
import { shopeeGet, shopeeDiscountItems, lazadaGet, mapLimit, nowUnix, num, toIso } from './promotions.js';
import { BUNDLE_RULE_TYPE, dealDetail } from './promotionDeals.js';

// Writes and lookups for the Discounts and Vouchers pages.
//
// EDIT / DUPLICATE / DELETE are Shopee only for now: those are the v2
// discount and voucher APIs this app already signs for. Lazada and TikTok
// rows stay view-only on the pages.
//
// "Orders that used it" reads the orders we already sync for the store
// (within the promotion's dates), then asks the platform which of them
// carried this promotion:
//   - Shopee discount, bundle deal, add-on deal: get_order_detail's
//                      item_list[].promotion_id (add-on: add_on_deal_id)
//   - Shopee voucher:  the order's escrow (payment) detail, which lists the
//                      seller voucher code the buyer used
//   - Lazada voucher:  /orders/items/get, whose items carry the voucher code
// Lazada Flexi Combo and TikTok orders don't say which promotion they used,
// so those answer `unsupported`.

const ORDER_SCAN_LIMIT = 300;
const ORDER_TIME_BUDGET_MS = 40_000;

/* ------------------------------ Shopee writes ------------------------------ */

export async function shopeePost(store, path, body) {
  const timestamp = nowUnix();
  const sign = shopeeSign(path, timestamp, store.access_token, store.shop_id);
  const params = new URLSearchParams({
    partner_id: SHOPEE_PARTNER_ID,
    timestamp: String(timestamp),
    access_token: store.access_token,
    shop_id: String(store.shop_id),
    sign,
  });
  const response = await fetch(`${SHOPEE_API_BASE}${path}?${params.toString()}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) {
    console.error('[promotion-actions] shopee call rejected', path, data);
    const err = new Error(data.message || data.error || `${path} rejected (HTTP ${response.status})`);
    err.shopeeRejected = true;
    throw err;
  }
  return data;
}

// Shopee answers item-level problems inside a 200 response, in error_list.
function itemErrors(data) {
  const list = data?.response?.error_list ?? [];
  return list.map((e) => ({
    itemId: e.item_id != null ? String(e.item_id) : null,
    modelId: e.model_id != null ? String(e.model_id) : null,
    message: e.fail_message || e.fail_error || 'Rejected',
  }));
}

function unixOf(value, label) {
  const n = typeof value === 'number' ? value : Math.floor(new Date(value).getTime() / 1000);
  if (!Number.isFinite(n) || n <= 0) throw badInput(`${label} is not a valid date`);
  return n;
}

function badInput(message) {
  const err = new Error(message);
  err.badInput = true;
  return err;
}

function price(value, label) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw badInput(`${label} must be a price above 0`);
  return Math.round(n * 100) / 100;
}

/**
 * Turns the edit form's items into Shopee's item_list. Each item is either
 * priced per variant (model_list) or as a whole (item_promotion_price).
 */
export function toShopeeItemList(items) {
  return (items ?? []).map((it) => {
    const entry = { item_id: Number(it.itemId) };
    const limit = Number(it.purchaseLimit);
    entry.purchase_limit = Number.isInteger(limit) && limit > 0 ? limit : 0;
    const models = (it.models ?? []).filter((m) => m.promoPrice != null && m.promoPrice !== '');
    if (models.length > 0) {
      entry.model_list = models.map((m) => ({
        model_id: Number(m.modelId),
        model_promotion_price: price(m.promoPrice, `Price for ${it.name ?? it.itemId}`),
      }));
    } else {
      entry.item_promotion_price = price(it.promoPrice ?? it.itemPromoPrice, `Price for ${it.name ?? it.itemId}`);
    }
    return entry;
  });
}

/** Edit a Shopee discount: its name and dates, and any changed item prices. */
export async function editShopeeDiscount(store, { discountId, name, start, end, items, status }) {
  const fresh = await ensureFreshToken(store);
  const body = { discount_id: Number(discountId) };
  if (name) body.discount_name = String(name).slice(0, 100);
  // A running discount's start time can't move, so it isn't sent.
  if (start && status !== 'ongoing') body.start_time = unixOf(start, 'Start');
  if (end) body.end_time = unixOf(end, 'End');
  await shopeePost(fresh, '/api/v2/discount/update_discount', body);

  let errors = [];
  if (items && items.length > 0) {
    const data = await shopeePost(fresh, '/api/v2/discount/update_discount_item', {
      discount_id: Number(discountId),
      item_list: toShopeeItemList(items),
    });
    errors = itemErrors(data);
  }
  return { discountId: String(discountId), itemErrors: errors };
}

/** Copy a Shopee discount: a new discount with the same products and prices. */
export async function duplicateShopeeDiscount(store, { name, start, end, items }) {
  const fresh = await ensureFreshToken(store);
  if (!name) throw badInput('Name is required');
  const created = await shopeePost(fresh, '/api/v2/discount/add_discount', {
    discount_name: String(name).slice(0, 100),
    start_time: unixOf(start, 'Start'),
    end_time: unixOf(end, 'End'),
  });
  const discountId = created.response?.discount_id;
  if (!discountId) throw new Error('Shopee did not return the new discount');

  let errors = [];
  const list = toShopeeItemList(items);
  // Shopee takes at most 50 items per add_discount_item call.
  for (let i = 0; i < list.length; i += 50) {
    const data = await shopeePost(fresh, '/api/v2/discount/add_discount_item', {
      discount_id: discountId,
      item_list: list.slice(i, i + 50),
    });
    errors = errors.concat(itemErrors(data));
  }
  return { discountId: String(discountId), itemErrors: errors };
}

/** Upcoming discounts are deleted; running ones can only be ended now. */
export async function removeShopeeDiscount(store, { discountId, status }) {
  const fresh = await ensureFreshToken(store);
  if (status === 'ongoing') {
    await shopeePost(fresh, '/api/v2/discount/end_discount', { discount_id: Number(discountId) });
    return { ended: true };
  }
  if (status === 'upcoming') {
    await shopeePost(fresh, '/api/v2/discount/delete_discount', { discount_id: Number(discountId) });
    return { deleted: true };
  }
  throw badInput('An ended discount cannot be deleted');
}

/** Everything the voucher form needs, straight from get_voucher. */
export async function shopeeVoucherForEdit(store, voucherId) {
  const fresh = await ensureFreshToken(store);
  const data = await shopeeGet(fresh, '/api/v2/voucher/get_voucher', { voucher_id: voucherId });
  const v = data.response ?? {};
  return {
    voucherId: String(v.voucher_id ?? voucherId),
    name: v.voucher_name ?? '',
    code: v.voucher_code ?? '',
    start: toIso(v.start_time),
    end: toIso(v.end_time),
    voucherType: num(v.voucher_type) ?? 1,
    rewardType: num(v.reward_type) ?? 1,
    discountAmount: num(v.discount_amount),
    percentage: num(v.percentage),
    maxPrice: num(v.max_price),
    minBasketPrice: num(v.min_basket_price) ?? 0,
    usageQuantity: num(v.usage_quantity),
    currentUsage: num(v.current_usage),
    itemIdList: Array.isArray(v.item_id_list) ? v.item_id_list.map(String) : [],
    displayChannelList: Array.isArray(v.display_channel_list) ? v.display_channel_list : null,
  };
}

function voucherBody(form, { includeType }) {
  const body = {};
  if (form.name) body.voucher_name = String(form.name).slice(0, 100);
  if (form.start) body.start_time = unixOf(form.start, 'Start');
  if (form.end) body.end_time = unixOf(form.end, 'End');
  const qty = Number(form.usageQuantity);
  if (form.usageQuantity != null && form.usageQuantity !== '') {
    if (!Number.isInteger(qty) || qty <= 0) throw badInput('Usage quantity must be a whole number above 0');
    body.usage_quantity = qty;
  }
  if (form.minBasketPrice != null && form.minBasketPrice !== '') {
    const min = Number(form.minBasketPrice);
    if (!Number.isFinite(min) || min < 0) throw badInput('Minimum spend must be 0 or more');
    body.min_basket_price = Math.round(min * 100) / 100;
  }
  const rewardType = Number(form.rewardType);
  if (rewardType === 1) {
    if (form.discountAmount != null && form.discountAmount !== '') body.discount_amount = price(form.discountAmount, 'Amount off');
  } else if (rewardType === 2 || rewardType === 3) {
    if (form.percentage != null && form.percentage !== '') {
      const pct = Number(form.percentage);
      if (!Number.isInteger(pct) || pct <= 0 || pct > 100) throw badInput('Percentage must be a whole number from 1 to 100');
      body.percentage = pct;
    }
    if (form.maxPrice != null && form.maxPrice !== '') body.max_price = price(form.maxPrice, 'Maximum discount');
  }
  if (includeType) {
    body.voucher_type = Number(form.voucherType) === 2 ? 2 : 1;
    body.reward_type = [1, 2, 3].includes(rewardType) ? rewardType : 1;
    if (body.voucher_type === 2) body.item_id_list = (form.itemIdList ?? []).map(Number).filter(Boolean);
    if (Array.isArray(form.displayChannelList) && form.displayChannelList.length) {
      body.display_channel_list = form.displayChannelList;
    }
  }
  return body;
}

export async function editShopeeVoucher(store, form) {
  const fresh = await ensureFreshToken(store);
  const body = { voucher_id: Number(form.voucherId), ...voucherBody(form, { includeType: false }) };
  // A running voucher's start time can't move.
  if (form.status === 'ongoing') delete body.start_time;
  await shopeePost(fresh, '/api/v2/voucher/update_voucher', body);
  return { voucherId: String(form.voucherId) };
}

export async function duplicateShopeeVoucher(store, form) {
  const fresh = await ensureFreshToken(store);
  const code = String(form.code ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9]{1,5}$/.test(code)) throw badInput('Code must be 1 to 5 letters or numbers');
  if (!form.name) throw badInput('Name is required');
  const body = { ...voucherBody(form, { includeType: true }), voucher_code: code };
  for (const key of ['start_time', 'end_time', 'usage_quantity']) {
    if (body[key] == null) throw badInput(`${key.replace('_', ' ')} is required`);
  }
  if (body.min_basket_price == null) body.min_basket_price = 0;
  const data = await shopeePost(fresh, '/api/v2/voucher/add_voucher', body);
  return { voucherId: String(data.response?.voucher_id ?? '') };
}

export async function removeShopeeVoucher(store, { voucherId, status }) {
  const fresh = await ensureFreshToken(store);
  if (status === 'ongoing') {
    await shopeePost(fresh, '/api/v2/voucher/end_voucher', { voucher_id: Number(voucherId) });
    return { ended: true };
  }
  if (status === 'upcoming') {
    await shopeePost(fresh, '/api/v2/voucher/delete_voucher', { voucher_id: Number(voucherId) });
    return { deleted: true };
  }
  throw badInput('An ended voucher cannot be deleted');
}

/* ------------------------ Shopee bundle deal writes ------------------------ */

/**
 * The bundle form's rule as Shopee's fields. `tiers` is
 * [{ minAmount, value }], lowest quantity first; the first tier is the main
 * rule and the rest go in additional_tiers.
 */
export function toBundleRule({ ruleKind, tiers }) {
  const ruleType = BUNDLE_RULE_TYPE[ruleKind];
  if (!ruleType) throw badInput('Pick how the bundle is priced');
  const list = (tiers ?? []).filter((t) => t && t.minAmount !== '' && t.minAmount != null);
  if (list.length === 0) throw badInput('Add at least one tier');
  if (list.length > 3) throw badInput('A bundle can have at most 3 tiers');
  const fields = list.map((t, i) => {
    const qty = Number(t.minAmount);
    if (!Number.isInteger(qty) || qty < 2) throw badInput(`Tier ${i + 1}: buy at least 2 items`);
    const value = Number(t.value);
    if (!Number.isFinite(value) || value <= 0) throw badInput(`Tier ${i + 1}: enter a value above 0`);
    if (ruleType === 2 && value >= 100) throw badInput(`Tier ${i + 1}: percent off must be below 100`);
    const tier = { min_amount: qty };
    if (ruleType === 1) tier.fix_price = Math.round(value * 100) / 100;
    if (ruleType === 2) tier.discount_percentage = Math.round(value);
    if (ruleType === 3) tier.discount_value = Math.round(value * 100) / 100;
    return tier;
  });
  for (let i = 1; i < fields.length; i += 1) {
    if (fields[i].min_amount <= fields[i - 1].min_amount) throw badInput('Each tier must need more items than the one before');
  }
  const [main, ...more] = fields;
  return { rule_type: ruleType, ...main, additional_tiers: more };
}

function bundleBody(form, status) {
  const body = { ...toBundleRule(form) };
  if (!form.name || !String(form.name).trim()) throw badInput('Name is required');
  body.name = String(form.name).trim().slice(0, 25);
  if (form.start && status !== 'ongoing') body.start_time = unixOf(form.start, 'Start');
  if (form.end) body.end_time = unixOf(form.end, 'End');
  const limit = Number(form.purchaseLimit);
  body.purchase_limit = Number.isInteger(limit) && limit > 0 ? limit : 0;
  return body;
}

export async function editShopeeBundle(store, form) {
  const fresh = await ensureFreshToken(store);
  const body = { bundle_deal_id: Number(form.dealId), ...bundleBody(form, form.status) };
  await shopeePost(fresh, '/api/v2/bundle_deal/update_bundle_deal', body);
  return { dealId: String(form.dealId), itemErrors: [] };
}

export async function duplicateShopeeBundle(store, form) {
  const fresh = await ensureFreshToken(store);
  const body = bundleBody(form, 'upcoming');
  if (!body.start_time || !body.end_time) throw badInput('Start and end are required');
  const created = await shopeePost(fresh, '/api/v2/bundle_deal/add_bundle_deal', body);
  const dealId = created.response?.bundle_deal_id;
  if (!dealId) throw new Error('Shopee did not return the new bundle deal');

  let errors = [];
  const ids = (form.itemIds ?? []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  for (let i = 0; i < ids.length; i += 50) {
    const data = await shopeePost(fresh, '/api/v2/bundle_deal/add_bundle_deal_item', {
      bundle_deal_id: dealId,
      item_list: ids.slice(i, i + 50).map((item_id) => ({ item_id, status: 1 })),
    });
    errors = errors.concat(itemErrors(data));
  }
  return { dealId: String(dealId), itemErrors: errors };
}

/* ------------------------- Shopee add-on deal writes ------------------------ */

function toSubItemList(subItems, promotionType) {
  return (subItems ?? []).map((s) => {
    const entry = { item_id: Number(s.itemId), model_id: Number(s.modelId) || 0, status: 1 };
    const limit = Number(s.limit);
    entry.sub_item_limit = Number.isInteger(limit) && limit > 0 ? limit : 1;
    // Gifts are free, so only the add-on discount carries a price.
    if (Number(promotionType) !== 1) {
      entry.sub_item_input_price = price(s.addOnPrice, `Add-on price for ${s.name ?? s.itemId}`);
    }
    return entry;
  });
}

function addOnBody(form, status) {
  const body = {};
  if (!form.name || !String(form.name).trim()) throw badInput('Name is required');
  body.add_on_deal_name = String(form.name).trim().slice(0, 25);
  if (form.start && status !== 'ongoing') body.start_time = unixOf(form.start, 'Start');
  if (form.end) body.end_time = unixOf(form.end, 'End');
  const limit = Number(form.purchaseLimit);
  if (Number.isInteger(limit) && limit > 0) body.promotion_purchase_limit = limit;
  if (Number(form.promotionType) === 1) {
    body.purchase_min_spend = price(form.minSpend, 'Minimum spend');
    const gifts = Number(form.giftNum);
    if (!Number.isInteger(gifts) || gifts < 1) throw badInput('Gifts per order must be 1 or more');
    body.per_gift_num = gifts;
  }
  return body;
}

export async function editShopeeAddOn(store, form) {
  const fresh = await ensureFreshToken(store);
  const dealId = Number(form.dealId);
  await shopeePost(fresh, '/api/v2/add_on_deal/update_add_on_deal', { add_on_deal_id: dealId, ...addOnBody(form, form.status) });

  let errors = [];
  if (form.subItems && form.subItems.length > 0) {
    const data = await shopeePost(fresh, '/api/v2/add_on_deal/update_add_on_deal_sub_item', {
      add_on_deal_id: dealId,
      sub_item_list: toSubItemList(form.subItems, form.promotionType),
    });
    errors = itemErrors(data);
  }
  return { dealId: String(dealId), itemErrors: errors };
}

export async function duplicateShopeeAddOn(store, form) {
  const fresh = await ensureFreshToken(store);
  const body = { ...addOnBody(form, 'upcoming'), promotion_type: Number(form.promotionType) === 1 ? 1 : 0 };
  if (!body.start_time || !body.end_time) throw badInput('Start and end are required');
  const subList = toSubItemList(form.subItems, form.promotionType);
  const created = await shopeePost(fresh, '/api/v2/add_on_deal/add_add_on_deal', body);
  const dealId = created.response?.add_on_deal_id;
  if (!dealId) throw new Error('Shopee did not return the new add-on deal');

  let errors = [];
  const mainIds = (form.mainItemIds ?? []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  for (let i = 0; i < mainIds.length; i += 50) {
    const data = await shopeePost(fresh, '/api/v2/add_on_deal/add_add_on_deal_main_item', {
      add_on_deal_id: dealId,
      main_item_list: mainIds.slice(i, i + 50).map((item_id) => ({ item_id, status: 1 })),
    });
    errors = errors.concat(itemErrors(data));
  }
  for (let i = 0; i < subList.length; i += 50) {
    const data = await shopeePost(fresh, '/api/v2/add_on_deal/add_add_on_deal_sub_item', {
      add_on_deal_id: dealId,
      sub_item_list: subList.slice(i, i + 50),
    });
    errors = errors.concat(itemErrors(data));
  }
  return { dealId: String(dealId), itemErrors: errors };
}

/** Upcoming deals are deleted; running ones can only be ended now. */
export async function removeShopeeDeal(store, { dealKind, dealId, status }) {
  const fresh = await ensureFreshToken(store);
  const api = dealKind === 'bundle' ? 'bundle_deal' : dealKind === 'addon' ? 'add_on_deal' : null;
  if (!api) throw badInput('Unknown deal type');
  const idField = dealKind === 'bundle' ? 'bundle_deal_id' : 'add_on_deal_id';
  if (status === 'ongoing') {
    await shopeePost(fresh, `/api/v2/${api}/end_${api}`, { [idField]: Number(dealId) });
    return { ended: true };
  }
  if (status === 'upcoming') {
    await shopeePost(fresh, `/api/v2/${api}/delete_${api}`, { [idField]: Number(dealId) });
    return { deleted: true };
  }
  throw badInput('An ended deal cannot be deleted');
}

/* -------------------------- Orders that used it --------------------------- */

/** True when `needle` appears as a whole value anywhere inside `obj`. */
export function containsValue(obj, needle, depth = 0) {
  if (obj == null || depth > 6) return false;
  const want = String(needle).trim().toUpperCase();
  if (!want) return false;
  if (typeof obj !== 'object') return String(obj).trim().toUpperCase() === want;
  for (const v of Object.values(obj)) {
    if (containsValue(v, needle, depth + 1)) return true;
  }
  return false;
}

async function storeOrdersInWindow(store, start, end) {
  const from = start ? new Date(start) : new Date(Date.now() - 30 * 86400_000);
  const to = new Date(Math.min(end ? new Date(end).getTime() : Date.now(), Date.now()));
  const { data, error } = await supabaseAdmin
    .from('orders')
    .select('platform_order_id, order_status, total_amount, currency, order_created_at')
    .eq('store_id', store.id)
    .gte('order_created_at', from.toISOString())
    .lte('order_created_at', to.toISOString())
    .order('order_created_at', { ascending: false })
    .limit(ORDER_SCAN_LIMIT + 1);
  if (error) throw new Error(`Failed to load orders: ${error.message}`);
  const rows = data ?? [];
  return { rows: rows.slice(0, ORDER_SCAN_LIMIT), capped: rows.length > ORDER_SCAN_LIMIT };
}

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

// Shopee adds the market to some promotion types on live orders, like
// "product_promotion_MY", so the suffix is dropped before comparing.
export function basePromotionType(type) {
  return String(type ?? '').replace(/_[A-Z]{2}$/, '');
}

// Which Shopee promotion_type values belong to each kind of promotion.
const KIND_TYPES = {
  discount: (type) => type === 'product_promotion',
  addon: (type) => type.startsWith('add_on_deal'),
  bundle: (type) => type === 'bundle_deal',
};

/**
 * Which items of one Shopee order came from this promotion, and how we knew.
 *   - 'id':      Shopee named this promotion on the item (promotion_id,
 *                promotion_group_id or add_on_deal_id).
 *   - 'product': Shopee gave the item the same kind of promotion but a
 *                different id, and the item is one of this promotion's
 *                products. On live MY shops the promotion_id on an order
 *                item never matched any discount_id the discount APIs list,
 *                so for discounts this is the usual way an order matches.
 */
export function matchOrderItems(order, { id, kind, productIds }) {
  const byId = [];
  const byProduct = [];
  const fits = KIND_TYPES[kind] ?? (() => false);
  for (const it of order.item_list ?? []) {
    const ids = [it.promotion_id, it.promotion_group_id, it.add_on_deal_id];
    if (ids.some((x) => x != null && String(x) === String(id))) {
      byId.push(it);
    } else if (fits(basePromotionType(it.promotion_type)) && productIds?.has(String(it.item_id))) {
      byProduct.push(it);
    }
  }
  if (byId.length) return { items: byId, by: 'id' };
  if (byProduct.length) return { items: byProduct, by: 'product' };
  return null;
}

// What Shopee put on the items we read, so a zero result can be checked.
function newTally() {
  return { ordersRead: 0, itemsRead: 0, types: {}, ids: {} };
}

function tallyOrder(tally, order) {
  tally.ordersRead += 1;
  for (const it of order.item_list ?? []) {
    tally.itemsRead += 1;
    const type = it.promotion_type ? basePromotionType(it.promotion_type) : 'none';
    tally.types[type] = (tally.types[type] ?? 0) + 1;
    if (type !== 'none') {
      const key = `${type}:${it.promotion_id ?? ''}`;
      tally.ids[key] = (tally.ids[key] ?? 0) + 1;
    }
  }
}

export function summariseTally(tally) {
  const ids = Object.entries(tally.ids)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([key, count]) => {
      const [type, promotionId] = key.split(':');
      return { type, promotionId, count };
    });
  return { ordersRead: tally.ordersRead, itemsRead: tally.itemsRead, types: tally.types, ids };
}

// The products in a discount or deal, for the 'product' match above.
async function promotionProductIds(store, kind, id) {
  try {
    if (kind === 'discount') {
      return new Set((await shopeeDiscountItems(store, id)).map((i) => String(i.itemId)));
    }
    const d = await dealDetail(store, kind, id);
    return new Set([...(d.items ?? []), ...(d.mainItems ?? []), ...(d.subItems ?? [])].map((i) => String(i.itemId)));
  } catch (err) {
    console.warn('[promotion-actions] could not read the promotion\'s products', kind, id, err.message);
    return new Set();
  }
}

async function shopeeOrdersWithDiscount(store, orderSns, promo, deadline) {
  const matched = new Map();
  const tally = newTally();
  const productIds = await promotionProductIds(store, promo.kind, promo.id);
  for (const batch of chunk(orderSns, 50)) {
    if (Date.now() > deadline) break;
    const data = await shopeeGet(store, '/api/v2/order/get_order_detail', {
      order_sn_list: batch.join(','),
      response_optional_fields: 'item_list',
    });
    for (const order of data.response?.order_list ?? []) {
      tallyOrder(tally, order);
      const hit = matchOrderItems(order, { id: promo.id, kind: promo.kind, productIds });
      if (hit) {
        matched.set(String(order.order_sn), {
          by: hit.by,
          items: hit.items.map((it) => ({ name: it.item_name, variant: it.model_name || null, quantity: num(it.model_quantity_purchased) })),
        });
      }
    }
  }
  return { matched, seen: summariseTally(tally) };
}

async function shopeeEscrowBatch(store, orderSns) {
  try {
    const data = await shopeePost(store, '/api/v2/payment/get_escrow_detail_batch', { order_sn_list: orderSns });
    const list = data.response?.result_list ?? data.response ?? [];
    if (Array.isArray(list) && list.length) {
      return list.map((r) => r.escrow_detail ?? r).filter(Boolean);
    }
  } catch (err) {
    console.warn('[promotion-actions] escrow batch failed, reading one by one', err.message);
  }
  return mapLimit(orderSns, 5, async (sn) => {
    try {
      const data = await shopeeGet(store, '/api/v2/payment/get_escrow_detail', { order_sn: sn });
      return data.response ?? null;
    } catch {
      return null;
    }
  });
}

async function shopeeOrdersWithVoucher(store, orderSns, code, deadline) {
  const matched = new Map();
  for (const batch of chunk(orderSns, 50)) {
    if (Date.now() > deadline) break;
    const details = await shopeeEscrowBatch(store, batch);
    for (const d of details) {
      if (!d) continue;
      const sn = String(d.order_sn ?? '');
      // The voucher code shows up in the order's income breakdown (seller
      // voucher codes); match the code as a whole value, never a substring.
      if (sn && containsValue(d.order_income ?? d, code)) matched.set(sn, { by: 'id', items: null });
    }
  }
  return matched;
}

async function lazadaOrdersWithVoucher(store, orderIds, voucher, deadline) {
  const { sellerId, country } = await loadLazadaShop(store);
  const host = COUNTRY_GATEWAYS[country];
  if (!host) throw new Error(`No Lazada API gateway known for country "${country}"`);
  const token = await getValidLazadaToken(sellerId);
  const matched = new Map();
  for (const batch of chunk(orderIds, 50)) {
    if (Date.now() > deadline) break;
    const body = await lazadaGet(host, '/orders/items/get', token, {
      // Ids go in as written: Lazada order ids can be too long for a JS number.
      order_ids: `[${batch.filter((x) => /^\d+$/.test(x)).join(',')}]`,
    });
    for (const order of body.data ?? []) {
      const items = order.order_items ?? [];
      const hit = items.filter(
        (it) =>
          (voucher.code && containsValue(it, voucher.code)) ||
          (voucher.id && [it.voucher_id, it.voucher_seller_id, it.seller_voucher_id].some((x) => String(x ?? '') === voucher.id))
      );
      if (hit.length) {
        matched.set(String(order.order_id), {
          by: 'id',
          items: hit.map((it) => ({ name: it.name, variant: it.variation || null, quantity: 1 })),
        });
      }
    }
  }
  return matched;
}

/**
 * The store's orders (from what we've synced) that used one discount or
 * voucher. `promo` is { kind, id, code, start, end }.
 */
export async function ordersUsingPromotion(store, promo) {
  const supported =
    (store.platform === 'shopee' &&
      (['discount', 'addon', 'bundle'].includes(promo.kind) || (promo.kind === 'voucher' && promo.code))) ||
    (store.platform === 'lazada' && promo.kind === 'voucher');
  if (!supported) return { unsupported: true, orders: [], scanned: 0, capped: false };

  const { rows, capped } = await storeOrdersInWindow(store, promo.start, promo.end);
  if (rows.length === 0) return { orders: [], scanned: 0, capped: false };

  const deadline = Date.now() + ORDER_TIME_BUDGET_MS;
  const ids = rows.map((r) => String(r.platform_order_id));
  let matched;
  let seen = null;
  if (store.platform === 'shopee') {
    const fresh = await ensureFreshToken(store);
    if (promo.kind !== 'voucher') {
      ({ matched, seen } = await shopeeOrdersWithDiscount(fresh, ids, promo, deadline));
    } else {
      matched = await shopeeOrdersWithVoucher(fresh, ids, promo.code, deadline);
    }
  } else {
    matched = await lazadaOrdersWithVoucher(store, ids, { id: String(promo.id ?? ''), code: promo.code }, deadline);
  }

  const orders = rows
    .filter((r) => matched.has(String(r.platform_order_id)))
    .map((r) => ({
      orderId: String(r.platform_order_id),
      status: r.order_status,
      total: num(r.total_amount),
      currency: r.currency || 'MYR',
      createdAt: r.order_created_at,
      items: matched.get(String(r.platform_order_id))?.items ?? null,
      matchedBy: matched.get(String(r.platform_order_id))?.by ?? 'id',
    }));
  return { orders, scanned: rows.length, capped, timedOut: Date.now() > deadline, seen };
}
