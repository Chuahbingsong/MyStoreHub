// Run: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'

// supabaseAdmin is created at import time and needs a URL; nothing here uses it.
process.env.SUPABASE_URL ??= 'http://localhost:54321'
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test-key'
const { shopeeDraftFromItem, lazadaPayload, lazadaOption, requiredSaleDefaults, tiktokBody, validateDraft } = await import('./listingUpload.js')

const item = {
  item_id: 111,
  item_name: 'Toy Car',
  description: 'Line one\nLine <two>',
  image: { image_url_list: ['https://img/a.jpg', 'https://img/b.jpg'] },
  weight: '0.3',
  dimension: { package_length: 20, package_width: 10, package_height: 5 },
}
const models = {
  tier_variation: [{ name: 'Colour', option_list: [{ option: 'Red', image: { image_url: 'https://img/r.jpg' } }, { option: 'Blue' }] }],
  model: [
    { model_id: 1, model_sku: 'CAR-R', tier_index: [0], price_info: [{ original_price: 20, current_price: 15 }], stock_info_v2: { summary_info: { total_available_stock: 7 } } },
    { model_id: 2, model_sku: '', tier_index: [1], price_info: [{ original_price: 20 }], stock_info_v2: { summary_info: { total_available_stock: 0 } } },
  ],
}

test('draft from Shopee uses original price, options, sizes', () => {
  const d = shopeeDraftFromItem(item, models)
  assert.equal(d.variants.length, 2)
  assert.deepEqual(d.variants[0], { sku: 'CAR-R', options: ['Red'], price: 20, stock: 7, image: 'https://img/r.jpg' })
  assert.equal(d.weightKg, 0.3)
  assert.deepEqual(d.tiers, [{ name: 'Colour', options: ['Red', 'Blue'] }])
})

test('lazada payload: sale props, price change, fixed stock, escaped description', () => {
  const d = { ...shopeeDraftFromItem(item, models), categoryId: '123', priceAdjustPct: 10, stockMode: 'set', stockValue: 5 }
  const p = lazadaPayload(d, ['https://laz/a.jpg'], ['https://laz/r.jpg', null]).Request.Product
  assert.equal(p.PrimaryCategory, '123')
  assert.equal(p.Attributes.brand, 'No Brand')
  assert.equal(p.Attributes.description, '<p>Line one</p><p>Line &lt;two&gt;</p>')
  assert.equal(p.Skus.Sku[0].price, '22')
  assert.equal(p.Skus.Sku[0].quantity, '5')
  assert.deepEqual(p.Skus.Sku[1].saleProp, { Colour: 'Blue' })
  assert.equal(p.Skus.Sku[1].SellerSku, '111-2')
  assert.deepEqual(p.variation.Variation1.options.option, ['Red', 'Blue'])
})

test('tiktok body is a draft with MYR prices and warehouse stock', () => {
  const d = { ...shopeeDraftFromItem(item, models), categoryId: '999' }
  const b = tiktokBody(d, ['uri1'], 'wh1')
  assert.equal(b.save_mode, 'AS_DRAFT')
  assert.equal(b.category_version, 'v2')
  assert.deepEqual(b.skus[0].price, { amount: '20.00', currency: 'MYR' })
  assert.deepEqual(b.skus[0].inventory, [{ warehouse_id: 'wh1', quantity: 7 }])
  assert.deepEqual(b.skus[0].sales_attributes, [{ name: 'Colour', value_name: 'Red' }])
})

test('validate refuses a draft without category or price', () => {
  const d = shopeeDraftFromItem(item, models)
  assert.throws(() => validateDraft(d), /category/)
  assert.throws(() => validateDraft({ ...d, categoryId: '1', variants: [{ price: 0, options: [] }] }), /price/)
})

test('tiktok body sends required attributes by value id, or as free text', () => {
  const d = {
    ...shopeeDraftFromItem(item, models),
    categoryId: '600001',
    required: [
      { name: '101734', label: 'Contains Dangerous Goods?', values: [{ id: '1', name: 'Yes' }, { id: '2', name: 'No' }] },
      { name: '100433', label: 'Umur Yang Disyorkan', values: [], custom: true },
    ],
    attributes: { 101734: 'No', 100433: '3+' },
  }
  const b = tiktokBody(d, ['uri1'], 'wh1')
  assert.deepEqual(b.product_attributes, [
    { id: '101734', values: [{ id: '2' }] },
    { id: '100433', values: [{ name: '3+' }] },
  ])
})

test('lazada: every SKU gets a photo when any has one', () => {
  const d = { ...shopeeDraftFromItem(item, models), categoryId: '123' }
  const p = lazadaPayload(d, ['https://laz/a.jpg'], ['https://laz/r.jpg', null]).Request.Product
  assert.deepEqual(p.Skus.Sku[1].Images, { Image: ['https://laz/a.jpg'] })
})

test('lazada: cleans long options and keeps the product variation name', () => {
  const d = {
    ...shopeeDraftFromItem(item, models),
    categoryId: '123',
    tiers: [{ name: 'Type', options: ['3 color (value set)🔥', 'Blue'] }],
  }
  d.variants[0].options = ['3 color (value set)🔥']
  const p = lazadaPayload(d, ['https://laz/a.jpg'], [null, null], [], { skuDefaults: { color_family: 'MULTICOLOR' } }).Request.Product
  assert.equal(p.variation.Variation1.name, 'Type')
  assert.equal(p.variation.Variation1.options.option[0], '3 color (value set)')
  assert.deepEqual(p.Skus.Sku[0].saleProp, { Type: '3 color (value set)', color_family: 'MULTICOLOR' })
  assert.equal(p.Skus.Sku[0].color_family, undefined)
  assert.deepEqual(p.variation.Variation2, { name: 'color_family', hasImage: false, customize: false, options: { option: ['MULTICOLOR'] } })
  assert.equal(p.Skus.Sku[0].Images, undefined)
})

test('required sale defaults pick MULTICOLOR and skip what the variations cover', () => {
  const attrs = [
    { name: 'color_family', is_sale_prop: 1, is_mandatory: 1, options: [{ name: 'Red' }, { name: 'MULTICOLOR' }] },
    { name: 'Toy_Size', is_sale_prop: 1, is_mandatory: 0, options: [{ name: '20 cm' }] },
  ]
  assert.deepEqual(requiredSaleDefaults(attrs, [{ name: 'Type' }]), { color_family: 'MULTICOLOR' })
  assert.deepEqual(requiredSaleDefaults(attrs, [{ name: 'color_family' }]), {})
})

test('lazada option: at most 20 characters, no emoji', () => {
  assert.equal(lazadaOption('Bumblebee Upgrade Version Big 🔥🔥'), 'Bumblebee Upgrade Ve')
  assert.ok([...lazadaOption('x'.repeat(40))].length <= 20)
})
