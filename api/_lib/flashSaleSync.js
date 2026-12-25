import { generateSign, SHOPEE_PARTNER_ID, SHOPEE_API_BASE } from './shopee.js';
import { supabaseAdmin } from './supabaseAdmin.js';
import { acquireSyncLock, logSyncStart, logSyncComplete, ensureFreshToken } from './shopeeSync.js';
import { selectAllPaged, warnIfAtCap } from './supabaseSelect.js';

// Flash Deals sync — READ-ONLY monitoring of Shopee shop flash sales.
//
// There is deliberately NO write path here. BigSeller is actively filling every
// slot on these shops (2977 sessions on Cats Play Toy, 2844 on Big Hammer, 1606
// on Meow Fun as of 2026-07-26), so MyStore Hub coexists as an observer only.
// Nothing in this file calls create/add/update/delete on Shopee.
//
// ENDPOINTS (verified live against Partner ID 2038912 on production, 2026-07-26):
//   GET /api/v2/shop_flash_sale/get_time_slot_id
//       NOTE the short name. Shopee's own doc URL says
//       get_shop_flash_sale_time_slot_id — that path returns HTTP 404
//       error_not_found. Same class of doc-vs-reality gap as the boost
//       cool_down_second case; the name below is the one that actually works.
//   GET /api/v2/shop_flash_sale/get_shop_flash_sale_list
//   GET /api/v2/shop_flash_sale/get_shop_flash_sale_items
//
// STOCK SEMANTICS — the thing most likely to be misread later:
//   campaign_stock is the ALLOCATED promo quota, NOT a remaining counter. A
//   January session with 6 clicks still reported its original campaign_stock,
//   and no enabled model was ever observed sitting at 0 (the zeros all belong
//   to status=0 disabled models). `stock` is the product's LIVE stock at request
//   time, not a campaign snapshot — identical values came back for a 6-month-old
//   session and today's ongoing one. Shopee exposes no units-sold field, so
//   "stock left" is NOT derivable from this API and is deliberately out of v1.

const EXPIRED_WINDOW_DAYS = 7;
const LIST_PAGE_LIMIT = 100; // Shopee max; offset caps at 1000 (verified: 1100 -> param_error)
const ITEM_PAGE_LIMIT = 50; // Shopee max; paginates ITEMS, not models
// Slots are shop-independent fixed windows, so they're refreshed on a slow
// timer rather than once per store per tick.
const SLOT_REFRESH_INTERVAL_MS = 12 * 60 * 60 * 1000;

const TYPE_UPCOMING = 1;
const TYPE_ONGOING = 2;
const TYPE_EXPIRED = 3;

function nowUnix() {
  return Math.floor(Date.now() / 1000);
}

function toIso(unixSeconds) {
  return unixSeconds ? new Date(unixSeconds * 1000).toISOString() : null;
}

/**
 * Signed GET against a shop_flash_sale endpoint. Common params ride the query
 * string (v2 convention). Throws on a non-empty top-level `error`, which means
 * the WHOLE call was rejected — an out-of-scope module, a dead token, or a bad
 * param name. Never returns a partially-usable body.
 */
export async function flashSaleGet(store, path, extra = {}) {
  const timestamp = nowUnix();
  const sign = generateSign(path, timestamp, store.access_token, store.shop_id);

  const params = new URLSearchParams({
    partner_id: SHOPEE_PARTNER_ID,
    timestamp: String(timestamp),
    access_token: store.access_token,
    shop_id: String(store.shop_id),
    sign,
    ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, String(v)])),
  });

  const response = await fetch(`${SHOPEE_API_BASE}${path}?${params.toString()}`);
  const data = await response.json();

  if (!response.ok || data.error) {
    console.error('[flash-sale] call rejected', path, data);
    throw new Error(data.message || data.error || `${path} rejected`);
  }

  return data;
}

/* ------------------------------ time slots -------------------------------- */

/**
 * Caches get_time_slot_id into flash_sale_slots. Shop-independent — the same
 * fixed windows come back for every shop — so this runs on a 12h timer keyed on
 * the freshest row, not once per store per cron tick.
 *
 * The horizon is ~18 days: asking for 90 days returned 109 slots ending at
 * +18.3d, so Shopee truncates rather than erroring. We ask for 30 and take
 * whatever it gives rather than hardcoding the cutoff.
 */
export async function syncFlashSaleSlots(store, options = {}) {
  const { force = false } = options;

  if (!force) {
    const { data: freshest } = await supabaseAdmin
      .from('flash_sale_slots')
      .select('observed_at')
      .order('observed_at', { ascending: false })
      .limit(1);

    const lastObserved = freshest?.[0]?.observed_at ? new Date(freshest[0].observed_at).getTime() : 0;
    if (Date.now() - lastObserved < SLOT_REFRESH_INTERVAL_MS) {
      return { slots: 0, skipped: 'fresh' };
    }
  }

  const start = nowUnix();
  const data = await flashSaleGet(store, '/api/v2/shop_flash_sale/get_time_slot_id', {
    start_time: start,
    end_time: start + 30 * 24 * 60 * 60,
  });

  // `response` is a BARE ARRAY here, not an object with a list field — unlike
  // every other endpoint in this module.
  const slots = Array.isArray(data.response) ? data.response : [];
  if (slots.length === 0) return { slots: 0 };

  const observedAt = new Date().toISOString();
  const rows = slots.map((s) => ({
    timeslot_id: String(s.timeslot_id),
    start_time: toIso(s.start_time),
    end_time: toIso(s.end_time),
    observed_at: observedAt,
  }));

  const { error } = await supabaseAdmin
    .from('flash_sale_slots')
    .upsert(rows, { onConflict: 'timeslot_id' });
  if (error) throw new Error(`failed to upsert flash_sale_slots: ${error.message}`);

  // Drop slots that have fallen out of the horizon so the table stays a window,
  // not an archive.
  await supabaseAdmin
    .from('flash_sale_slots')
    .delete()
    .lt('end_time', new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());

  return { slots: rows.length };
}

/* ----------------------------- sessions + items ---------------------------- */

/**
 * One page-loop over get_shop_flash_sale_list for a given type. Shopee returns
 * sessions newest-first (verified), and `offset` hard-caps at 1000, so the loop
 * stops at that ceiling rather than paging into a param_error.
 */
async function fetchFlashSaleList(store, type, { deadline, stopBefore = null }) {
  const sales = [];
  let offset = 0;
  let reachedEnd = false;

  while (Date.now() < deadline && offset <= 1000 - LIST_PAGE_LIMIT) {
    const data = await flashSaleGet(store, '/api/v2/shop_flash_sale/get_shop_flash_sale_list', {
      type,
      offset,
      limit: LIST_PAGE_LIMIT,
    });

    const page = data.response?.flash_sale_list ?? [];
    if (page.length === 0) {
      reachedEnd = true;
      break;
    }

    // Newest-first ordering lets an expired-window scan bail as soon as it
    // walks past the cutoff instead of paging the full ~3000-row history.
    let hitCutoff = false;
    for (const sale of page) {
      if (stopBefore != null && sale.start_time < stopBefore) {
        hitCutoff = true;
        break;
      }
      sales.push(sale);
    }
    if (hitCutoff || page.length < LIST_PAGE_LIMIT) {
      reachedEnd = true;
      break;
    }
    offset += LIST_PAGE_LIMIT;
  }

  // Only the session rows are upserted from this list (nothing is pruned on
  // its basis), so a short read is not destructive; say so instead of hiding it.
  if (!reachedEnd) {
    console.warn(`[flash-sale] [${store.id}] type=${type} list stopped at offset ${offset} (time or offset cap)`);
  }
  // Callers that act on what is ABSENT from the list (markVanishedSessions)
  // need to know the read was complete; the array stays the return value.
  sales.complete = reachedEnd;
  return sales;
}

// A live session Shopee has stopped listing for this long is treated as gone.
// Longer than a few cron ticks (~10 min each) and far longer than the ~2 min
// the session list lags behind a fresh create, so a just-copied session
// (recordCopiedSession) is never mistaken for a vanished one.
export const VANISHED_AFTER_MS = 30 * 60 * 1000;
const SESSION_STATUS_DELETED = 0;

/**
 * Pure: which stored live sessions (not ended yet) Shopee no longer lists.
 * `stored` rows need { id, flash_sale_id, end_time, observed_at, status }.
 */
export function findVanishedSessions(stored, listedIds, nowMs, graceMs = VANISHED_AFTER_MS) {
  return (stored ?? []).filter((r) => {
    if (r.status === SESSION_STATUS_DELETED) return false;
    if (listedIds.has(String(r.flash_sale_id))) return false;
    if (new Date(r.end_time).getTime() <= nowMs) return false;
    const seen = r.observed_at ? new Date(r.observed_at).getTime() : 0;
    return nowMs - seen >= graceMs;
  });
}

/**
 * Sessions deleted or replaced on Shopee (Seller Centre, BigSeller) vanish
 * from get_shop_flash_sale_list, and the upsert above never touches them
 * again — so they stayed "Live"/"Upcoming" here until their slot ended, next
 * to the session that replaced them (seen 25 Dec: 6 live for 4 stores).
 * Only runs when the upcoming AND ongoing reads were complete, and marks the
 * row deleted (status 0) rather than removing it; if Shopee lists it again,
 * the next upsert restores its real status.
 */
async function markVanishedSessions(storeId, listedIds) {
  const nowIso = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from('flash_sales')
    .select('id, flash_sale_id, end_time, observed_at, status')
    .eq('store_id', storeId)
    .gt('end_time', nowIso);
  if (error) {
    console.error(`[flash-sale] [${storeId}] vanished check failed:`, error.message);
    return 0;
  }
  const gone = findVanishedSessions(data, listedIds, Date.now());
  if (gone.length === 0) return 0;
  const { error: updateError } = await supabaseAdmin
    .from('flash_sales')
    .update({ status: SESSION_STATUS_DELETED })
    .in('id', gone.map((r) => r.id));
  if (updateError) {
    console.error(`[flash-sale] [${storeId}] could not mark vanished sessions:`, updateError.message);
    return 0;
  }
  console.log(`[flash-sale] [${storeId}] marked ${gone.length} session(s) no longer on Shopee: ${gone.map((r) => r.flash_sale_id).join(', ')}`);
  return gone.length;
}

/**
 * Paging rule shared by every get_shop_flash_sale_items loop (sync + copy
 * read-back). Shopee pages by ITEM; total_count is the item total. Keep going
 * until an empty page, total_count reached, or (when Shopee omits total_count)
 * a short page.
 */
export function hasMoreItemPages(pageLength, limit, seenItems, totalCount) {
  if (pageLength === 0) return false;
  if (totalCount != null) return seenItems < totalCount;
  return pageLength >= limit;
}

// Hard stop for a runaway loop (Shopee repeating a page): 40 x 50 = 2000
// items, ~10x the largest session observed.
const MAX_ITEM_PAGES = 40;

/**
 * Pages get_shop_flash_sale_items for one session, to the LAST page. Returns
 * the flattened model rows joined to their item_info (name + image live on
 * item_info, price and stock on models).
 *
 * Throws if it cannot read every page (deadline or page cap). It must never
 * hand back a cut-short list: persistItems prunes every stored variant that
 * is not in the list, so a partial read would delete real items.
 */
async function fetchFlashSaleItems(store, flashSaleId, { deadline }) {
  const models = [];
  const itemInfoById = new Map();
  let offset = 0;
  let totalCount = null;

  for (let page = 0; ; page += 1) {
    if (Date.now() >= deadline || page >= MAX_ITEM_PAGES) {
      throw new Error(
        `item list incomplete for fs=${flashSaleId}: stopped after ${itemInfoById.size}` +
          `${totalCount != null ? `/${totalCount}` : ''} item(s)`
      );
    }
    const data = await flashSaleGet(store, '/api/v2/shop_flash_sale/get_shop_flash_sale_items', {
      flash_sale_id: flashSaleId,
      offset,
      limit: ITEM_PAGE_LIMIT,
    });

    const resp = data.response ?? {};
    totalCount = resp.total_count ?? totalCount;
    const pageInfo = resp.item_info ?? [];

    for (const info of pageInfo) {
      itemInfoById.set(String(info.item_id), info);
    }
    models.push(...(resp.models ?? []));

    if (!hasMoreItemPages(pageInfo.length, ITEM_PAGE_LIMIT, itemInfoById.size, totalCount)) break;
    offset += ITEM_PAGE_LIMIT;
  }

  return { models, itemInfoById, totalCount: totalCount ?? itemInfoById.size };
}

/**
 * Upserts one session's models into flash_sale_items and prunes rows for models
 * Shopee no longer returns. Returns the enabled counts derived from the ITEMS
 * endpoint — which is the trustworthy source: the list endpoint reports
 * enabled_item_count=0 on expired sessions while the items endpoint still
 * returns 212 enabled models for the very same session (verified 2026-07-26).
 */
async function persistItems(storeId, flashSaleRowId, models, itemInfoById, productIdByItemId) {
  const observedAt = new Date().toISOString();

  const rows = models.map((m) => {
    const itemId = String(m.item_id);
    const info = itemInfoById.get(itemId);
    return {
      flash_sale_row_id: flashSaleRowId,
      store_id: storeId,
      item_id: itemId,
      model_id: String(m.model_id),
      item_name: info?.item_name ?? null,
      model_name: m.model_name ?? null,
      // Raw Shopee image id (e.g. "sg-11134201-7rd4m-..."), not a URL — the UI
      // prefers the synced product's image_url and builds a CDN URL from this
      // only as a fallback.
      image: info?.image ?? null,
      status: m.status ?? null,
      original_price: m.original_price ?? null,
      input_promotion_price: m.input_promotion_price ?? null,
      promotion_price_with_tax: m.promotion_price_with_tax ?? null,
      purchase_limit: m.purchase_limit ?? null,
      campaign_stock: m.campaign_stock ?? null,
      item_stock: m.stock ?? null,
      reject_reason: m.reject_reason || null,
      product_id: productIdByItemId.get(itemId) ?? null,
      observed_at: observedAt,
    };
  });

  if (rows.length > 0) {
    const { error } = await supabaseAdmin
      .from('flash_sale_items')
      .upsert(rows, { onConflict: 'flash_sale_row_id,item_id,model_id' });
    if (error) throw new Error(`failed to upsert flash_sale_items: ${error.message}`);
  }

  // Prune models this session no longer carries. Scoped to the one session, so
  // a partial fetch elsewhere can never delete another session's rows.
  const keep = rows.map((r) => `${r.item_id}:${r.model_id}`);
  // Scoped to ONE session (max ~239 models observed), so the cap is far off.
  // Truncation here would under-delete, never over-delete, but warn anyway so
  // it can't become another invisible cap.
  const { data: existing } = await supabaseAdmin
    .from('flash_sale_items')
    .select('id, item_id, model_id')
    .eq('flash_sale_row_id', flashSaleRowId);
  warnIfAtCap(`flash_sale_items.prune[${flashSaleRowId}]`, existing);

  const stale = (existing ?? []).filter((e) => !keep.includes(`${e.item_id}:${e.model_id}`));
  if (stale.length > 0) {
    await supabaseAdmin
      .from('flash_sale_items')
      .delete()
      .in('id', stale.map((s) => s.id));
  }

  const enabled = rows.filter((r) => r.status === 1);
  return {
    enabledModelCount: enabled.length,
    enabledItemCount: new Set(enabled.map((r) => r.item_id)).size,
  };
}

/* ------------------------- record a session we created --------------------- */

/**
 * Writes a session that copyFlashSale just created into flash_sales (and its
 * variants into flash_sale_items) so it shows on the Flash Deals page at once.
 * Without this a copied session was invisible until the next cron sync
 * (up to 10 min), and a copy that raced a running sync waited a full extra
 * tick.
 *
 * Built from data the copy already holds, with NO extra Shopee call:
 *   - start/end from the cached flash_sale_slots row,
 *   - status from create_shop_flash_sale's response,
 *   - variants from the copy's own read-back (get_shop_flash_sale_items).
 * get_shop_flash_sale is deliberately not used: it reports item_count=0 for
 * ~2 min after a write (see flashSaleCopy.js). The next cron sync overwrites
 * this row with Shopee's list view, so any field here is provisional.
 *
 * models === null (read-back failed) records the session row only.
 * Returns the flash_sales row id. Throws on any failure; callers treat it as
 * best-effort.
 */
export async function recordCopiedSession(store, { flashSaleId, timeslotId, status, models, itemInfoById }) {
  const { data: slot, error: slotError } = await supabaseAdmin
    .from('flash_sale_slots')
    .select('start_time, end_time')
    .eq('timeslot_id', String(timeslotId))
    .maybeSingle();
  if (slotError) throw new Error(`failed to load slot ${timeslotId}: ${slotError.message}`);
  if (!slot) throw new Error(`slot ${timeslotId} is not in flash_sale_slots`);

  const { data: row, error: upsertError } = await supabaseAdmin
    .from('flash_sales')
    .upsert(
      {
        store_id: store.id,
        flash_sale_id: String(flashSaleId),
        timeslot_id: String(timeslotId),
        status: status ?? null,
        type: TYPE_UPCOMING, // copies only ever target a future slot
        start_time: slot.start_time,
        end_time: slot.end_time,
        item_count: models ? new Set(models.map((m) => String(m.item_id))).size : null,
        // A session created seconds ago has none; the cron fills real values.
        click_count: 0,
        remindme_count: 0,
        observed_at: new Date().toISOString(),
      },
      { onConflict: 'store_id,flash_sale_id' }
    )
    .select('id')
    .single();
  if (upsertError) throw new Error(`failed to record flash sale: ${upsertError.message}`);

  if (models) {
    const { data: products, error: productsError } = await selectAllPaged(
      `products.flashMap[${store.id}]`,
      (from, to) =>
        supabaseAdmin.from('products').select('id, platform_product_id').eq('store_id', store.id).range(from, to)
    );
    if (productsError) throw new Error(`failed to load products: ${productsError.message}`);
    const productIdByItemId = new Map((products ?? []).map((p) => [String(p.platform_product_id), p.id]));

    const counts = await persistItems(store.id, row.id, models, itemInfoById ?? new Map(), productIdByItemId);
    const { error: countsError } = await supabaseAdmin
      .from('flash_sales')
      .update({
        enabled_model_count: counts.enabledModelCount,
        enabled_item_count_derived: counts.enabledItemCount,
      })
      .eq('id', row.id);
    if (countsError) throw new Error(`failed to record item counts: ${countsError.message}`);
  }

  return row.id;
}

/* --------------------------- on-demand single sync ------------------------- */

// Minimum gap between two on-demand refreshes of the SAME session. Enforced
// server-side against flash_sales.observed_at, because the button being
// disabled in the UI guards nothing — the endpoint is reachable directly.
export const SESSION_SYNC_COOLDOWN_MS = 60_000;
// Second, coarser floor: how many on-demand refreshes one STORE may run in a
// rolling window, regardless of which sessions they target. Without this, the
// per-session cooldown alone still lets someone walk 44 sessions back-to-back
// and issue ~130 Shopee calls in a minute.
export const STORE_SYNC_WINDOW_MS = 60_000;
export const STORE_SYNC_MAX_PER_WINDOW = 5;

/**
 * Refreshes ONE session on demand, reusing the same fetch/persist path the cron
 * sync uses (fetchFlashSaleItems + persistItems) rather than a parallel
 * implementation — the two must never disagree about how a session is stored.
 *
 * Call budget per invocation is deliberately small and bounded:
 *   1x get_shop_flash_sale  (authoritative session state)
 *   1x get_shop_flash_sale_list, single page (engagement counters only — see
 *      below; skipped entirely if it fails)
 *   ceil(item_count / 50) x get_shop_flash_sale_items  (1-2 in practice; these
 *      sessions carry 10 items)
 * So ~3-4 calls, versus the whole-store sync's dozens.
 *
 * ENGAGEMENT COUNTERS: get_shop_flash_sale does NOT return click_count or
 * remindme_count (verified live 2026-07-27 — the response carries only
 * timeslot_id, flash_sale_id, status, start/end_time, item_count,
 * enabled_item_count, type). Those two fields exist ONLY on the list endpoint,
 * so one single page of it is fetched to pick them up. Sessions come back
 * newest-first and these shops run ~6 sessions/day, so any session inside our
 * 7-day retention window lands on page 1 for its type. If it doesn't, the
 * stored counters are left alone rather than being zeroed.
 */
export async function syncOneFlashSale(store, flashSaleId, options = {}) {
  const deadline = options.deadline ?? Date.now() + 25_000;
  const freshStore = await ensureFreshToken(store);

  const { data: existingRow, error: rowError } = await supabaseAdmin
    .from('flash_sales')
    .select('id, store_id, flash_sale_id')
    .eq('store_id', store.id)
    .eq('flash_sale_id', String(flashSaleId))
    .maybeSingle();
  if (rowError) throw new Error(`failed to load flash sale row: ${rowError.message}`);
  if (!existingRow) throw new Error('flash sale not tracked for this store');

  const detail = await flashSaleGet(freshStore, '/api/v2/shop_flash_sale/get_shop_flash_sale', {
    flash_sale_id: flashSaleId,
  });
  const session = detail.response ?? {};

  // Best-effort engagement refresh; a failure here must not sink the sync,
  // since the session state and items above are the point of the call.
  let engagement = null;
  try {
    const listType = session.type ?? TYPE_ONGOING;
    // Newest-first, so this is normally found on page 1; keep paging (up to
    // Shopee's offset cap) rather than give up after one page.
    for (let offset = 0; offset <= 1000 - LIST_PAGE_LIMIT && Date.now() < deadline; offset += LIST_PAGE_LIMIT) {
      const listData = await flashSaleGet(
        freshStore,
        '/api/v2/shop_flash_sale/get_shop_flash_sale_list',
        { type: listType, offset, limit: LIST_PAGE_LIMIT }
      );
      const page = listData.response?.flash_sale_list ?? [];
      engagement = page.find((s) => String(s.flash_sale_id) === String(flashSaleId)) ?? null;
      if (engagement || page.length < LIST_PAGE_LIMIT) break;
    }
  } catch (err) {
    console.error(`[flash-sale] [${store.id}] engagement refresh failed for fs=${flashSaleId}:`, err.message);
  }

  const { data: products, error: productsError } = await selectAllPaged(
    `products.flashMap[${store.id}]`,
    (from, to) =>
      supabaseAdmin.from('products').select('id, platform_product_id').eq('store_id', store.id).range(from, to)
  );
  if (productsError) throw new Error(`failed to load products: ${productsError.message}`);
  const productIdByItemId = new Map((products ?? []).map((p) => [String(p.platform_product_id), p.id]));

  const { models, itemInfoById } = await fetchFlashSaleItems(freshStore, flashSaleId, { deadline });
  const counts = await persistItems(store.id, existingRow.id, models, itemInfoById, productIdByItemId);

  const update = {
    timeslot_id: session.timeslot_id != null ? String(session.timeslot_id) : undefined,
    status: session.status ?? undefined,
    type: session.type ?? undefined,
    start_time: session.start_time ? toIso(session.start_time) : undefined,
    end_time: session.end_time ? toIso(session.end_time) : undefined,
    item_count: session.item_count ?? undefined,
    enabled_item_count_reported: session.enabled_item_count ?? undefined,
    enabled_model_count: counts.enabledModelCount,
    enabled_item_count_derived: counts.enabledItemCount,
    observed_at: new Date().toISOString(),
  };
  if (engagement) {
    update.click_count = engagement.click_count ?? 0;
    update.remindme_count = engagement.remindme_count ?? 0;
  }
  // Strip the undefineds so a field Shopee omitted is left at its stored value
  // instead of being nulled out.
  for (const k of Object.keys(update)) if (update[k] === undefined) delete update[k];

  const { error: updateError } = await supabaseAdmin
    .from('flash_sales')
    .update(update)
    .eq('id', existingRow.id);
  if (updateError) throw new Error(`failed to update flash sale: ${updateError.message}`);

  return {
    flashSaleId: String(flashSaleId),
    rowId: existingRow.id,
    models: models.length,
    enabledModelCount: counts.enabledModelCount,
    enabledItemCount: counts.enabledItemCount,
    engagementRefreshed: Boolean(engagement),
    observedAt: update.observed_at,
  };
}

/**
 * Syncs one store's flash sales, read-only. Mirrors autoBoostStore's contract:
 * acquireSyncLock keyed on store.id, sync_logs started/completed bookkeeping
 * (including the timeout-visible 'started'-with-no-completion signature), and a
 * shared caller deadline it must not exceed.
 *
 * SCOPE, deliberately narrow: upcoming + ongoing + expired-within-7-days. The
 * full history is ~3000 sessions per store — pure noise and far beyond the cron
 * budget — so it is never walked.
 *
 * options.deadline: shares the caller's per-store time budget — no fresh window.
 */
export async function syncStoreFlashSales(store, options = {}) {
  const deadline = options.deadline ?? Date.now() + 45_000;

  const canProceed = await acquireSyncLock(store.id, 'flash_sales');
  if (!canProceed) {
    console.log(`[flash-sale] [${store.id}] already in progress elsewhere, skipping`);
    return { storeId: store.id, sessions: 0, locked: true };
  }

  const logId = await logSyncStart(store.id, 'flash_sales');

  try {
    const freshStore = await ensureFreshToken(store);

    // Slot cache first — cheap, shop-independent, self-throttling to 12h.
    try {
      await syncFlashSaleSlots(freshStore);
    } catch (err) {
      // A slot-cache failure must not sink the session sync; slots are only
      // reference data for the UI's calendar.
      console.error(`[flash-sale] [${store.id}] slot cache refresh failed:`, err.message);
    }

    // Paged: truncation would silently null out product_id linkage on flash
    // sale items for everything past the cap.
    const { data: products, error: productsError } = await selectAllPaged(
      `products.flashMap[${store.id}]`,
      (from, to) =>
        supabaseAdmin.from('products').select('id, platform_product_id').eq('store_id', store.id).range(from, to)
    );
    if (productsError) throw new Error(`failed to load products: ${productsError.message}`);

    const productIdByItemId = new Map(
      (products ?? []).map((p) => [String(p.platform_product_id), p.id])
    );

    const expiredCutoff = nowUnix() - EXPIRED_WINDOW_DAYS * 24 * 60 * 60;

    // Three list calls, one per type. Kept separate rather than filtering a
    // type=0 sweep, because only the expired scan needs the cutoff walk.
    const [upcoming, ongoing, expired] = [
      await fetchFlashSaleList(freshStore, TYPE_UPCOMING, { deadline }),
      await fetchFlashSaleList(freshStore, TYPE_ONGOING, { deadline }),
      await fetchFlashSaleList(freshStore, TYPE_EXPIRED, { deadline, stopBefore: expiredCutoff }),
    ];

    // Dedupe by flash_sale_id before upserting. The three list calls are
    // sequential, so a session that crosses its start boundary between the
    // type=1 and type=2 calls comes back in BOTH — and a single upsert batch
    // containing the same conflict key twice is a hard Postgres error
    // ("ON CONFLICT DO UPDATE command cannot affect row a second time"), which
    // would sink the whole store's sync. Later types win, so the freshest view
    // (ongoing over upcoming) is the one kept.
    const sessionById = new Map();
    for (const s of [...upcoming, ...ongoing, ...expired]) {
      sessionById.set(String(s.flash_sale_id), s);
    }
    const sessions = [...sessionById.values()];

    if (sessions.length === 0) {
      if (upcoming.complete && ongoing.complete) await markVanishedSessions(store.id, new Set());
      const msg = 'no flash sales in the upcoming/ongoing/last-7-days window';
      console.log(`[flash-sale] [${store.id}] ${msg}`);
      await logSyncComplete(logId, 'success', msg);
      return { storeId: store.id, sessions: 0, items: 0 };
    }

    const observedAt = new Date().toISOString();
    const sessionRows = sessions.map((s) => ({
      store_id: store.id,
      flash_sale_id: String(s.flash_sale_id),
      timeslot_id: s.timeslot_id != null ? String(s.timeslot_id) : null,
      status: s.status ?? null,
      type: s.type ?? null,
      start_time: toIso(s.start_time),
      end_time: toIso(s.end_time),
      item_count: s.item_count ?? null,
      // Stored but NOT trusted — see persistItems. The derived counts below
      // are what the UI reads.
      enabled_item_count_reported: s.enabled_item_count ?? null,
      click_count: s.click_count ?? 0,
      remindme_count: s.remindme_count ?? 0,
      observed_at: observedAt,
    }));

    const { data: upserted, error: upsertError } = await supabaseAdmin
      .from('flash_sales')
      .upsert(sessionRows, { onConflict: 'store_id,flash_sale_id' })
      // enabled_model_count comes back from the upsert because the payload
      // doesn't include it, so ON CONFLICT leaves the stored value alone.
      .select('id, flash_sale_id, enabled_model_count');
    if (upsertError) throw new Error(`failed to upsert flash_sales: ${upsertError.message}`);

    const rowIdByFlashSaleId = new Map((upserted ?? []).map((r) => [String(r.flash_sale_id), r.id]));

    let vanished = 0;
    if (upcoming.complete && ongoing.complete) {
      vanished = await markVanishedSessions(store.id, new Set(sessionById.keys()));
    }

    // Which sessions already have items stored — an expired session is
    // immutable, so its items are fetched once and never re-fetched.
    //
    // The marker is enabled_model_count, which is written ONLY after
    // persistItems succeeds. It must NOT be derived by selecting from
    // flash_sale_items: PostgREST caps an unbounded select at 1000 rows, and
    // these stores hold 10k+ item rows each, so the tail of sessions would be
    // invisible and re-fetched on every single tick — unbounded repeated work
    // that quietly consumes the whole cron budget (observed live: Cats Play Toy
    // re-syncing 15 immutable expired sessions per run).
    const rowsWithItems = new Set(
      (upserted ?? []).filter((r) => r.enabled_model_count != null).map((r) => r.id)
    );

    let itemsSynced = 0;
    let sessionsWithItems = 0;
    let deferred = 0;
    const failures = [];

    for (const session of sessions) {
      const flashSaleId = String(session.flash_sale_id);
      const rowId = rowIdByFlashSaleId.get(flashSaleId);
      if (!rowId) continue;

      const isLive = session.type === TYPE_UPCOMING || session.type === TYPE_ONGOING;
      const alreadyHaveItems = rowsWithItems.has(rowId);
      // Live sessions re-sync every tick (prices/status/quota can still change).
      // Expired ones are frozen — fetch once, then never again. A session
      // genuinely holding zero items is skipped rather than re-probed forever.
      if (!isLive && (alreadyHaveItems || (session.item_count ?? 0) === 0)) continue;

      // Whatever doesn't fit this tick is reported, not silently dropped — the
      // next cron tick picks it up because its items are still missing.
      if (Date.now() >= deadline) {
        deferred += 1;
        continue;
      }

      try {
        const { models, itemInfoById } = await fetchFlashSaleItems(freshStore, flashSaleId, { deadline });
        const counts = await persistItems(store.id, rowId, models, itemInfoById, productIdByItemId);

        await supabaseAdmin
          .from('flash_sales')
          .update({
            enabled_model_count: counts.enabledModelCount,
            enabled_item_count_derived: counts.enabledItemCount,
          })
          .eq('id', rowId);

        itemsSynced += models.length;
        sessionsWithItems += 1;
      } catch (err) {
        // One session's item fetch failing must not abort the others, and must
        // not be counted as a success — it's enumerated in the completion
        // message so a persistently broken session stays visible.
        console.error(`[flash-sale] [${store.id}] items failed for fs=${flashSaleId}:`, err.message);
        failures.push(flashSaleId);
      }
    }

    // Prune sessions that have aged out of the 7-day expired window, so the
    // table stays a rolling window instead of accreting the full history.
    const pruneBefore = new Date(Date.now() - EXPIRED_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const { error: pruneError } = await supabaseAdmin
      .from('flash_sales')
      .delete()
      .eq('store_id', store.id)
      .lt('end_time', pruneBefore);
    if (pruneError) console.error('[flash-sale] failed to prune aged sessions', store.id, pruneError);

    const msg =
      `${sessions.length} session(s) (${upcoming.length} upcoming, ${ongoing.length} ongoing, ` +
      `${expired.length} expired-7d); items synced for ${sessionsWithItems} session(s), ${itemsSynced} model row(s)` +
      (deferred > 0 ? `; ${deferred} deferred to next tick (time budget)` : '') +
      (vanished > 0 ? `; ${vanished} no longer on Shopee, marked deleted` : '') +
      (failures.length > 0 ? `; ITEM FETCH FAILED for fs: ${failures.join(', ')}` : '');

    // Sessions upserted fine but every attempted item fetch failed => error,
    // not a quiet success.
    const status = failures.length > 0 && sessionsWithItems === 0 ? 'error' : 'success';
    await logSyncComplete(logId, status, msg);
    console.log(`[flash-sale] [${store.id}] done: ${msg}`);

    return {
      storeId: store.id,
      sessions: sessions.length,
      upcoming: upcoming.length,
      ongoing: ongoing.length,
      expired: expired.length,
      items: itemsSynced,
      deferred,
      failures: failures.length,
    };
  } catch (err) {
    console.error(`[flash-sale] [${store.id}] failed:`, err.message);
    await logSyncComplete(logId, 'error', err.message);
    throw err;
  }
}
