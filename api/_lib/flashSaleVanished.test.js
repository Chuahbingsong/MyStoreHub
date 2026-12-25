import test from 'node:test';
import assert from 'node:assert/strict';

process.env.SUPABASE_URL ??= 'http://localhost:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test-key';
const { findVanishedSessions, VANISHED_AFTER_MS } = await import('./flashSaleSync.js');

const NOW = Date.parse('2026-12-25T15:40:00Z');
const iso = (ms) => new Date(ms).toISOString();
const row = (id, extra = {}) => ({
  id: `row-${id}`,
  flash_sale_id: id,
  status: 1,
  end_time: iso(NOW + 20 * 60_000),
  observed_at: iso(NOW - 12 * 3_600_000),
  ...extra,
});

test('a live session Shopee stopped listing 12h ago is vanished', () => {
  const out = findVanishedSessions([row('540307364331727'), row('540485991351402')], new Set(['540485991351402']), NOW);
  assert.deepEqual(out.map((r) => r.flash_sale_id), ['540307364331727']);
});

test('a session seen within the grace period is kept (just copied, list lag)', () => {
  const out = findVanishedSessions([row('1', { observed_at: iso(NOW - 2 * 60_000) })], new Set(), NOW);
  assert.equal(out.length, 0);
});

test('just past the grace period counts', () => {
  const out = findVanishedSessions([row('1', { observed_at: iso(NOW - VANISHED_AFTER_MS) })], new Set(), NOW);
  assert.equal(out.length, 1);
});

test('ended sessions and already-deleted ones are left alone', () => {
  const out = findVanishedSessions(
    [row('1', { end_time: iso(NOW - 1) }), row('2', { status: 0 })],
    new Set(),
    NOW
  );
  assert.equal(out.length, 0);
});
