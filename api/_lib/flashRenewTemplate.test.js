import test from 'node:test';
import assert from 'node:assert/strict';

// supabaseAdmin is created at import time and needs a URL; nothing here talks
// to it for real — every query is stubbed.
process.env.SUPABASE_URL ??= 'http://localhost:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test-key';

const { supabaseAdmin } = await import('./supabaseAdmin.js');
const { templateEntriesFromItems, templatePayload, templateItemCount } = await import('./flashRenewTemplate.js');
const { itemOutcomes, topRejectionReasons, copyFlashSale, describeCopyResult } = await import('./flashSaleCopy.js');
const { hasMoreItemPages } = await import('./flashSaleSync.js');

/* ------------------------------ template build ----------------------------- */

const row = (item, model, status, price, stock = 5, extra = {}) => ({
  item_id: String(item),
  model_id: String(model),
  status,
  input_promotion_price: price,
  campaign_stock: stock,
  purchase_limit: 2,
  ...extra,
});

test('template keeps disabled / system-rejected variants, drops siblings, deleted and manual-rejected', () => {
  const entries = templateEntriesFromItems([
    row(1, 11, 1, 9.9), // enabled
    row(1, 12, 0, 0, 0), // never-sent sibling: price 0
    row(2, 21, 0, 4.5, 0), // disabled for stock -> kept, stock 1
    row(3, 31, 4, 7.0, 3, { reject_reason: 'price' }), // system rejected -> kept
    row(4, 41, 2, 5.0), // deleted -> out
    row(5, 51, 5, 5.0), // manual rejected -> out
  ]);
  assert.deepEqual(
    entries.map((e) => `${e.item_id}:${e.model_id}`),
    ['1:11', '2:21', '3:31']
  );
  assert.equal(entries.find((e) => e.item_id === '2').stock, 1);
  assert.equal(entries.find((e) => e.item_id === '1').was_enabled, true);
  assert.equal(entries.find((e) => e.item_id === '3').was_enabled, false);
  assert.equal(templateItemCount(entries), 3);
});

test('template payload: one entry per item, all its variants, prices unchanged', () => {
  const payload = templatePayload(
    templateEntriesFromItems([row(1, 11, 1, 9.9), row(1, 13, 0, 9.9, 2), row(2, 21, 1, 4.5)])
  );
  assert.equal(payload.length, 2);
  const one = payload.find((p) => p.item_id === 1);
  assert.deepEqual(one.models.map((m) => m.model_id), [11, 13]);
  assert.deepEqual(one.enabledModelIds, [11]);
  assert.equal(one.models[0].input_promo_price, 9.9);
  assert.equal(one.purchase_limit, 2);
});

/* ----------------------------- partial counting ---------------------------- */

const tenItems = Array.from({ length: 10 }, (_, i) => ({
  item_id: i + 1,
  purchase_limit: 1,
  models: [{ model_id: (i + 1) * 10, input_promo_price: 5, stock: 3 }],
}));

test('4 of 10 template items live -> 4/10 with a reason for each of the other 6', () => {
  const persisted = [
    ...[1, 2, 3, 4].map((i) => ({ item_id: i, model_id: i * 10, status: 1 })),
    { item_id: 5, model_id: 50, status: 4, reject_reason: 'Price is not the lowest' },
    { item_id: 6, model_id: 60, status: 4, reject_reason: 'Price is not the lowest' },
    { item_id: 7, model_id: 70, status: 0 },
    { item_id: 7, model_id: 71, status: 1 }, // unsent sibling enabled: does not count
  ];
  const out = itemOutcomes(tenItems, persisted, [{ itemId: '8', modelId: null, reason: 'Insufficient stock' }]);
  assert.equal(out.enabledItemCount, 4);
  assert.equal(out.rejections.length, 6);
  const reasons = Object.fromEntries(out.rejections.map((r) => [r.itemId, r.reason]));
  assert.equal(reasons['5'], 'Price is not the lowest');
  assert.equal(reasons['7'], 'disabled');
  assert.equal(reasons['8'], 'Insufficient stock');
  assert.equal(reasons['9'], 'not added');

  // Most common first; ties in alphabetical (locale) order.
  assert.deepEqual(topRejectionReasons(out.rejections, 2), [
    { reason: 'not added', count: 2 },
    { reason: 'Price is not the lowest', count: 2 },
  ]);
});

/* -------------------------------- pagination ------------------------------- */

test('item pages: follow total_count, empty page ends, short page ends only without a total', () => {
  assert.equal(hasMoreItemPages(50, 50, 50, 60), true);
  assert.equal(hasMoreItemPages(10, 50, 60, 60), false);
  assert.equal(hasMoreItemPages(0, 50, 50, 60), false);
  assert.equal(hasMoreItemPages(50, 50, 50, null), true);
  assert.equal(hasMoreItemPages(20, 50, 70, null), false);
  // total_count says more but this page was short: keep reading, Shopee decides
  assert.equal(hasMoreItemPages(20, 50, 20, 30), true);
});

/* ------------------------ template copy, end to end ------------------------ */

function stubSupabase() {
  const original = supabaseAdmin.from;
  supabaseAdmin.from = () => {
    const result = { data: [], error: null };
    const builder = new Proxy({}, { get: (_, p) => (p === 'then' ? (resolve) => resolve(result) : () => builder) });
    return builder;
  };
  return () => {
    supabaseAdmin.from = original;
  };
}

// A fake Shopee: refuses the batch add, accepts items one at a time except
// item 3 (and item 2 until its never-live sibling is dropped).
function stubShopee() {
  const original = globalThis.fetch;
  const added = new Map();
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ path, body });
    const ok = (response) => ({ ok: true, json: async () => ({ error: '', message: '', response }) });
    const no = (message) => ({ ok: true, json: async () => ({ error: 'error_param', message }) });
    if (path.endsWith('/create_shop_flash_sale')) return ok({ flash_sale_id: 777, status: 1 });
    if (path.endsWith('/add_shop_flash_sale_items')) {
      if (body.items.length > 1) return no('batch has an invalid item');
      const item = body.items[0];
      if (item.item_id === 3) return no('Item stock is insufficient');
      if (item.item_id === 2 && item.models.length > 1) return no('model 22 not eligible');
      added.set(item.item_id, item.models);
      return ok({});
    }
    if (path.endsWith('/get_shop_flash_sale_items')) {
      const models = [...added.entries()].flatMap(([itemId, ms]) =>
        ms.map((m) => ({
          item_id: itemId,
          model_id: m.model_id,
          status: 1,
          input_promotion_price: m.input_promo_price,
          campaign_stock: m.stock,
        }))
      );
      return ok({
        total_count: added.size,
        item_info: [...added.keys()].map((id) => ({ item_id: id, item_name: `Item ${id}` })),
        models,
      });
    }
    throw new Error(`unexpected call ${path}`);
  };
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

test('template copy: batch refused -> item by item; a refused item is skipped for this session only', async () => {
  const restoreDb = stubSupabase();
  const shopee = stubShopee();
  try {
    const template = {
      source_flash_sale_id: '555',
      items: templateEntriesFromItems([
        row(1, 11, 1, 9.9),
        row(2, 21, 1, 4.5),
        row(2, 22, 0, 4.5), // was not live: dropped on the retry if it sinks item 2
        row(3, 31, 4, 7.0),
      ]),
    };
    const store = { id: 'store', shop_id: 1, access_token: 'x', token_expires_at: new Date(Date.now() + 3_600_000).toISOString() };
    const result = await copyFlashSale(store, { template, timeslotId: '42' }, { deadline: Date.now() + 20_000 });

    assert.equal(result.status, 'partial');
    assert.equal(result.templateItemCount, 3);
    assert.equal(result.enabledItemCount, 2);
    assert.deepEqual(result.itemRejections, [{ itemId: '3', reason: 'Item stock is insufficient' }]);
    assert.equal(result.sourceFlashSaleId, '555');
    // Our bookkeeping field never reaches Shopee.
    for (const c of shopee.calls.filter((c) => c.path.endsWith('/add_shop_flash_sale_items'))) {
      for (const item of c.body.items) assert.equal('enabledModelIds' in item, false);
    }
    assert.match(describeCopyResult(result), /items 2\/3; skipped 3 \(Item stock is insufficient\)/);
    // The template itself is untouched: still 3 items next time.
    assert.equal(templateItemCount(template.items), 3);
  } finally {
    shopee.restore();
    restoreDb();
  }
});
