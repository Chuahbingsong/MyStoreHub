// Cases for compareCatalogs() / compareVariants() in listingCompare.js.
// Run: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compareCatalogs, compareVariants, normSku, similarity } from './listingCompare.js'

const v = (id, sku, options = []) => ({ id, sku, name: options.join(' / '), options })
const p = (id, title, variants, sku = null) => ({ id, title, sku, variants })

test('normSku ignores case and spaces', () => {
  assert.equal(normSku(' ab 12 '), 'AB12')
  assert.equal(normSku(null), '')
})

test('similarity: same text is 1, unrelated text is low', () => {
  assert.equal(similarity('Baby Rattle Toy', 'baby rattle toy!'), 1)
  assert.ok(similarity('Baby Rattle Toy', 'Remote Control Car') < 0.3)
})

test('matches by SKU first, even with different titles', () => {
  const master = [p('s1', 'Montessori Busy Board Kids', [v('m1', 'BB-01')])]
  const target = [p('l1', 'Busy Board Toddler Educational', [v('k1', 'bb-01')])]
  const r = compareCatalogs(master, target)
  assert.equal(r.counts.matchedBySku, 1)
  assert.equal(r.counts.missingProducts, 0)
  assert.equal(r.counts.notOnMaster, 0)
})

test('matches by name when no SKU is shared', () => {
  const master = [p('s1', 'Capybara Plush Toy 25cm', [v('m1', null)])]
  const target = [p('t1', 'Capybara Plush Toy 25 cm', [v('k1', null)])]
  const r = compareCatalogs(master, target)
  assert.equal(r.counts.matchedByName, 1)
})

test('a near name is reported missing with the possible match', () => {
  const master = [p('s1', 'Magnetic Drawing Board Kids', [v('m1', null)])]
  const target = [p('t1', 'Magnetic Drawing Board Big Size For Toddler Gift', [v('k1', null)])]
  const r = compareCatalogs(master, target)
  assert.equal(r.counts.missingProducts, 1)
  assert.equal(r.counts.possible, 1)
  assert.equal(r.missingProducts[0].possible.target.id, 't1')
})

test('missing variants found by SKU and by options in any order', () => {
  const master = p('s1', 'Toy Car', [
    v('m1', 'CAR-R', ['Red', 'Big']),
    v('m2', null, ['Blue', 'Big']),
    v('m3', null, ['Green', 'Big']),
  ])
  const target = p('t1', 'Toy Car', [v('k1', 'car-r', ['Merah']), v('k2', null, ['big', 'blue'])])
  const { missing, extra } = compareVariants(master, target)
  assert.deepEqual(
    missing.map((x) => x.id),
    ['m3']
  )
  assert.equal(extra.length, 0)
})

test('plain product matches a target with variants', () => {
  const master = p('s1', 'Ball', [v('m1', 'BALL')])
  const target = p('t1', 'Ball', [v('k1', 'BALL-A', ['A']), v('k2', 'BALL-B', ['B'])])
  assert.equal(compareVariants(master, target).missing.length, 0)
})

test('target products nobody matched are listed as not on master', () => {
  const master = [p('s1', 'Robot Dog', [v('m1', 'RD')])]
  const target = [p('t1', 'Robot Dog', [v('k1', 'RD')]), p('t2', 'Water Gun Summer', [v('k2', 'WG')])]
  const r = compareCatalogs(master, target)
  assert.deepEqual(
    r.notOnMaster.map((x) => x.id),
    ['t2']
  )
})

test('options match ignoring spaces, and as one combined option', () => {
  const master = p('s1', 'Lightsaber', [
    v('m1', null, ['Premium Pink', '1 pcs']),
    v('m2', null, ['Upgrade Blue', '2 pcs']),
    v('m3', null, ['Red', '2 pcs']),
  ])
  const target = p('t1', 'Lightsaber', [
    v('k1', null, ['Premium Pink', '1pcs']),
    v('k2', null, ['Upgrade Blue 2pcs']),
  ])
  assert.deepEqual(
    compareVariants(master, target).missing.map((x) => x.id),
    ['m3']
  )
})

test('word order, size notes and an extra tier still match; numbered colours do not', () => {
  const master = p('s1', 'Mixed', [
    v('m1', null, ['Rotate Gold']),
    v('m2', null, ['Pink Melody', 'BathTowel']),
    v('m3', null, ['Combo 5']),
    v('m4', null, ['6 (Pink)']),
  ])
  const target = p('t1', 'Mixed', [
    v('k1', null, ['Gold Rotate']),
    v('k2', null, ['Pink Melody', 'Bath Towel (140 x 70 cm)']),
    v('k3', null, ['Gold', 'Combo 5']),
    v('k4', null, ['6 (Yellow key chain)']),
  ])
  assert.deepEqual(
    compareVariants(master, target).missing.map((x) => x.id),
    ['m4']
  )
})

test('one variant against a plain listing counts as listed', () => {
  const master = p('s1', 'Carrot Knife', [v('m1', null, ['Wood Ninja'])])
  const target = p('t1', 'Carrot Knife', [v('k1', null)])
  assert.equal(compareVariants(master, target).missing.length, 0)
})

test('options in another order with size notes still match', () => {
  const master = p('s1', 'Towel', [v('m1', null, ['White Melody', 'BathTowel']), v('m2', null, ['White Melody', 'Set 1 (2 Towel)'])])
  const target = p('t1', 'Towel', [v('k1', null, ['Bath Towel(70x140cm)', 'White Melody']), v('k2', null, ['Set', 'Pink Melody'])])
  assert.deepEqual(
    compareVariants(master, target).missing.map((x) => x.id),
    ['m2']
  )
})
