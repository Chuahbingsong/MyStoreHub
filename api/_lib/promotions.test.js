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
