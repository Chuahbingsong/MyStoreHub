import test from 'node:test';
import assert from 'node:assert/strict';

// supabaseAdmin is created at import time and needs a URL; nothing here talks
// to it or to any shop. TikTok calls go to a stubbed fetch.
process.env.SUPABASE_URL ??= 'http://localhost:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test-key';

const { tiktokPaged, tiktokCouponFields } = await import('./promotions.js');
const { toShopeeItemList, containsValue } = await import('./promotionActions.js');

/* ----------------------------- Shopee item list ---------------------------- */

test('variant prices go in model_list, others as the item price', () => {
  const out = toShopeeItemList([
    { itemId: '11', purchaseLimit: '2', models: [{ modelId: '7', promoPrice: '9.90' }, { modelId: '8', promoPrice: '' }] },
    { itemId: '12', purchaseLimit: '', promoPrice: '15', models: [] },
  ]);
  assert.deepEqual(out, [
    { item_id: 11, purchase_limit: 2, model_list: [{ model_id: 7, model_promotion_price: 9.9 }] },
    { item_id: 12, purchase_limit: 0, item_promotion_price: 15 },
  ]);
});

test('a bad price is refused before anything is sent', () => {
  assert.throws(() => toShopeeItemList([{ itemId: 1, name: 'Ball', promoPrice: 'abc' }]), /Ball/);
});

/* ------------------------------- Order match ------------------------------- */

test('voucher code matches as a whole value, any depth, any case', () => {
  const income = { order_income: { vouchers: [{ voucher_code: 'bigh5' }] } };
  assert.equal(containsValue(income, 'BIGH5'), true);
  assert.equal(containsValue(income, 'BIGH'), false);
  assert.equal(containsValue(income, ''), false);
  assert.equal(containsValue(null, 'X'), false);
});

/* --------------------------- TikTok coupon fields -------------------------- */

test('reads the use period, percent and cap from a nested coupon', () => {
  const f = tiktokCouponFields({
    id: '1',
    claim_period: { start_time: 1700000000, end_time: 1700000100 },
    redemption_period: { start_time: 1765000000, end_time: 1766000000 },
    discount: { percentage: '0.1', max_discount: { amount: '20' } },
    threshold: { amount: '50' },
  });
  assert.equal(f.start, new Date(1765000000 * 1000).toISOString());
  assert.equal(f.end, new Date(1766000000 * 1000).toISOString());
  const byKey = Object.fromEntries(f.detail.map((d) => [d.key, d.value]));
  assert.ok('percentOff' in byKey && 'minSpend' in byKey, JSON.stringify(f.detail));
});

test('an amount-off coupon with nothing else gives just the amount', () => {
  const f = tiktokCouponFields({ id: '2', discount: { amount: '5' } });
  assert.deepEqual(f.detail.map((d) => d.key), ['amountOff']);
  assert.equal(f.code, null);
});

/* ---------------------------- TikTok paging fix ---------------------------- */

test('paging stops when a page repeats and keeps each coupon once', async (t) => {
  const pages = [
    { list: [{ id: 'a' }, { id: 'b' }], next: 'p2' },
    { list: [{ id: 'b' }, { id: 'c' }], next: 'p3' },
    { list: [{ id: 'a' }, { id: 'c' }], next: 'p4' }, // nothing new: stop
    { list: [{ id: 'z' }], next: '' },
  ];
  const urls = [];
  let i = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(String(url));
    const p = pages[i++];
    return new Response(JSON.stringify({ code: 0, data: { coupons: p.list, next_page_token: p.next } }));
  });
  const out = await tiktokPaged('/promotion/x/coupons/search', 'coupons', 'cipher', 'tok', Date.now() + 10_000);
  assert.deepEqual(out.map((c) => c.id), ['a', 'b', 'c']);
  assert.equal(urls.length, 3);
  assert.match(urls[1], /page_token=p2/);
  assert.match(urls[0], /page_size=50/);
});

/* ------------------------- Shopee bundle deal rules ------------------------ */

const { toBundleRule } = await import('./promotionActions.js');
const { bundleRuleDetail, bundleRuleForm } = await import('./promotionDeals.js');

test('bundle tiers become Shopee rule fields, extra tiers in additional_tiers', () => {
  assert.deepEqual(
    toBundleRule({ ruleKind: 'percent', tiers: [{ minAmount: '2', value: '10' }, { minAmount: '3', value: '15' }] }),
    { rule_type: 2, min_amount: 2, discount_percentage: 10, additional_tiers: [{ min_amount: 3, discount_percentage: 15 }] }
  );
  assert.deepEqual(toBundleRule({ ruleKind: 'fixPrice', tiers: [{ minAmount: 2, value: 19.9 }] }), {
    rule_type: 1,
    min_amount: 2,
    fix_price: 19.9,
    additional_tiers: [],
  });
});

test('bad bundle tiers are refused before anything is sent', () => {
  assert.throws(() => toBundleRule({ ruleKind: 'amount', tiers: [{ minAmount: 1, value: 5 }] }), /at least 2/);
  assert.throws(() => toBundleRule({ ruleKind: 'percent', tiers: [{ minAmount: 2, value: 100 }] }), /below 100/);
  assert.throws(
    () => toBundleRule({ ruleKind: 'amount', tiers: [{ minAmount: 3, value: 5 }, { minAmount: 3, value: 8 }] }),
    /more items/
  );
  assert.throws(() => toBundleRule({ ruleKind: 'nope', tiers: [] }), /how the bundle/);
});

test('a bundle rule reads back the same for the list and the form', () => {
  const rule = { rule_type: 3, min_amount: 2, discount_value: 5, additional_tiers: [{ min_amount: 4, discount_value: 12 }] };
  assert.deepEqual(bundleRuleDetail(rule).map((d) => [d.key, d.count]), [['bundleAmount', 2], ['bundleAmount', 4]]);
  assert.deepEqual(bundleRuleForm(rule), { ruleKind: 'amount', tiers: [{ minAmount: 2, value: 5 }, { minAmount: 4, value: 12 }] });
  assert.deepEqual(toBundleRule(bundleRuleForm(rule)), { ...rule, additional_tiers: [{ min_amount: 4, discount_value: 12 }] });
});

test('bundle and add-on lists map to rows, with the right list filters', async (t) => {
  process.env.SHOPEE_PARTNER_KEY ||= 'test-key';
  const { shopeeBundles, shopeeAddOns } = await import('./promotionDeals.js');
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = new URL(String(url));
    seen.push(u.pathname + '?' + [...u.searchParams].filter(([k]) => /status|page/.test(k)).map(([k, v]) => `${k}=${v}`).join('&'));
    if (u.pathname.endsWith('get_bundle_deal_list')) {
      return new Response(
        JSON.stringify({
          response: {
            more: false,
            bundle_deal_list: [
              { bundle_deal_id: 7, name: 'Buy 2', start_time: 1765000000, end_time: 1999999999, bundle_deal_rule: { rule_type: 1, min_amount: 2, fix_price: 30 } },
            ],
          },
        })
      );
    }
    return new Response(
      JSON.stringify({
        response: { more: false, add_on_deal_list: [{ add_on_deal_id: 9, add_on_deal_name: 'Gift', promotion_type: 1, start_time: 1765000000, end_time: 1999999999 }] },
      })
    );
  });
  const store = { access_token: 'a', shop_id: 1 };
  const bundles = await shopeeBundles(store, 'ongoing', Date.now() + 5000);
  const addons = await shopeeAddOns(store, 'ongoing', Date.now() + 5000);
  assert.equal(bundles[0].kind, 'bundle');
  assert.equal(bundles[0].status, 'ongoing');
  assert.deepEqual(bundles[0].detail, [{ key: 'bundleFixed', count: 2, value: '30' }]);
  assert.equal(addons[0].typeLabel, 'gift_with_min_spend');
  assert.match(seen[0], /time_status=2/);
  assert.match(seen[1], /promotion_status=ongoing/);
});

test('matchOrderItems matches by id first, then by product of the same kind', async () => {
  const { matchOrderItems, summariseTally } = await import('./promotionActions.js');
  const order = {
    item_list: [
      { item_id: 1, promotion_type: 'product_promotion', promotion_id: 999 },
      { item_id: 2, promotion_type: 'flash_sale', promotion_id: 5 },
    ],
  };
  const byProduct = matchOrderItems(order, { id: '123', kind: 'discount', productIds: new Set(['1', '2']) });
  assert.equal(byProduct.by, 'product');
  assert.equal(byProduct.items.length, 1);
  assert.equal(byProduct.items[0].item_id, 1);

  const byId = matchOrderItems(order, { id: '999', kind: 'discount', productIds: new Set() });
  assert.equal(byId.by, 'id');

  // A flash deal on a discount product is not this discount.
  assert.equal(matchOrderItems({ item_list: [order.item_list[1]] }, { id: '123', kind: 'discount', productIds: new Set(['2']) }), null);

  const addon = matchOrderItems(
    { item_list: [{ item_id: 7, promotion_type: 'add_on_deal_sub', add_on_deal_id: 42 }] },
    { id: '42', kind: 'addon', productIds: new Set() }
  );
  assert.equal(addon.by, 'id');

  const seen = summariseTally({ ordersRead: 2, itemsRead: 3, types: { none: 1, flash_sale: 2 }, ids: { 'flash_sale:5': 2 } });
  assert.deepEqual(seen.ids, [{ type: 'flash_sale', promotionId: '5', count: 2 }]);
});

test('matchOrderItems reads market-suffixed promotion types from live orders', async () => {
  const { matchOrderItems, basePromotionType } = await import('./promotionActions.js');
  assert.equal(basePromotionType('product_promotion_MY'), 'product_promotion');
  assert.equal(basePromotionType('add_on_deal_sub'), 'add_on_deal_sub');
  const hit = matchOrderItems(
    { item_list: [{ item_id: 9, promotion_type: 'product_promotion_MY', promotion_id: 515129418788994 }] },
    { id: '495574495604908', kind: 'discount', productIds: new Set(['9']) }
  );
  assert.equal(hit.by, 'product');
});
