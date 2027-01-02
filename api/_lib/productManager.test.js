import { test } from 'node:test';
import assert from 'node:assert/strict';

// supabaseAdmin is created at import time and needs a URL; nothing here uses it.
process.env.SUPABASE_URL ??= 'http://localhost:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test-key';
const {
  htmlToText,
  tiersFromVariants,
  shopeeDetailFrom,
  lazadaDetailFrom,
  tiktokDetailFrom,
  draftFromDetail,
  shopeeTierPlan,
  shopeeAttributeList,
  shopeeAttributesFrom,
  validateChanges,
} = await import('./productManager.js');

test('htmlToText keeps one line per paragraph', () => {
  assert.equal(htmlToText('<p>Hello &amp; hi</p><p>Line<br/>two</p><ul><li>A</li></ul>'), 'Hello & hi\nLine\ntwo\n• A');
});

test('tiersFromVariants collects options in order', () => {
  const tiers = tiersFromVariants(
    [
      { options: ['Red', 'S'] },
      { options: ['Blue', 'S'] },
      { options: ['Red', 'M'] },
    ],
    ['Colour']
  );
  assert.deepEqual(tiers, [
    { name: 'Colour', options: ['Red', 'Blue'] },
    { name: 'Variation 2', options: ['S', 'M'] },
  ]);
  assert.deepEqual(tiersFromVariants([{ options: [] }]), []);
});

test('shopeeDetailFrom: plain product uses item id as its one variant', () => {
  const d = shopeeDetailFrom(
    { id: 's1', shop_id: 99 },
    {
      item_id: 5,
      item_name: 'Ball',
      item_status: 'UNLIST',
      description: 'Round',
      price_info: [{ current_price: 8, original_price: 10 }],
      stock_info_v2: { summary_info: { total_available_stock: 3 } },
      image: { image_url_list: ['u1'] },
      weight: '0.2',
    },
    null
  );
  assert.equal(d.listed, false);
  assert.equal(d.canToggleListed, true);
  assert.equal(d.variants.length, 1);
  assert.equal(d.variants[0].id, '5');
  assert.equal(d.variants[0].price, 10);
  assert.equal(d.variants[0].salePrice, 8);
  assert.equal(d.url, 'https://shopee.com.my/product/99/5');
});

test('shopeeDetailFrom: models carry ids, options and option photos', () => {
  const d = shopeeDetailFrom(
    { id: 's1', shop_id: 1 },
    { item_id: 7, item_name: 'Car', item_status: 'NORMAL' },
    {
      tier_variation: [{ name: 'Colour', option_list: [{ option: 'Red', image: { image_url: 'r.jpg' } }, { option: 'Blue' }] }],
      model: [
        { model_id: 11, tier_index: [0], price_info: [{ current_price: 5, original_price: 5 }], stock_info_v2: { summary_info: { total_available_stock: 2 } } },
        { model_id: 12, tier_index: [1], price_info: [{ current_price: 6, original_price: 6 }] },
      ],
    }
  );
  assert.deepEqual(d.tiers, [{ name: 'Colour', options: ['Red', 'Blue'] }]);
  assert.deepEqual(
    d.variants.map((v) => [v.id, v.options[0], v.price, v.salePrice, v.image]),
    [
      ['11', 'Red', 5, null, 'r.jpg'],
      ['12', 'Blue', 6, null, null],
    ]
  );
});

test('lazadaDetailFrom reads saleProp names and special price', () => {
  const d = lazadaDetailFrom(
    { id: 'l1' },
    {
      item_id: 9,
      status: 'Active',
      primary_category: 123,
      attributes: { name: 'Sword', description: '<p>Glow</p>' },
      images: ['a.jpg'],
      skus: [
        { SkuId: 1, SellerSku: 'A', price: 20, special_price: 15, quantity: 4, saleProp: { color_family: 'Red' }, package_weight: '0.3' },
        { SkuId: 2, SellerSku: 'B', price: 20, quantity: 1, saleProp: { color_family: 'Blue' } },
      ],
    }
  );
  assert.equal(d.listed, true);
  assert.equal(d.description, 'Glow');
  assert.deepEqual(d.tiers, [{ name: 'Color Family', options: ['Red', 'Blue'] }]);
  assert.equal(d.variants[0].salePrice, 15);
  assert.equal(d.variants[1].salePrice, null);
  assert.equal(d.weightKg, 0.3);
});

test('tiktokDetailFrom converts grams and sums stock', () => {
  const d = tiktokDetailFrom(
    { id: 't1' },
    {
      id: '77',
      title: 'Drone',
      status: 'DRAFT',
      package_weight: { value: '250', unit: 'GRAM' },
      main_images: [{ urls: ['m.jpg'] }],
      skus: [
        {
          id: '1',
          seller_sku: 'D1',
          price: { sale_price: '30.00' },
          inventory: [{ warehouse_id: 'w', quantity: 3 }],
          sales_attributes: [{ name: 'Colour', value_name: 'Black' }],
        },
      ],
    }
  );
  assert.equal(d.weightKg, 0.25);
  assert.equal(d.listed, false);
  assert.equal(d.canToggleListed, true);
  assert.equal(d.variants[0].stock, 3);
  assert.equal(d.variants[0].warehouseId, 'w');
  const draft = draftFromDetail(d);
  assert.deepEqual(draft.tiers, [{ name: 'Colour', options: ['Black'] }]);
  assert.equal(draft.variants[0].price, 30);
});

test('shopeeTierPlan shortens names and keeps repeated options apart', () => {
  const plan = shopeeTierPlan([{ name: 'A very long variation name', options: ['Super long option name number one', 'Super long option name number one!'] }]);
  assert.equal(plan[0].name.length <= 14, true);
  assert.equal(new Set(plan[0].options).size, 2);
  assert.ok(plan[0].options.every((o) => [...o].length <= 20));
});

test('shopee attributes: known value by id, free text as name', () => {
  const required = shopeeAttributesFrom([
    { attribute_id: 100, mandatory: true, name: 'Age', attribute_value_list: [{ value_id: 5, name: '3+' }] },
    { attribute_id: 200, mandatory: true, name: 'Material', attribute_info: { input_type: 3 }, attribute_value_list: [] },
    { attribute_id: 300, mandatory: false, name: 'Optional' },
  ]);
  assert.equal(required.length, 2);
  assert.equal(required[1].custom, true);
  const list = shopeeAttributeList({ required, attributes: { 100: '3+', 200: 'Plastic' } });
  assert.deepEqual(list, [
    { attribute_id: 100, attribute_value_list: [{ value_id: 5 }] },
    { attribute_id: 200, attribute_value_list: [{ value_id: 0, original_value_name: 'Plastic' }] },
  ]);
});

test('validateChanges refuses bad numbers', () => {
  assert.throws(() => validateChanges({ title: '  ' }));
  assert.throws(() => validateChanges({ variants: [{ id: '1', price: 0 }] }));
  assert.throws(() => validateChanges({ variants: [{ id: '1', stock: 1.5 }] }));
  assert.doesNotThrow(() => validateChanges({ variants: [{ id: '1', price: 9.9, stock: 0 }] }));
});
