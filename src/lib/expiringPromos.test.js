import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pickExpiring } from './expiringPromos.js'

const NOW = Date.parse('2026-12-24T00:00:00Z')
const h = (n) => new Date(NOW + n * 3600_000).toISOString()

const stores = [
  {
    storeId: 's1',
    shopName: 'Cats Play Toy',
    platform: 'shopee',
    discounts: [
      { id: 1, kind: 'discount', status: 'ongoing', end: h(50) },
      { id: 2, kind: 'discount', status: 'ongoing', end: h(100) }, // past 3 days
    ],
    vouchers: [{ id: 3, kind: 'voucher', status: 'ongoing', end: h(5) }],
    addons: [{ id: 4, kind: 'addon', status: 'ongoing', end: h(-1) }], // already ended
    bundles: [{ id: 5, kind: 'bundle', status: 'ongoing', end: null }],
    errors: {},
  },
  { storeId: 's2', shopName: 'Kardon', platform: 'lazada', discounts: [], vouchers: [], errors: { vouchers: 'x' } },
  { storeId: 's3', shopName: 'TK 2', platform: 'tiktok', skipped: 'bigseller', errors: {} },
  { storeId: 's4', shopName: 'Meow', platform: 'tiktok', errors: { store: 'boom' } },
]

test('keeps only promos ending within the window, soonest first', () => {
  const { items, failedStores } = pickExpiring(stores, NOW)
  assert.deepEqual(items.map((i) => i.promo.id), [3, 1])
  assert.equal(items[0].page, '/vouchers')
  assert.equal(items[1].page, '/discounts')
  assert.deepEqual(failedStores, ['Kardon', 'Meow'])
})

test('respects the store filter', () => {
  const { items, failedStores } = pickExpiring(stores, NOW, { storeId: 's2' })
  assert.equal(items.length, 0)
  assert.deepEqual(failedStores, ['Kardon'])
})
