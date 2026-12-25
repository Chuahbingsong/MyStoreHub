import test from 'node:test';
import assert from 'node:assert/strict';

process.env.SUPABASE_URL ??= 'http://localhost:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test-key';
const { pickTarget, planItem, crossPayload, countPlan } = await import('./flashCrossStore.js');

const v = (id, name, extra = {}) => ({
  id, sku: null, name, options: name ? name.split(' / ') : [], price: 20, stock: 50, plain: false, ...extra,
});
const product = (id, title, variants, sku = null) => ({ id, title, sku, status: 'NORMAL', variants });
const row = (item_id, model_id, extra = {}) => ({
  item_id, model_id, item_name: 'Drone', model_name: 'Blue', status: 1,
  input_promotion_price: 9.9, campaign_stock: 5, purchase_limit: 2, ...extra,
});

test('pickTarget: shared SKU wins over a closer title', () => {
  const master = product('1', 'Kids Drone LED', [v('11', 'Blue', { sku: 'DR-B' })]);
  const a = product('a', 'Kids Drone LED', [v('a1', 'Blue')]);
  const b = product('b', 'Foam drone toy', [v('b1', 'Blue', { sku: 'dr-b' })]);
  assert.equal(pickTarget(master, [a, b]).target.id, 'b');
});

test('pickTarget: same title without SKUs matches by name; weak title does not', () => {
  const master = product('1', '[Local Stock] Safety Foam Kids Drone With LED Light', [])
  assert.equal(pickTarget(master, [product('x', '[Local Stock] Safety Foam Kids Drone With LED Light', [])]).by, 'name');
  const miss = pickTarget(master, [product('y', 'Carrot knife fidget toy', [])]);
  assert.equal(miss.target, null);
});

test('planItem: maps variants by option, caps quota at target stock, skips the rest with reasons', () => {
  const rows = [row('1', '11', { model_name: 'Blue' }), row('1', '12', { model_name: 'Red' }), row('1', '13', { model_name: 'Green' }), row('1', '14', { model_name: 'Pink' })];
  const source = product('1', 'Drone', [v('11', 'Blue'), v('12', 'Red'), v('13', 'Green'), v('14', 'Pink')]);
  const target = product('t', 'Drone', [
    v('t1', 'Blue', { stock: 3 }),
    v('t2', 'Red', { stock: 0 }),
    v('t3', 'Green', { price: 5, originalPrice: 9.9 }),
  ]);
  const plan = planItem(rows, source, target, new Set());
  const by = Object.fromEntries(plan.models.map((m) => [m.sourceModelName, m]));
  assert.equal(by.Blue.targetModelId, 't1');
  assert.equal(by.Blue.quota, 3);
  assert.equal(by.Blue.skip, null);
  assert.equal(by.Red.skip, 'no_stock');
  assert.equal(by.Green.skip, 'price_not_lower');
  assert.equal(by.Pink.skip, 'variant_missing');
  assert.deepEqual(countPlan([plan]), { items: 1, itemsReady: 1, variants: 4, variantsReady: 1 });
});

test('planItem: plain items use model id 0 on the target', () => {
  const rows = [row('1', '0', { model_name: null })];
  const source = product('1', 'Ball', [v('1', '', { plain: true, options: [] })]);
  const target = product('9', 'Ball', [v('9', '', { plain: true, options: [] })]);
  const plan = planItem(rows, source, target, new Set());
  assert.equal(plan.models[0].targetModelId, '0');
  assert.equal(plan.models[0].skip, null);
});

test('planItem: no target product -> every variant item_missing', () => {
  const plan = planItem([row('1', '11')], null, null, new Set());
  assert.equal(plan.models[0].skip, 'item_missing');
});

test('crossPayload: prices from source, quota can only go down, unknown pairs dropped', () => {
  const rows = [row('1', '11', { campaign_stock: 5, input_promotion_price: 12.5 })];
  const items = crossPayload(rows, [
    { source_item_id: '1', source_model_id: '11', target_item_id: '900', target_model_id: '901', quota: 99, price: 0.01 },
    { source_item_id: '1', source_model_id: '11', target_item_id: '900', target_model_id: '901', quota: 2 },
    { source_item_id: '1', source_model_id: '99', target_item_id: '900', target_model_id: '902', quota: 2 },
    { source_item_id: '1', source_model_id: '11', target_item_id: 'abc', target_model_id: '1' },
  ]);
  assert.deepEqual(items, [
    { item_id: 900, purchase_limit: 2, models: [{ model_id: 901, input_promo_price: 12.5, stock: 5 }], enabledModelIds: [901] },
  ]);
  const lowered = crossPayload(rows, [{ source_item_id: '1', source_model_id: '11', target_item_id: '900', target_model_id: '901', quota: 2 }]);
  assert.equal(lowered[0].models[0].stock, 2);
});

test('planItem: a running discount in the target store does not block (original price is used)', () => {
  const rows = [row('1', '11', { model_name: 'Blue', input_promotion_price: 2.1 })];
  const source = product('1', 'Sticker', [v('11', 'Blue')]);
  const target = product('t', 'Sticker', [v('t1', 'Blue', { price: 1.78, originalPrice: 4.9 })]);
  assert.equal(planItem(rows, source, target, new Set()).models[0].skip, null);
});

test('planItem: one product sold as two listings in the target store', () => {
  const rows = [row('1', '11', { model_name: 'Blue' }), row('1', '12', { model_name: 'Red' })];
  const source = product('1', 'Drone', [v('11', 'Blue'), v('12', 'Red')]);
  const a = product('a', 'Drone', [v('a1', 'Blue')]);
  const b = product('b', 'Drone', [v('b1', 'Red'), v('b2', 'Green')]);
  const plan = planItem(rows, source, [a, b], new Set());
  const by = Object.fromEntries(plan.models.map((m) => [m.sourceModelName, m]));
  assert.equal(by.Blue.targetItemId, 'a');
  assert.equal(by.Red.targetItemId, 'b');
  assert.equal(plan.targetListings, 2);
});

test('planItem: a listing variant already used by another source item is not reused', () => {
  const used = new Set();
  const target = product('t', 'Drone', [v('t1', 'Blue')]);
  planItem([row('1', '11', { model_name: 'Blue' }), row('1', '12', { model_name: 'Red' })], product('1', 'Drone', [v('11', 'Blue'), v('12', 'Red')]), [target], used);
  const second = planItem([row('2', '21', { model_name: 'Blue' }), row('2', '22', { model_name: 'Red' })], product('2', 'Drone', [v('21', 'Blue'), v('22', 'Red')]), [target], used);
  assert.equal(second.models[0].skip, 'variant_missing');
});
