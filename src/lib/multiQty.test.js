// Cases for piecesInVariant() / isMultiQty() / piecesToPack() /
// multiQtyLabels() in multiQty.js.
// Run: npm test   (plain `node --test`, no dependencies)
//
// Each row: [variant name, pieces per unit it should report (null = none)].
// Add a row whenever a real variant name is highlighted wrongly.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isMultiQty, multiQtyLabels, piecesInVariant, piecesToPack } from './multiQty.js'
import en from './i18n/translations/en.js'
import zhCN from './i18n/translations/zh-CN.js'

// Same lookup as I18nProvider's t(): exact key, else _one/_other on `count`,
// then {{var}} interpolation — so these tests check the real dictionary text.
function translator(dict) {
  const resolve = (key) => key.split('.').reduce((acc, part) => acc?.[part], dict)
  return (key, vars) => {
    let value = resolve(key)
    if (typeof value !== 'string') value = resolve(`${key}_${vars.count === 1 ? 'one' : 'other'}`)
    return value.replace(/\{\{(\w+)\}\}/g, (m, name) => (vars[name] !== undefined ? String(vars[name]) : m))
  }
}

export const PIECE_CASES = [
  // --- should trigger (2+ pieces) ---
  ['2pcs', 2],
  ['2 pcs', 2],
  ['2PCS', 2],
  ['3pc', 3],
  ['2 pieces', 2],
  ['2件', 2],
  ['2 biji', 2],
  ['Set of 2', 2],
  ['x2', 2],
  ['X 2', 2],
  ['2个', 2],
  ['2个装', 2],
  ['3 个', 3],
  ['Black, 2pcs', 2],
  ['Red (2 Pcs)', 2],
  ['Blue x3', 3],
  ['12pcs', 12],
  ['2件套', 2],
  // --- should NOT trigger ---
  ['2 in 1', null], // a 2-in-1 product is usually a single item
  ['3in1', null],
  ['1个', null],
  ['1pcs', null],
  ['1 pc', null],
  ['Set of 1', null],
  ['x1', null],
  ['250ml', null],
  ['12V', null],
  ['Size 2', null],
  ['Age 3+', null],
  ['2XL', null],
  ['Model A2', null],
  ['RTX2080', null],
  ['X200', null],
  ['60x90cm', null],
  ['60 x 90 cm', null],
  ['Pack x2m', null],
  ['Type-C 2.0', null],
  ['2m cable', null],
  ['3 inch', null],
  ['100pcs stickers', null],
  ['', null],
  [null, null],
]

test('piecesInVariant cases', () => {
  const failures = PIECE_CASES.filter(([variant, want]) => piecesInVariant(variant) !== want).map(
    ([variant, want]) => `${JSON.stringify(variant)}: want ${want}, got ${piecesInVariant(variant)}`
  )
  assert.deepEqual(failures, [])
})

// Kardon and Big Hammer only: a bare number before a word counts too
// ("2 Bottles + Tools"). Real variant names from those two stores.
export const NUMBER_STORE_CASES = [
  // --- should trigger ---
  ['2 Bottles + Tools🔥', 2],
  ['3 Bottle + Tools🔥', 3],
  ['2 Bottle', 2],
  ['3 Bottles', 3],
  ['3 Bottle🔥', 3],
  ['Set (No cloth),3 Bottle (300ML)', 3],
  ['Black,2 pcs', 2],
  ['Grey,4 pcs', 4],
  ['Tools Set (x2)', 2],
  ['10 pcs🔥', 10],
  // --- should NOT trigger ---
  ['1 Bottle + Tools', null],
  ['Black (1pcs)', null],
  ['2', null], // style number (carrot knife style 1 and 2 cost the same)
  ['4 (Nightlight)🔥', null],
  ['5 (Light)', null],
  ['4 (Premium Black)', null],
  ['Weight500G+brushhead', null],
  ['Side Inlet 1/2"', null],
  ['Top Inlet 3/4"', null],
  ['Black,20 000mAh', null],
  ['Smart clip(50000mAh)', null],
  ['20000mah+Smart Clip', null],
  ['500ML', null],
  ['Red (120ML)', null],
  ['Cloth (30*30cm)', null],
  ['Glass Oil (50ml)', null],
  ['Tape x1', null],
  ['2 in 1', null],
  ['3in1', null],
  ['3D Printing', null],
  ['2XL', null],
  ['2nd Gen', null],
  ['3 inch', null],
  ['10 x 20cm', null],
  ['10x20cm', null],
]

test('bare-number counts in Kardon and Big Hammer', () => {
  for (const store of ['Kardon', 'Big Hammer', 'big hammer']) {
    const failures = NUMBER_STORE_CASES.filter(([variant, want]) => piecesInVariant(variant, store) !== want).map(
      ([variant, want]) => `${store} ${JSON.stringify(variant)}: want ${want}, got ${piecesInVariant(variant, store)}`
    )
    assert.deepEqual(failures, [])
  }
})

test('other stores ignore bare numbers, as before', () => {
  for (const store of ['Cats Play Toy', 'Meow Fun Toy', undefined]) {
    assert.equal(piecesInVariant('2 Bottles + Tools🔥', store), null)
    assert.equal(piecesInVariant('3 Bottle', store), null)
    assert.equal(piecesInVariant('Black,2 pcs', store), 2)
  }
  // The existing cases still hold in the two stores.
  const failures = PIECE_CASES.filter(([variant, want]) => piecesInVariant(variant, 'Kardon') !== want).map(
    ([variant, want]) => `${JSON.stringify(variant)}: want ${want}, got ${piecesInVariant(variant, 'Kardon')}`
  )
  assert.deepEqual(failures, [])
})

test('Kardon labels and total for "2 Bottles + Tools"', () => {
  const t = translator(en)
  assert.equal(isMultiQty(1, '2 Bottles + Tools🔥', 'Kardon'), true)
  assert.equal(isMultiQty(1, '2 Bottles + Tools🔥', 'Cats Play Toy'), false)
  assert.equal(piecesToPack(3, '2 Bottles + Tools🔥', 'Big Hammer'), 6)
  assert.deepEqual(multiQtyLabels(2, '3 Bottle', t, 'x', 'Kardon'), {
    qty: 'x2 sets',
    total: '= 6 pcs total',
    thumb: '6 pcs',
  })
})

test('isMultiQty: quantity alone, variant alone, neither', () => {
  assert.equal(isMultiQty(2, 'Red'), true)
  assert.equal(isMultiQty(1, '2pcs'), true)
  assert.equal(isMultiQty(1, '250ml'), false)
  assert.equal(isMultiQty(1, undefined), false)
})

test('piecesToPack = qty × pieces in variant', () => {
  assert.equal(piecesToPack(1, '2pcs'), 2)
  assert.equal(piecesToPack(2, '3pcs'), 6)
  assert.equal(piecesToPack(3, 'Red'), 3)
})

test('labels: variant with a piece count spells the sum out (en)', () => {
  const t = translator(en)
  // The case that was packed as 8: qty 2 of "2pcs" is 4 pieces, not "x4 pcs".
  assert.deepEqual(multiQtyLabels(2, '2pcs', t), { qty: 'x2 sets', total: '= 4 pcs total', thumb: '4 pcs' })
  assert.deepEqual(multiQtyLabels(1, '2pcs', t), { qty: 'x1 set', total: '= 2 pcs total', thumb: '2 pcs' })
  assert.deepEqual(multiQtyLabels(2, '3pcs', t, '×'), { qty: '×2 sets', total: '= 6 pcs total', thumb: '6 pcs' })
})

test('labels: variant with a piece count (zh-CN)', () => {
  const t = translator(zhCN)
  assert.deepEqual(multiQtyLabels(2, '2pcs', t), { qty: 'x2 套', total: '= 共 4 件', thumb: '4 件' })
  assert.deepEqual(multiQtyLabels(1, '2件', t, '×'), { qty: '×1 套', total: '= 共 2 件', thumb: '2 件' })
})

test('labels: no piece count keeps the plain "x2" with no total', () => {
  for (const dict of [en, zhCN]) {
    const t = translator(dict)
    assert.deepEqual(multiQtyLabels(2, 'Red', t), { qty: 'x2', total: null, thumb: 'x2' })
    assert.deepEqual(multiQtyLabels(3, undefined, t, '×'), { qty: '×3', total: null, thumb: '×3' })
    // Multipacks sold as one item aren't a piece count either.
    assert.deepEqual(multiQtyLabels(2, '100pcs stickers', t), { qty: 'x2', total: null, thumb: 'x2' })
  }
})

test('labels: no bare "x<total> pcs" anywhere', () => {
  for (const dict of [en, zhCN]) {
    const { qty, total, thumb } = multiQtyLabels(2, '2pcs', translator(dict))
    for (const label of [qty, total, thumb]) assert.doesNotMatch(label, /^x4/)
  }
})
