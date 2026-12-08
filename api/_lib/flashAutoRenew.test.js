import test from 'node:test';
import assert from 'node:assert/strict';

// supabaseAdmin is created at import time and needs a URL; nothing here talks
// to it for real — every query is stubbed below.
process.env.SUPABASE_URL ??= 'http://localhost:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test-key';

const { supabaseAdmin } = await import('./supabaseAdmin.js');
const { diffSentVsPersisted } = await import('./flashSaleCopy.js');
const { planRenew } = await import('./flashAutoRenew.js');

/* ------------------------- "Partial" reporting fix ------------------------- */

const sentItems = [
  { item_id: 1, models: [{ model_id: 11, input_promo_price: 9.9, stock: 5 }] },
  { item_id: 2, models: [{ model_id: 21, input_promo_price: 4.5, stock: 3 }] },
];

test('unsent disabled sibling variants are not rejections', () => {
  const diff = diffSentVsPersisted(sentItems, [
    { item_id: 1, model_id: 11, input_promotion_price: 9.9, campaign_stock: 5, status: 1 },
    { item_id: 1, model_id: 12, input_promotion_price: 0, campaign_stock: 0, status: 0 }, // sibling, never sent
    { item_id: 2, model_id: 21, input_promotion_price: 4.5, campaign_stock: 3, status: 1 },
  ]);
  assert.equal(diff.status, 'success');
  assert.equal(diff.rejected.length, 0);
  assert.equal(diff.unexpected.length, 1);
});

test('a SENT variant that came back disabled is still a rejection', () => {
  const diff = diffSentVsPersisted(sentItems, [
    { item_id: 1, model_id: 11, input_promotion_price: 9.9, campaign_stock: 5, status: 1 },
    { item_id: 2, model_id: 21, input_promotion_price: 4.5, campaign_stock: 3, status: 0, reject_reason: 'price' },
  ]);
  assert.equal(diff.status, 'partial');
  assert.deepEqual(diff.rejected.map((r) => r.key), ['2:21']);
});

/* ------------------------------ slot planning ------------------------------ */

const H = 3_600_000;
const NOW = Date.parse('2026-12-08T14:30:00Z'); // 22:30 MYT, when the user usually renewed
const iso = (offsetH) => new Date(NOW + offsetH * H).toISOString();

// Stub supabaseAdmin.from(table): every builder method chains, and awaiting
// the builder yields the canned rows for that table (already "filtered").
function stubTables(tables) {
  const original = supabaseAdmin.from;
  supabaseAdmin.from = (table) => {
    const result = { data: tables[table] ?? [], error: null };
    const builder = new Proxy(
      {},
      {
        get(_, prop) {
          if (prop === 'then') return (resolve) => resolve(result);
          return () => builder;
        },
      }
    );
    return builder;
  };
  return () => {
    supabaseAdmin.from = original;
  };
}

// A normal day: 6 slots in the next 24h (MYT 00, 09, 12, 14, 16, 20), then more.
const daySlots = [1.5, 10.5, 13.5, 15.5, 17.5, 21.5, 25.5, 34.5].map((h, i) => ({
  timeslot_id: `s${i}`,
  start_time: iso(h),
}));

test('N comes from the slot catalogue: 6 on a normal day, books the earliest free slot', async () => {
  const restore = stubTables({ flash_sale_slots: daySlots, flash_sales: [], flash_sale_renew_attempts: [] });
  try {
    const plan = await planRenew('store', NOW);
    assert.equal(plan.target, 6);
    assert.equal(plan.slot.timeslot_id, 's0');
  } finally {
    restore();
  }
});

test('7 slots in the next 24h (sale day) means N = 7, not a hardcoded 6', async () => {
  const saleDay = [0.5, 2.5, 10.5, 13.5, 15.5, 17.5, 21.5, 30].map((h, i) => ({
    timeslot_id: `x${i}`,
    start_time: iso(h),
  }));
  const booked = saleDay.slice(0, 6).map((s) => ({ timeslot_id: s.timeslot_id, status: 1 }));
  const restore = stubTables({ flash_sale_slots: saleDay, flash_sales: booked, flash_sale_renew_attempts: [] });
  try {
    const plan = await planRenew('store', NOW);
    assert.equal(plan.target, 7);
    assert.equal(plan.booked, 6);
    assert.equal(plan.slot.timeslot_id, 'x6');
  } finally {
    restore();
  }
});

test('enough booked -> nothing to do', async () => {
  const booked = daySlots.slice(0, 6).map((s) => ({ timeslot_id: s.timeslot_id, status: 1 }));
  const restore = stubTables({ flash_sale_slots: daySlots, flash_sales: booked, flash_sale_renew_attempts: [] });
  try {
    const plan = await planRenew('store', NOW);
    assert.equal(plan.skipped, 'enough-booked');
  } finally {
    restore();
  }
});

test('unsynced auto-renew sessions count as booked; rejected slots are skipped, never retried', async () => {
  const restore = stubTables({
    flash_sale_slots: daySlots,
    flash_sales: [{ timeslot_id: 's0', status: 1 }],
    flash_sale_renew_attempts: [
      { timeslot_id: 's1', status: 'success' }, // created, not synced yet -> booked
      { timeslot_id: 's2', status: 'rejected' }, // Shopee refused -> not booked, not retried
    ],
  });
  try {
    const plan = await planRenew('store', NOW);
    assert.equal(plan.booked, 2);
    assert.equal(plan.slot.timeslot_id, 's3');
  } finally {
    restore();
  }
});

test('a slot starting within 10 minutes is never booked; deleted sessions do not count as cover', async () => {
  const slots = [{ timeslot_id: 'soon', start_time: iso(0.1) }, ...daySlots];
  const restore = stubTables({
    flash_sale_slots: slots,
    flash_sales: [{ timeslot_id: 's0', status: 0 }], // deleted on Shopee
    flash_sale_renew_attempts: [],
  });
  try {
    const plan = await planRenew('store', NOW);
    assert.equal(plan.booked, 0);
    // 'soon' is too close and s0 still holds a (deleted) session row -> s1
    assert.equal(plan.slot.timeslot_id, 's1');
  } finally {
    restore();
  }
});

/* --------------------------- migration not applied -------------------------- */

test('missing auto-renew table: cron skips quietly instead of erroring', async () => {
  const { autoRenewStore } = await import('./flashAutoRenew.js');
  const original = supabaseAdmin.from;
  supabaseAdmin.from = () => {
    const result = { data: null, error: { code: 'PGRST205', message: 'Could not find the table' } };
    const builder = new Proxy({}, { get: (_, p) => (p === 'then' ? (resolve) => resolve(result) : () => builder) });
    return builder;
  };
  try {
    const out = await autoRenewStore({ id: 'store' }, { deadline: Date.now() + 30_000 });
    assert.equal(out.skipped, 'not-installed');
  } finally {
    supabaseAdmin.from = original;
  }
});

test('isMissingTable recognises PostgREST and Postgres codes only', async () => {
  const { isMissingTable } = await import('./flashSaleCopy.js');
  assert.equal(isMissingTable({ code: 'PGRST205' }), true);
  assert.equal(isMissingTable({ code: '42P01' }), true);
  assert.equal(isMissingTable({ code: '42501' }), false); // permission denied must still fail closed
  assert.equal(isMissingTable(null), false);
});
