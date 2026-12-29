import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prefillAttributes } from './listingPrefill.js'

const brand = { name: 'featured_characters', label: 'Featured Characters Brand', options: ['Aladdin', 'Others', 'Transformers', 'Toy Story', 'Cars'] }
const danger = { name: '101734', label: 'Contains Dangerous Goods?', options: ['Yes', 'No'] }

test('picks the option the title names', () => {
  assert.deepEqual(prefillAttributes([brand], '【Ready Stock】TransformersToys Dinosaur Robots Cars'), { featured_characters: 'Transformers' })
  assert.deepEqual(prefillAttributes([brand], 'Toy Story Inspired Spaceman & Cowboy Doll'), { featured_characters: 'Toy Story' })
})

test('falls back to Others for a character or brand field', () => {
  assert.deepEqual(prefillAttributes([brand], 'Kids carrot knife Fidget Toys'), { featured_characters: 'Others' })
})

test('never answers a yes/no question', () => {
  assert.deepEqual(prefillAttributes([danger], 'Yes No toy'), {})
})

test('does not match a short option inside a word', () => {
  assert.deepEqual(prefillAttributes([{ name: 'x', label: 'Theme', options: ['Cars'] }], 'Scarsdale toy'), {})
})
