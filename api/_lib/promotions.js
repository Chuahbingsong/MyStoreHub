import { supabaseAdmin } from './supabaseAdmin.js';
import { SHOPEE_PARTNER_ID, SHOPEE_API_BASE, generateSign as shopeeSign } from './shopee.js';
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

// Read-only view of each shop's discounts and vouchers, fetched LIVE from the
// platforms on every page load (same approach as the Shipping page). Nothing
// is stored in Supabase, so there is no migration, and nothing here writes to
// any platform: every call below is a list/get.
//
// Every list is normalised to one shape so the page can render all three
// platforms the same way:
//   { id, kind, name, code, status, start, end, typeLabel, detail, used, total, raw? }
// kind:   'discount' | 'voucher'
// status: 'ongoing' | 'upcoming' | 'expired' | 'other' — derived from the
//         start/end times where we have them, so it means the same thing on
//         every platform regardless of each one's own status vocabulary.
//
// A call that the platform rejects (most likely: the app was never granted
// the promotion/voucher permission) is reported per store and per kind in
// `errors`, with the platform's own message, instead of failing the request.

export const PROMOTION_STATUSES = ['ongoing', 'upcoming', 'expired'];

const MAX_ITEMS_PER_KIND = 100;
const TIME_BUDGET_MS = 40_000;

function nowUnix() {
  return Math.floor(Date.now() / 1000);
}

// Accepts unix seconds, unix ms, numeric strings or ISO strings.
function toIso(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' || /^\d+$/.test(String(value))) {
    const n = Number(value);
    if (!n) return null;
    const ms = n < 1e12 ? n * 1000 : n;
    return new Date(ms).toISOString();
  }
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function deriveStatus(startIso, endIso, rawStatus, nowMs = Date.now()) {
  const raw = String(rawStatus ?? '').toUpperCase();
  // Stopped early by the seller: treat as ended whatever the dates say.
  if (['SUSPEND', 'SUSPENDED', 'DEACTIVATED', 'INVALID', 'FINISH', 'FINISHED', 'EXPIRED', 'STOPPED'].includes(raw)) {
    return 'expired';
  }
  if (raw === 'DRAFT' || raw === 'NOT_EFFECTIVE') return 'other';
  const start = startIso ? new Date(startIso).getTime() : null;
  const end = endIso ? new Date(endIso).getTime() : null;
  if (end != null && end <= nowMs) return 'expired';
  if (start != null && start > nowMs) return 'upcoming';
  if (start != null || end != null) return 'ongoing';
  const lower = raw.toLowerCase();
  if (lower === 'ongoing' || lower === 'upcoming' || lower === 'expired') return lower;
  if (raw === 'NOT_START' || raw === 'NOT_STARTED') return 'upcoming';
  return 'other';
}

function money(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function shortError(err) {
  return String(err?.message || err || 'Unknown error').slice(0, 300);
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

/* --------------------------------- Shopee --------------------------------- */

async function shopeeGet(store, path, extra = {}) {
  const timestamp = nowUnix();
  const sign = shopeeSign(path, timestamp, store.access_token, store.shop_id);
  const params = new URLSearchParams({
    partner_id: SHOPEE_PARTNER_ID,
    timestamp: String(timestamp),
    access_token: store.access_token,
    shop_id: String(store.shop_id),
    sign,
    ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, String(v)])),
  });
  const response = await fetch(`${SHOPEE_API_BASE}${path}?${params.toString()}`);
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) {
    console.error('[promotions] shopee call rejected', path, data);
    throw new Error(data.message || data.error || `${path} rejected (HTTP ${response.status})`);
  }
  return data;
}

// Shopee's own status words line up with ours, so they are passed straight
// through as the list filter.
async function shopeeDiscounts(store, status, deadline) {
  const out = [];
  let page = 1;
  let more = true;
  while (more && out.length < MAX_ITEMS_PER_KIND && Date.now() < deadline) {
    const data = await shopeeGet(store, '/api/v2/discount/get_discount_list', {
      discount_status: status,
      page_no: page,
      page_size: 100,
    });
    const list = data.response?.discount_list ?? [];
    for (const d of list) {
      const start = toIso(d.start_time);
      const end = toIso(d.end_time);
      out.push({
        id: String(d.discount_id),
        kind: 'discount',
        name: d.discount_name || `#${d.discount_id}`,
        code: null,
        status: deriveStatus(start, end, d.status),
        start,
        end,
        typeLabel: 'product_discount',
        detail: null,
        used: null,
        total: null,
        hasItems: true,
      });
    }
    more = Boolean(data.response?.more) && list.length > 0;
    page += 1;
  }
  return out.slice(0, MAX_ITEMS_PER_KIND);
}

function shopeeVoucherDetail(v) {
  const parts = [];
  const rewardType = num(v.reward_type);
  if (rewardType === 2 || (v.percentage && !v.discount_amount)) {
    if (v.percentage != null) parts.push({ key: 'percentOff', value: money(v.percentage) });
    if (num(v.max_price) > 0) parts.push({ key: 'capped', value: money(v.max_price) });
  } else if (rewardType === 3) {
    if (v.percentage != null) parts.push({ key: 'coinsBack', value: money(v.percentage) });
    if (num(v.max_price) > 0) parts.push({ key: 'capped', value: money(v.max_price) });
  } else if (v.discount_amount != null) {
    parts.push({ key: 'amountOff', value: money(v.discount_amount) });
  }
  if (num(v.min_basket_price) > 0) parts.push({ key: 'minSpend', value: money(v.min_basket_price) });
  return parts;
}

async function shopeeVouchers(store, status, deadline) {
  const out = [];
  let page = 1;
  let more = true;
  while (more && out.length < MAX_ITEMS_PER_KIND && Date.now() < deadline) {
    const data = await shopeeGet(store, '/api/v2/voucher/get_voucher_list', {
      status,
      page_no: page,
      page_size: 100,
    });
    const list = data.response?.voucher_list ?? [];
    out.push(...list);
    more = Boolean(data.response?.more) && list.length > 0;
    page += 1;
  }

  const vouchers = out.slice(0, MAX_ITEMS_PER_KIND);

  // The list call carries no minimum spend or cap, so for live and upcoming
  // vouchers (usually a handful) read each one's detail as well. Ended
  // vouchers skip this to keep the page quick. A failed detail read only
  // drops the extra fields.
  let details = vouchers.map(() => null);
  if (status !== 'expired' && vouchers.length <= 40) {
    details = await mapLimit(vouchers, 5, async (v) => {
      if (Date.now() > deadline) return null;
      try {
        const data = await shopeeGet(store, '/api/v2/voucher/get_voucher', { voucher_id: v.voucher_id });
        return data.response ?? null;
      } catch (err) {
        console.warn('[promotions] shopee get_voucher failed', v.voucher_id, shortError(err));
        return null;
      }
    });
  }

  return vouchers.map((listed, i) => {
    const v = { ...listed, ...(details[i] ?? {}) };
    const start = toIso(v.start_time);
    const end = toIso(v.end_time);
    const typeNum = num(v.voucher_type);
    return {
      id: String(v.voucher_id),
      kind: 'voucher',
      name: v.voucher_name || v.voucher_code || `#${v.voucher_id}`,
      code: v.voucher_code || null,
      status: deriveStatus(start, end, status),
      start,
      end,
      typeLabel: typeNum === 2 ? 'product_voucher' : 'shop_voucher',
      detail: shopeeVoucherDetail(v),
      used: num(v.current_usage),
      total: num(v.usage_quantity),
    };
  });
}

/** One Shopee discount's products, for the expand-on-tap view. */
export async function shopeeDiscountItems(store, discountId) {
  const fresh = await ensureFreshToken(store);
  const items = [];
  let page = 1;
  let more = true;
  while (more && page <= 5) {
    const data = await shopeeGet(fresh, '/api/v2/discount/get_discount', {
      discount_id: discountId,
      page_no: page,
      page_size: 100,
    });
    const list = data.response?.item_list ?? [];
    for (const it of list) {
      const models = Array.isArray(it.model_list) ? it.model_list : [];
      const promoPrices = models.map((m) => num(m.model_promotion_price)).filter((p) => p != null);
      const origPrices = models.map((m) => num(m.model_original_price)).filter((p) => p != null);
      items.push({
        itemId: String(it.item_id),
        name: it.item_name || `#${it.item_id}`,
        originalPrice: money(it.item_original_price ?? (origPrices.length ? Math.min(...origPrices) : null)),
        promoPrice: money(it.item_promotion_price ?? (promoPrices.length ? Math.min(...promoPrices) : null)),
        promoPriceMax: promoPrices.length > 1 ? money(Math.max(...promoPrices)) : null,
        variants: models.length,
        purchaseLimit: num(it.purchase_limit) || null,
      });
    }
    more = Boolean(data.response?.more) && list.length > 0;
    page += 1;
  }

  // Attach thumbnails from the products we already sync, when we have them.
  if (items.length > 0) {
    const { data: products } = await supabaseAdmin
      .from('products')
      .select('platform_product_id, image_url')
      .eq('store_id', store.id)
      .in('platform_product_id', items.map((i) => i.itemId));
    const imageById = new Map((products ?? []).map((p) => [String(p.platform_product_id), p.image_url]));
    for (const it of items) it.imageUrl = imageById.get(it.itemId) ?? null;
  }

  return items;
}

async function loadShopee(store, status, deadline) {
  const fresh = await ensureFreshToken(store);
  const [discounts, vouchers] = await Promise.allSettled([
    shopeeDiscounts(fresh, status, deadline),
    shopeeVouchers(fresh, status, deadline),
  ]);
  return settle(discounts, vouchers);
}

/* --------------------------------- Lazada --------------------------------- */

async function lazadaGet(host, path, accessToken, params) {
  const signedParams = {
    app_key: LAZADA_APP_KEY,
    access_token: accessToken,
    sign_method: 'sha256',
    timestamp: String(Date.now()),
    ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
  };
  const sign = lazadaSign(path, signedParams);
  const url = `${host}${path}?${new URLSearchParams({ ...signedParams, sign }).toString()}`;
  const response = await fetch(url);
  const body = await response.json().catch(() => ({}));
  if (!response.ok || String(body.code) !== '0') {
    console.error('[promotions] lazada call rejected', path, body);
    throw new Error(`${body.message || body.code || `HTTP ${response.status}`}${body.code ? ` (code ${body.code})` : ''}`);
  }
  return body;
}

// Lazada nests the page under data in some promotion APIs and not others;
// accept both rather than guess.
function lazadaList(body) {
  const data = body.data ?? body.result ?? {};
  if (Array.isArray(data)) return { list: data, total: data.length };
  const list = data.data_list ?? data.dataList ?? data.list ?? data.vouchers ?? [];
  return { list: Array.isArray(list) ? list : [], total: num(data.total) };
}

async function lazadaPaged(host, path, token, params, deadline) {
  const out = [];
  let page = 1;
  const pageSize = 50;
  while (out.length < 300 && Date.now() < deadline) {
    const body = await lazadaGet(host, path, token, { ...params, cur_page: page, page_size: pageSize });
    const { list, total } = lazadaList(body);
    out.push(...list);
    if (list.length < pageSize) break;
    if (total != null && out.length >= total) break;
    page += 1;
  }
  return out;
}

function lazadaVoucherDetail(v) {
  const parts = [];
  const type = String(v.voucher_discount_type ?? v.discount_type ?? '').toUpperCase();
  if (type.includes('PERCENT')) {
    const pct = v.offering_percentage_discount_off ?? v.percentage;
    if (pct != null) parts.push({ key: 'percentOff', value: money(pct) });
    const cap = v.max_discount_offering_money_value;
    if (num(cap) > 0) parts.push({ key: 'capped', value: money(cap) });
  } else {
    const off = v.offering_money_value_off ?? v.discount_value;
    if (off != null) parts.push({ key: 'amountOff', value: money(off) });
  }
  const min = v.criteria_over_money ?? v.min_spend;
  if (num(min) > 0) parts.push({ key: 'minSpend', value: money(min) });
  return parts;
}

async function loadLazada(store, status, deadline) {
  const { sellerId, country } = await loadLazadaShop(store);
  const host = COUNTRY_GATEWAYS[country];
  if (!host) throw new Error(`No Lazada API gateway known for country "${country}"`);
  const token = await getValidLazadaToken(sellerId);

  // voucher_type narrows the list to regular seller vouchers. If this shop's
  // API version rejects the param, ask again without it before giving up.
  const vouchersP = lazadaPaged(host, '/promotion/vouchers/get', token, { voucher_type: 'COLLECTIBLE_VOUCHER' }, deadline)
    .catch((err) =>
      lazadaPaged(host, '/promotion/vouchers/get', token, {}, deadline).catch(() => {
        throw err;
      })
    )
    .then(
    (list) =>
      list.map((v) => {
        const start = toIso(v.period_start_time ?? v.start_time);
        const end = toIso(v.period_end_time ?? v.end_time);
        return {
          id: String(v.id ?? v.voucher_id),
          kind: 'voucher',
          name: v.voucher_name || v.name || `#${v.id}`,
          code: v.voucher_code || null,
          status: deriveStatus(start, end, v.status),
          start,
          end,
          typeLabel: String(v.apply ?? '').toUpperCase().includes('SPECIFIC') ? 'product_voucher' : 'shop_voucher',
          detail: lazadaVoucherDetail(v),
          used: num(v.used ?? v.redeemed),
          total: num(v.issued ?? v.limit),
        };
      })
  );

  // Flexi Combo is Lazada's seller-run "buy more, save more" discount — the
  // closest thing it has to a discount campaign list.
  const combosP = lazadaPaged(host, '/promotion/flexicombo/list', token, {}, deadline).then((list) =>
    list.map((c) => {
      const start = toIso(c.start_time ?? c.period_start_time);
      const end = toIso(c.end_time ?? c.period_end_time);
      return {
        id: String(c.id),
        kind: 'discount',
        name: c.name || `#${c.id}`,
        code: null,
        status: deriveStatus(start, end, c.status),
        start,
        end,
        typeLabel: 'flexi_combo',
        detail: null,
        used: num(c.order_numbers ?? c.order_num),
        total: null,
      };
    })
  );

  const [combos, vouchers] = await Promise.allSettled([combosP, vouchersP]);
  return settle(combos, vouchers);
}

/* --------------------------------- TikTok --------------------------------- */

async function tiktokPost(path, shopCipher, accessToken, bodyObj) {
  const queryParams = {
    app_key: TIKTOK_APP_KEY,
    shop_cipher: shopCipher,
    timestamp: String(nowUnix()),
  };
  const body = JSON.stringify(bodyObj);
  const sign = tiktokSign(path, queryParams, body);
  const url = `${TIKTOK_API_BASE}${path}?${new URLSearchParams({ ...queryParams, sign }).toString()}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tts-access-token': accessToken },
    body,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.code !== 0) {
    console.error('[promotions] tiktok call rejected', path, data);
    throw new Error(`${data.message || `HTTP ${response.status}`}${data.code ? ` (code ${data.code})` : ''}`);
  }
  return data;
}

async function tiktokPaged(path, listKey, shopCipher, token, deadline) {
  const out = [];
  let pageToken = '';
  do {
    const body = { page_size: 50 };
    if (pageToken) body.page_token = pageToken;
    const data = await tiktokPost(path, shopCipher, token, body);
    out.push(...(data.data?.[listKey] ?? []));
    pageToken = data.data?.next_page_token ?? '';
  } while (pageToken && out.length < 300 && Date.now() < deadline);
  return out;
}

function tiktokCouponDetail(c) {
  const parts = [];
  const d = c.discount ?? c.discount_info ?? {};
  const pct = d.percentage ?? d.percentage_off ?? c.percentage;
  const off = d.fixed_amount?.amount ?? d.amount_off?.amount ?? d.amount ?? c.discount_amount;
  if (pct != null) parts.push({ key: 'percentOff', value: money(pct) });
  else if (off != null) parts.push({ key: 'amountOff', value: money(off) });
  const min = c.threshold?.amount ?? c.min_spend?.amount ?? d.threshold?.amount;
  if (num(min) > 0) parts.push({ key: 'minSpend', value: money(min) });
  return parts;
}

async function loadTikTok(store, status, deadline) {
  const shop = await loadTikTokShop(store);
  const token = await getValidTikTokToken(shop.shop_id);

  const activitiesP = tiktokPaged('/promotion/202309/activities/search', 'activities', shop.shop_cipher, token, deadline).then(
    (list) =>
      list.map((a) => {
        const start = toIso(a.begin_time ?? a.start_time);
        const end = toIso(a.end_time);
        return {
          id: String(a.id ?? a.activity_id),
          kind: 'discount',
          name: a.title || a.activity_title || `#${a.id}`,
          code: null,
          status: deriveStatus(start, end, a.status),
          start,
          end,
          typeLabel: `tiktok_${String(a.activity_type ?? 'promotion').toLowerCase()}`,
          detail: null,
          used: null,
          total: null,
        };
      })
  );

  const couponsP = tiktokPaged('/promotion/202406/coupons/search', 'coupons', shop.shop_cipher, token, deadline).then((list) =>
    list.map((c) => {
      const start = toIso(c.start_time ?? c.claim_start_time ?? c.begin_time);
      const end = toIso(c.end_time ?? c.claim_end_time);
      return {
        id: String(c.id ?? c.coupon_id),
        kind: 'voucher',
        name: c.title || c.name || `#${c.id}`,
        code: c.promo_code || c.code || null,
        status: deriveStatus(start, end, c.status),
        start,
        end,
        typeLabel: 'tiktok_coupon',
        detail: tiktokCouponDetail(c),
        used: num(c.redeemed_count ?? c.used_count),
        total: num(c.quantity ?? c.total_quantity),
      };
    })
  );

  const [activities, coupons] = await Promise.allSettled([activitiesP, couponsP]);
  return settle(activities, coupons);
}

/* --------------------------------- shared --------------------------------- */

function settle(discountsResult, vouchersResult) {
  const errors = {};
  const discounts = discountsResult.status === 'fulfilled' ? discountsResult.value : [];
  const vouchers = vouchersResult.status === 'fulfilled' ? vouchersResult.value : [];
  if (discountsResult.status === 'rejected') errors.discounts = shortError(discountsResult.reason);
  if (vouchersResult.status === 'rejected') errors.vouchers = shortError(vouchersResult.reason);
  return { discounts, vouchers, errors };
}

const LOADERS = { shopee: loadShopee, lazada: loadLazada, tiktok: loadTikTok };

function sortByDates(list, status) {
  // Live and upcoming: what ends / starts soonest first. Ended: newest first.
  const key = (x) => new Date((status === 'upcoming' ? x.start : x.end) ?? 0).getTime();
  return [...list].sort((a, b) => (status === 'expired' ? key(b) - key(a) : key(a) - key(b)));
}

/**
 * Every active Shopee, Lazada and TikTok store of the user, each with its
 * discounts and vouchers in `status`. Stores load in parallel; one store's
 * failure never hides another's.
 */
export async function loadPromotions(userId, status) {
  const { data: stores, error } = await supabaseAdmin
    .from('stores')
    .select('*')
    .eq('user_id', userId)
    .eq('is_active', true)
    .in('platform', Object.keys(LOADERS));
  if (error) throw new Error(`Failed to load stores: ${error.message}`);

  const deadline = Date.now() + TIME_BUDGET_MS;

  const results = await Promise.all(
    (stores ?? []).map(async (store) => {
      const base = { storeId: store.id, shopName: store.shop_name, platform: store.platform };
      // BigSeller-fed TikTok stores have no TikTok tokens of their own.
      if (store.platform === 'tiktok' && store.ingest_source === 'bigseller') {
        return { ...base, discounts: [], vouchers: [], errors: {}, skipped: 'bigseller' };
      }
      try {
        const r = await LOADERS[store.platform](store, status, deadline);
        const keep = (x) => x.status === status;
        return {
          ...base,
          discounts: sortByDates(r.discounts.filter(keep), status).slice(0, MAX_ITEMS_PER_KIND),
          vouchers: sortByDates(r.vouchers.filter(keep), status).slice(0, MAX_ITEMS_PER_KIND),
          errors: r.errors,
        };
      } catch (err) {
        console.error('[promotions] store failed', store.id, store.platform, err);
        return { ...base, discounts: [], vouchers: [], errors: { store: shortError(err) } };
      }
    })
  );

  const order = { shopee: 0, lazada: 1, tiktok: 2 };
  results.sort((a, b) => order[a.platform] - order[b.platform] || String(a.shopName).localeCompare(String(b.shopName)));
  return results;
}
