import test from 'node:test';
import assert from 'node:assert/strict';
import { pickDueStores, BOOST_RETRY_MS } from './boostDue.js';

const NOW = Date.parse('2026-12-17T12:21:00Z');
const iso = (ms) => new Date(ms).toISOString();
const slot = (store_id, product_id, endsInMs, extra = {}) => ({
  store_id, product_id, reboostable_at: iso(NOW + endsInMs), externally_controlled: false, ...extra,
});
const rot = (store_id, ...ids) => ids.map((product_id) => ({ store_id, product_id }));

test('all five slots still boosting: not due', () => {
  const slots = [1, 2, 3, 4, 5].map((n) => slot('A', `p${n}`, 60_000));
  assert.deepEqual(
    pickDueStores({ stores: [{ id: 'A' }], slots, rotation: rot('A', 'p1', 'p2', 'p3', 'p4', 'p5'), recentAttempts: [], now: NOW }),
    []
  );
});

test('boosts ended a minute ago: due', () => {
  const slots = [1, 2, 3, 4, 5].map((n) => slot('A', `p${n}`, -60_000));
  assert.deepEqual(
    pickDueStores({ stores: [{ id: 'A' }], slots, rotation: rot('A', 'p1', 'p2', 'p3', 'p4', 'p5'), recentAttempts: [], now: NOW }),
    ['A']
  );
});

test('empty snapshot with a rotation: due', () => {
  assert.deepEqual(
    pickDueStores({ stores: [{ id: 'A' }], slots: [], rotation: rot('A', 'p1'), recentAttempts: [], now: NOW }),
    ['A']
  );
});

test('attempt in the last 5 minutes: not due again', () => {
  assert.deepEqual(
    pickDueStores({
      stores: [{ id: 'A' }], slots: [], rotation: rot('A', 'p1'),
      recentAttempts: [{ store_id: 'A', synced_at: iso(NOW - 2 * 60_000) }], now: NOW,
    }),
    []
  );
  assert.deepEqual(
    pickDueStores({
      stores: [{ id: 'A' }], slots: [], rotation: rot('A', 'p1'),
      recentAttempts: [{ store_id: 'A', synced_at: iso(NOW - BOOST_RETRY_MS - 1000) }], now: NOW,
    }),
    ['A']
  );
});

test('free slot but every rotation product is still boosting: not due', () => {
  const slots = [slot('A', 'p1', 60_000), slot('A', 'p2', 60_000)];
  assert.deepEqual(
    pickDueStores({ stores: [{ id: 'A' }], slots, rotation: rot('A', 'p1', 'p2'), recentAttempts: [], now: NOW }),
    []
  );
});

test('another booster holds a slot: not due', () => {
  const slots = [slot('A', null, 60_000, { externally_controlled: true })];
  assert.deepEqual(
    pickDueStores({ stores: [{ id: 'A' }], slots, rotation: rot('A', 'p1'), recentAttempts: [], now: NOW }),
    []
  );
});

test('no rotation: not due', () => {
  assert.deepEqual(
    pickDueStores({ stores: [{ id: 'A' }], slots: [], rotation: [], recentAttempts: [], now: NOW }),
    []
  );
});

test('stores are judged separately', () => {
  const slots = [
    ...[1, 2, 3, 4, 5].map((n) => slot('A', `a${n}`, 60_000)),
    ...[1, 2, 3, 4, 5].map((n) => slot('B', `b${n}`, -5_000)),
  ];
  const rotation = [...rot('A', 'a1', 'a2', 'a3', 'a4', 'a5'), ...rot('B', 'b1', 'b2', 'b3', 'b4', 'b5')];
  assert.deepEqual(
    pickDueStores({ stores: [{ id: 'A' }, { id: 'B' }], slots, rotation, recentAttempts: [], now: NOW }),
    ['B']
  );
});
