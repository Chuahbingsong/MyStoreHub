import { generateSign, SHOPEE_PARTNER_ID, SHOPEE_API_BASE } from './shopee.js';
import { supabaseAdmin } from './supabaseAdmin.js';
import { ensureFreshToken } from './shopeeSync.js';
import { flashSaleGet, recordCopiedSession, hasMoreItemPages } from './flashSaleSync.js';
import { selectAllPaged } from './supabaseSelect.js';
import { templatePayload } from './flashRenewTemplate.js';

// Flash Deals COPY — the only WRITE path to Shopee in this codebase.
//
// Enabled 2026-07-28 after the 2 Aug slot-ownership test (see git history for
// SHIPPED DISABLED rationale). COPY_ENABLED is mirrored in
// src/pages/FlashDeals.jsx — the UI keeps its own copy because the browser
// cannot import this module. They must move together.
//
// ENDPOINTS (verified live against Partner ID 2038912 on production,
// 2026-07-27, by an actual create+add on Big Hammer):
//   POST /api/v2/shop_flash_sale/create_shop_flash_sale
//        body { timeslot_id }  -> response { timeslot_id, flash_sale_id, status }
//        That is the WHOLE response. No echo of times, no item scaffolding.
//   POST /api/v2/shop_flash_sale/add_shop_flash_sale_items
//        body { flash_sale_id, items: [{ item_id, purchase_limit,
//               models: [{ model_id, input_promo_price, stock }] }] }
//        NOTE the plural name. add_shop_flash_sale_item (singular) is a 404 —
//        same doc-vs-reality gap as get_time_slot_id on the read side.
//
// ===================== WHY THE READ-BACK IS MANDATORY ======================
// add_shop_flash_sale_items returns an EMPTY BODY on success:
//     { "request_id": "...", "error": "", "message": "", "response": {} }
// There is no failed_items list, no per-model status, no partial-failure
// reporting of any kind. Success can NEVER be inferred from the write call —
// a half-applied write is indistinguishable from a clean one at that point.
// So every copy ends with a read-back and a full per-model diff, and anything
// short of an exact match is reported as PARTIAL, never as success.
//
// Verify against get_shop_flash_sale_ITEMS only, never get_shop_flash_sale:
// the session-level endpoint is eventually consistent and reported
// item_count=0 / enabled_item_count=0 for ~2 minutes after a write that the
// items endpoint had already confirmed as complete (observed live).
// ===========================================================================

export const COPY_ENABLED = true;

// Copy is a write and costs ~3 Shopee calls (create + add + read-back page).
// Tighter than the read-only per-slot sync's budget for that reason.
export const COPY_WINDOW_MS = 60_000;
export const COPY_MAX_PER_WINDOW = 3;

const READBACK_PAGE_LIMIT = 50; // same ceiling as the sync path
// Time kept back for the read-back when adding item by item.
const READBACK_RESERVE_MS = 4_000;

function nowUnix() {
  return Math.floor(Date.now() / 1000);
}

/**
 * Signed POST against a shop_flash_sale endpoint. Mirrors flashSaleGet's
 * contract: common params on the query string, throws on a non-empty top-level
 * `error` so a rejected call can never be mistaken for a successful one.
 */
async function flashSalePost(store, path, body) {
  const timestamp = nowUnix();
  const sign = generateSign(path, timestamp, store.access_token, store.shop_id);

  const params = new URLSearchParams({
    partner_id: SHOPEE_PARTNER_ID,
    timestamp: String(timestamp),
    access_token: store.access_token,
    shop_id: String(store.shop_id),
    sign,
  });

  const response = await fetch(`${SHOPEE_API_BASE}${path}?${params.toString()}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json();

  if (!response.ok || data.error) {
    console.error('[flash-copy] call rejected', path, data);
    const err = new Error(data.message || data.error || `${path} rejected`);
    // Shopee answered and said no — distinct from a network failure, where the
    // write may or may not have landed. Auto-renew relies on this distinction
    // to tell "slot refused, no session" from "session state unknown".
    err.shopeeRejected = true;
    throw err;
  }

  return data;
}

/**
 * Groups a source session's ENABLED models into the add_shop_flash_sale_items
 * payload shape, at IDENTICAL prices to the source.
 *
 * Copying prices unchanged is the case proven safe: across 554 repeated models
 * in the 7-day window, every single one held a flat promo price over up to 44
 * consecutive sessions, so re-running a price does not trip need_lowest_price.
 * A price the user has edited is NOT that proven case, which is why this
 * function has no price-override parameter.
 *
 * Disabled/rejected models are dropped — re-sending something Shopee already
 * refused just reproduces the refusal.
 */
export function buildCopyPayload(sourceItems) {
  const enabled = sourceItems.filter((i) => i.status === 1);
  const byItem = new Map();
  for (const m of enabled) {
    const key = String(m.item_id);
    if (!byItem.has(key)) byItem.set(key, []);
    byItem.get(key).push(m);
  }

  return [...byItem.entries()].map(([itemId, models]) => ({
    item_id: Number(itemId),
    purchase_limit: models[0].purchase_limit ?? 0,
    models: models.map((m) => ({
      model_id: Number(m.model_id),
      input_promo_price: Number(m.input_promotion_price),
      // campaign_stock is the ALLOCATED quota on the source, which is exactly
      // what `stock` means on the write side. It is not a remaining counter.
      stock: m.campaign_stock ?? 1,
    })),
  }));
}

/**
 * Pages get_shop_flash_sale_items for a freshly-written session. Separate from
 * the sync path's fetcher because this one only needs the model rows and must
 * page to completion — a short read here would be misreported as a partial
 * write. If the deadline cuts the paging short it THROWS (the copy is then
 * reported as unverified) instead of returning a list that looks complete.
 */
async function readBackModels(store, flashSaleId, { deadline }) {
  const models = [];
  const itemInfoById = new Map();
  let offset = 0;
  let totalCount = null;

  for (;;) {
    if (Date.now() >= deadline) {
      throw new Error(`read-back incomplete: time ran out after ${itemInfoById.size} item(s)`);
    }
    const data = await flashSaleGet(store, '/api/v2/shop_flash_sale/get_shop_flash_sale_items', {
      flash_sale_id: flashSaleId,
      offset,
      limit: READBACK_PAGE_LIMIT,
    });

    const resp = data.response ?? {};
    totalCount = resp.total_count ?? totalCount;
    const pageInfo = resp.item_info ?? [];
    for (const info of pageInfo) itemInfoById.set(String(info.item_id), info);
    models.push(...(resp.models ?? []));

    if (!hasMoreItemPages(pageInfo.length, READBACK_PAGE_LIMIT, itemInfoById.size, totalCount)) break;
    offset += READBACK_PAGE_LIMIT;
  }

  // item_info carries name + image, which recordCopiedSession stores.
  return { models, itemInfoById, totalCount: totalCount ?? itemInfoById.size };
}

/**
 * Full per-model diff of what we SENT against what Shopee actually PERSISTED.
 * This is the only source of truth about a copy's outcome.
 */
export function diffSentVsPersisted(payloadItems, persistedModels) {
  const sent = new Map();
  for (const item of payloadItems) {
    for (const m of item.models) {
      sent.set(`${item.item_id}:${m.model_id}`, {
        itemId: String(item.item_id),
        modelId: String(m.model_id),
        price: Number(m.input_promo_price),
        stock: Number(m.stock),
      });
    }
  }

  const persisted = new Map(
    persistedModels.map((m) => [`${m.item_id}:${m.model_id}`, m])
  );

  const missing = [];
  const priceMismatches = [];
  const stockMismatches = [];
  const rejected = [];
  const unexpected = [];

  for (const [key, s] of sent) {
    const p = persisted.get(key);
    if (!p) {
      missing.push({ key, itemId: s.itemId, modelId: s.modelId, price: s.price });
      continue;
    }
    // Money compared with a half-cent tolerance rather than ===, so a float
    // round-trip can't masquerade as Shopee silently repricing.
    if (Math.abs(Number(p.input_promotion_price) - s.price) >= 0.005) {
      priceMismatches.push({ key, sent: s.price, persisted: Number(p.input_promotion_price) });
    }
    if (Number(p.campaign_stock) !== s.stock) {
      stockMismatches.push({ key, sent: s.stock, persisted: Number(p.campaign_stock) });
    }
  }

  for (const [key, p] of persisted) {
    if (!sent.has(key)) {
      // Shopee lists every variant of an added item, including siblings we
      // never sent, as disabled (status 0). Those are not rejections of
      // anything we asked for, so they are reported as `unexpected` only.
      unexpected.push({ key, modelName: p.model_name ?? null });
      continue;
    }
    // status 1 = enabled. Anything else on a model we SENT, or any
    // reject_reason at all, is surfaced rather than averaged away.
    if (p.reject_reason || (p.status != null && p.status !== 1)) {
      rejected.push({
        key,
        status: p.status ?? null,
        modelName: p.model_name ?? null,
        reason: p.reject_reason || null,
      });
    }
  }

  const clean =
    missing.length === 0 &&
    priceMismatches.length === 0 &&
    stockMismatches.length === 0 &&
    rejected.length === 0;

  return {
    sentCount: sent.size,
    persistedCount: persisted.size,
    missing,
    priceMismatches,
    stockMismatches,
    rejected,
    unexpected,
    status: clean ? 'success' : 'partial',
  };
}

/**
 * Copies one session's enabled items into a NEW flash sale on the given slot.
 *
 * Sequence, and the reason it is ordered this way:
 *   1. create_shop_flash_sale  — yields an EMPTY session. Nothing is
 *      buyer-visible at this point, so a failure here costs nothing.
 *   2. add_shop_flash_sale_items — returns an empty body; tells us nothing.
 *   3. read-back + diff — the actual verdict.
 *
 * A step-2 or step-3 failure deliberately LEAVES the created session in place
 * rather than rolling it back. Deleting on failure would destroy the evidence
 * of what went wrong, and an empty or half-filled upcoming session is
 * harmless; the returned flashSaleId always names it so it can be inspected or
 * cleaned up deliberately.
 *
 * Returns { status: 'success' | 'partial', ... } — never throws to signal a
 * partial write, because a thrown error would lose the diff.
 */
export async function copyFlashSale(
  store,
  { sourceRowId, timeslotId, template = null, crossItems = null, crossSourceFlashSaleId = null },
  options = {}
) {
  if (!COPY_ENABLED) {
    throw new Error('Copy is disabled (COPY_ENABLED=false in api/_lib/flashSaleCopy.js)');
  }

  const deadline = options.deadline ?? Date.now() + 25_000;

  // Everything up to create_shop_flash_sale is local preparation: a failure
  // there provably sent nothing to Shopee, which auto-renew needs to know (it
  // may safely retry such a slot later).
  let freshStore, source, payloadItems;
  try {
    ({ freshStore, source, payloadItems } = await prepareCopy(
      store,
      { sourceRowId, timeslotId, template, crossItems, crossSourceFlashSaleId },
      options.ownAttemptId ?? null
    ));
  } catch (err) {
    err.beforeShopeeWrite = true;
    throw err;
  }

  // ---- 1. create ----
  const created = await flashSalePost(freshStore, '/api/v2/shop_flash_sale/create_shop_flash_sale', {
    timeslot_id: Number(timeslotId),
  });
  const flashSaleId = created.response?.flash_sale_id;
  if (!flashSaleId) {
    throw new Error('create_shop_flash_sale returned no flash_sale_id');
  }
  console.log(`[flash-copy] [${store.id}] created fs=${flashSaleId} on slot ${timeslotId}`);

  // ---- 2. add items (response is empty and proves nothing) ----
  // Template mode (auto-renew) adds item by item if Shopee refuses the batch,
  // so one bad item costs only itself, for this session only.
  const { addError, addFailures, sentItems } = await addItems(freshStore, store.id, flashSaleId, payloadItems, {
    deadline,
    // A copy into ANOTHER store is item by item too: its items are mapped
    // listings that Shopee may refuse one at a time (price, stock, promotion).
    perItemFallback: Boolean(template) || Boolean(crossItems),
  });

  // ---- 3. MANDATORY read-back + diff ----
  let diff;
  let readBack;
  try {
    readBack = await readBackModels(freshStore, flashSaleId, { deadline });
    diff = diffSentVsPersisted(sentItems, readBack.models);
  } catch (err) {
    // Without a read-back we simply do not know what landed. That is reported
    // as unverified — never as success.
    console.error(`[flash-copy] [${store.id}] read-back failed for fs=${flashSaleId}:`, err.message);
    // The session itself does exist on Shopee, so record its row (no items).
    const recorded = await recordQuietly(store, {
      flashSaleId,
      timeslotId,
      status: created.response?.status,
      models: null,
    });
    return {
      status: 'unverified',
      flashSaleId: String(flashSaleId),
      timeslotId: String(timeslotId),
      sourceFlashSaleId: String(source.flash_sale_id),
      sentCount: sentItems.reduce((n, i) => n + i.models.length, 0),
      templateItemCount: payloadItems.length,
      addError,
      readBackError: err.message,
      recorded,
    };
  }

  const itemOutcome = itemOutcomes(payloadItems, readBack.models, addFailures);
  // Template mode counts ITEMS: fewer live items than the template = partial.
  // A manual copy keeps the strict per-variant verdict.
  const status = template
    ? itemOutcome.enabledItemCount < payloadItems.length
      ? 'partial'
      : 'success'
    : crossItems && diff.status === 'success' && addFailures.length === 0
      ? 'success' // batch refused but every item then went in on its own
      : addError && diff.status === 'success'
        ? 'partial'
        : diff.status;

  // ---- 4. record it locally so the page shows it now, not at the next sync ----
  const recorded = await recordQuietly(store, {
    flashSaleId,
    timeslotId,
    status: created.response?.status,
    models: readBack.models,
    itemInfoById: readBack.itemInfoById,
  });

  return {
    flashSaleId: String(flashSaleId),
    timeslotId: String(timeslotId),
    sourceFlashSaleId: String(source.flash_sale_id),
    itemCount: payloadItems.length,
    templateItemCount: payloadItems.length,
    enabledItemCount: itemOutcome.enabledItemCount,
    itemRejections: itemOutcome.rejections,
    addError,
    recorded,
    ...diff,
    // After ...diff on purpose: diff carries its own per-variant status, and
    // the verdict above (add error / template item count) must win over it.
    status,
  };
}

/**
 * recordCopiedSession, best-effort: the copy's verdict comes from Shopee and
 * must not change because a local write failed. The next cron sync records the
 * session anyway, so a failure here only delays it showing. Returns true/false.
 */
async function recordQuietly(store, session) {
  try {
    await recordCopiedSession(store, session);
    return true;
  } catch (err) {
    console.error(`[flash-copy] [${store.id}] could not record fs=${session.flashSaleId} locally:`, err.message);
    return false;
  }
}

// Session-bearing auto-renew outcomes: a session exists (or may exist) on the
// slot. Kept in step with api/_lib/flashAutoRenew.js and the CHECK constraint
// in supabase/flash_auto_renew_migration.sql.
export const RENEW_SLOT_TAKEN_STATUSES = ['pending', 'success', 'partial', 'unverified'];

/** PostgREST "table not in schema cache" or Postgres "relation does not exist". */
export function isMissingTable(error) {
  return error?.code === 'PGRST205' || error?.code === '42P01';
}

/**
 * Everything copyFlashSale does before its first Shopee write: fresh token,
 * source session + enabled items, and the slot-free guard. Any throw from here
 * means nothing reached Shopee.
 */
async function prepareCopy(store, { sourceRowId, timeslotId, template, crossItems, crossSourceFlashSaleId }, ownAttemptId) {
  const freshStore = await ensureFreshToken(store);

  let source;
  let payloadItems;
  if (crossItems) {
    // Copy from another store: items already mapped to THIS store's listings
    // (api/_lib/flashCrossStore.js crossPayload), prices from the source.
    source = { flash_sale_id: crossSourceFlashSaleId ?? 'other-store' };
    payloadItems = crossItems;
    if (payloadItems.length === 0) throw new Error('none of the items could be matched in this store');
  } else if (template) {
    // Auto-renew: the store's saved template, sent in full. Its source session
    // may long since have been pruned; only its id is kept, for the logs.
    source = { flash_sale_id: template.source_flash_sale_id ?? 'template' };
    payloadItems = templatePayload(template.items ?? []);
    if (payloadItems.length === 0) throw new Error('auto-renew template has no items');
  } else {
    ({ source, payloadItems } = await loadSourcePayload(store, sourceRowId));
  }

  // ---- guard: slot must be free for THIS store ----
  const { data: occupied, error: occupiedError } = await supabaseAdmin
    .from('flash_sales')
    .select('id, flash_sale_id')
    .eq('store_id', store.id)
    .eq('timeslot_id', String(timeslotId))
    .limit(1);
  if (occupiedError) throw new Error(`failed to check slot: ${occupiedError.message}`);
  if ((occupied ?? []).length > 0) {
    throw new Error(`slot ${timeslotId} already has a session (${occupied[0].flash_sale_id}) for this store`);
  }

  // An auto-renew session created on this slot may not have reached
  // flash_sales yet (that happens on the next sync), so its attempt row is the
  // only record of it. Auto-renew writes its own row BEFORE calling copy and
  // passes that row id as ownAttemptId, so only OTHER attempts block it.
  const { data: renewed, error: renewedError } = await supabaseAdmin
    .from('flash_sale_renew_attempts')
    .select('id, status, flash_sale_id')
    .eq('store_id', store.id)
    .eq('timeslot_id', String(timeslotId))
    .in('status', RENEW_SLOT_TAKEN_STATUSES)
    .limit(1);
  // A MISSING table (migration not applied: PGRST205 / 42P01) is not a reason
  // to block a manual Copy: auto-renew claims its slot in that table before
  // any Shopee write, so without the table no auto-renew session can exist.
  // Any other error still fails closed.
  if (renewedError && !isMissingTable(renewedError)) {
    throw new Error(`failed to check auto-renew slots: ${renewedError.message}`);
  }
  if (renewedError) {
    console.warn('[flash-copy] flash_sale_renew_attempts missing — run supabase/flash_auto_renew_migration.sql');
  }
  if ((renewed ?? []).length > 0 && renewed[0].id !== ownAttemptId) {
    throw new Error(
      `slot ${timeslotId} is already being auto-renewed for this store (${renewed[0].flash_sale_id ?? renewed[0].status})`
    );
  }

  return { freshStore, source, payloadItems };
}

/** A manual copy's source: the session's ENABLED variants (buildCopyPayload). */
async function loadSourcePayload(store, sourceRowId) {
  const { data: source, error: sourceError } = await supabaseAdmin
    .from('flash_sales')
    .select('id, store_id, flash_sale_id, start_time, end_time')
    .eq('id', sourceRowId)
    .eq('store_id', store.id)
    .maybeSingle();
  if (sourceError) throw new Error(`failed to load source session: ${sourceError.message}`);
  if (!source) throw new Error('source session not found for this store');

  const { data: sourceItems, error: itemsError } = await selectAllPaged(
    `flashCopy.source[${sourceRowId}]`,
    (from, to) =>
      supabaseAdmin
        .from('flash_sale_items')
        .select('item_id, model_id, item_name, model_name, status, input_promotion_price, campaign_stock, purchase_limit')
        .eq('flash_sale_row_id', sourceRowId)
        .range(from, to)
  );
  if (itemsError) throw new Error(`failed to load source items: ${itemsError.message}`);

  const payloadItems = buildCopyPayload(sourceItems ?? []);
  if (payloadItems.length === 0) {
    throw new Error('source session has no enabled items to copy');
  }
  return { source, payloadItems };
}

/** Payload item as Shopee expects it (drops our own bookkeeping fields). */
function toShopeeItem(item) {
  return { item_id: item.item_id, purchase_limit: item.purchase_limit, models: item.models };
}

/**
 * add_shop_flash_sale_items, returning what was sent and every per-item
 * refusal Shopee named. Shopee's own `failed_items` list is read when present
 * (it was empty on every success observed, but the field is documented).
 *
 * perItemFallback: if Shopee refuses the whole batch, add each item on its
 * own; an item refused alone is retried once with only the variants that were
 * live on the source (a sibling that was never in the deal can sink an item),
 * then skipped. Skipped items are reported, never retried in this session.
 */
async function addItems(freshStore, storeId, flashSaleId, payloadItems, { deadline, perItemFallback }) {
  const path = '/api/v2/shop_flash_sale/add_shop_flash_sale_items';
  const addFailures = [];
  const readFailed = (data) => {
    for (const f of data?.response?.failed_items ?? []) {
      const conditions = (f.unqualified_conditions ?? []).map((c) => c.unqualified_msg).filter(Boolean);
      addFailures.push({
        itemId: String(f.item_id),
        modelId: f.model_id != null ? String(f.model_id) : null,
        reason: conditions[0] || f.err_msg || f.fail_message || f.err_code || 'rejected',
      });
    }
  };

  try {
    readFailed(
      await flashSalePost(freshStore, path, {
        flash_sale_id: Number(flashSaleId),
        items: payloadItems.map(toShopeeItem),
      })
    );
    return { addError: null, addFailures, sentItems: payloadItems };
  } catch (err) {
    // Recorded, not rethrown: the add may still have applied partially, and
    // the read-back is the only way to find out. Reporting the throw alone
    // would be exactly the silent-failure mode this whole path exists to avoid.
    console.error(`[flash-copy] [${storeId}] add rejected for fs=${flashSaleId}:`, err.message);
    if (!perItemFallback || !err.shopeeRejected) {
      return { addError: err.message, addFailures, sentItems: payloadItems };
    }
  }

  // ---- per-item fallback (template mode only) ----
  const sentItems = [];
  for (const item of payloadItems) {
    if (Date.now() >= deadline - READBACK_RESERVE_MS) {
      addFailures.push({ itemId: String(item.item_id), modelId: null, reason: 'not attempted: out of time' });
      continue;
    }
    const enabledOnly = item.models.filter((m) => (item.enabledModelIds ?? []).includes(m.model_id));
    const tries = [item];
    if (enabledOnly.length > 0 && enabledOnly.length < item.models.length) tries.push({ ...item, models: enabledOnly });

    let lastError = null;
    for (const attempt of tries) {
      try {
        readFailed(
          await flashSalePost(freshStore, path, { flash_sale_id: Number(flashSaleId), items: [toShopeeItem(attempt)] })
        );
        sentItems.push(attempt);
        lastError = null;
        break;
      } catch (err) {
        lastError = err.message;
        if (!err.shopeeRejected) break; // network: state unknown, the read-back will tell
      }
    }
    if (lastError) {
      addFailures.push({ itemId: String(item.item_id), modelId: null, reason: lastError });
      sentItems.push(item); // the read-back diff reports it as missing
    }
  }
  const skipped = addFailures.length;
  return {
    addError: `batch refused; added item by item${skipped ? `, ${skipped} refused` : ''}`,
    addFailures,
    sentItems,
  };
}

/**
 * Pure: per-ITEM outcome of a copy. An item counts as live if at least one of
 * its variants came back enabled. For every other item, one reason: Shopee's
 * add refusal, else the read-back reject_reason, else its status, else "not
 * added".
 */
export function itemOutcomes(payloadItems, persistedModels, addFailures = []) {
  const MODEL_STATUS_NAME = { 0: 'disabled', 2: 'deleted', 4: 'system rejected', 5: 'manual rejected' };
  const byItem = new Map();
  for (const m of persistedModels ?? []) {
    const key = String(m.item_id);
    if (!byItem.has(key)) byItem.set(key, []);
    byItem.get(key).push(m);
  }
  const failureByItem = new Map();
  for (const f of addFailures) if (!failureByItem.has(f.itemId)) failureByItem.set(f.itemId, f.reason);

  let enabledItemCount = 0;
  const rejections = [];
  for (const item of payloadItems) {
    const itemId = String(item.item_id);
    const sentModelIds = new Set(item.models.map((m) => String(m.model_id)));
    // Only variants we sent: Shopee also lists unsent siblings as disabled.
    const models = (byItem.get(itemId) ?? []).filter((m) => sentModelIds.has(String(m.model_id)));
    if (models.some((m) => m.status === 1)) {
      enabledItemCount += 1;
      continue;
    }
    const withReason = models.find((m) => m.reject_reason);
    const reason =
      failureByItem.get(itemId) ??
      withReason?.reject_reason ??
      (models.length > 0 ? MODEL_STATUS_NAME[models[0].status] ?? `status ${models[0].status}` : 'not added');
    rejections.push({ itemId, reason: String(reason) });
  }
  return { enabledItemCount, rejections };
}

/** Pure: the n most common rejection reasons, e.g. [{ reason, count }]. */
export function topRejectionReasons(rejections, n = 3) {
  const counts = new Map();
  for (const r of rejections ?? []) counts.set(r.reason, (counts.get(r.reason) ?? 0) + 1);
  return [...counts.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
    .slice(0, n);
}

/**
 * One-line sync_logs detail for a copy result. Shared by the manual endpoint
 * and auto-renew so both read the same in the logs.
 */
export function describeCopyResult(result) {
  const items =
    result.enabledItemCount != null && result.templateItemCount != null
      ? `; items ${result.enabledItemCount}/${result.templateItemCount}`
      : '';
  // Every skipped item and why: the "skip for this session only" log.
  const skipped = result.itemRejections?.length
    ? `; skipped ${result.itemRejections.map((r) => `${r.itemId} (${r.reason})`).join(', ')}`
    : '';
  if (result.status === 'success') {
    return `fs=${result.flashSaleId} on slot ${result.timeslotId}: ${result.persistedCount}/${result.sentCount} models${items}`;
  }
  return (
    `fs=${result.flashSaleId} on slot ${result.timeslotId}: ${result.status.toUpperCase()} — ` +
    `${result.persistedCount ?? '?'}/${result.sentCount} models` +
    items +
    skipped +
    (result.missing?.length ? `; missing ${result.missing.map((m) => m.key).join(', ')}` : '') +
    (result.priceMismatches?.length ? `; price drift on ${result.priceMismatches.length}` : '') +
    (result.rejected?.length ? `; rejected ${result.rejected.length}` : '') +
    (result.addError ? `; add error: ${result.addError}` : '') +
    (result.readBackError ? `; read-back error: ${result.readBackError}` : '')
  );
}
