import { supabaseAdmin } from './supabaseAdmin.js';
import { acquireSyncLock, logSyncStart, logSyncComplete } from './shopeeSync.js';
import {
  copyFlashSale,
  describeCopyResult,
  topRejectionReasons,
  COPY_ENABLED,
  COPY_WINDOW_MS,
  COPY_MAX_PER_WINDOW,
  RENEW_SLOT_TAKEN_STATUSES,
  isMissingTable,
} from './flashSaleCopy.js';
import { sendStorePush } from './pushNotify.js';
import { loadTemplate, pickBestRecentSession, saveTemplateFromSession } from './flashRenewTemplate.js';

// Flash Deals AUTO-RENEW: does from the cron what the user did by hand every
// night from 09-20 to 12-07 (copy the store's current product set into the
// next day's slots), using the exact same copyFlashSale write + read-back.
//
// RULE (per store, opt-in, table flash_sale_auto_renew):
//   target N  = number of Shopee slots starting in the next 24h (normally 6,
//               7 on big sale days; read from flash_sale_slots, never assumed)
//   booked    = this store's upcoming sessions (flash_sales, deleted ones
//               excluded) plus auto-renew attempts that hold a session but
//               haven't been synced into flash_sales yet
//   if booked < N: copy into the EARLIEST free slot (>= MIN_LEAD_MS away)
//
// WHAT IS COPIED: the store's auto-renew TEMPLATE (flash_sale_renew_templates,
// see api/_lib/flashRenewTemplate.js), in full, every time. It used to be the
// newest session's enabled variants, and since the newest session is usually
// the last auto-renew, every rejected item was lost for good (10 -> 4 items).
// A template item Shopee refuses is skipped for that session only. Fewer live
// items than the template = PARTIAL, with a push naming the count and reasons.
//
// At most ONE copy per store per cron run (~10 min). Each copy is ~3 Shopee
// calls, so this stays far below the per-shop limits, and after the first
// fill it trickles one copy per slot that starts.
//
// NO DUPLICATES: an attempt row, unique on (store_id, timeslot_id), is written
// BEFORE create_shop_flash_sale. A slot with any attempt row is never tried
// again by auto-renew, whatever its outcome — except when the failure is
// proven to have happened before any Shopee write (beforeShopeeWrite), in
// which case the row is removed so the slot stays usable.
//
// SAFETY STOP: MAX_CONSECUTIVE_FAILURES failed runs in a row pause the store
// (e.g. Shopee permission lost) until the user switches auto-renew off and on.

const SYNC_TYPE = 'flash_sale_copy'; // shared with the manual endpoint: same rate window + lock
const HORIZON_MS = 24 * 60 * 60 * 1000;
// Never book a slot that starts this soon. The user's own nightly batch booked
// the 00:00 slot ~1h ahead without trouble; 10 min is only a guard against
// racing the slot's start.
const MIN_LEAD_MS = 10 * 60 * 1000;
// A copy is create + add + read-back: ~3-8s observed. Below this, wait for the
// next run rather than risk the cron's 60s wall mid-write.
const MIN_TIME_LEFT_MS = 15_000;
export const MAX_CONSECUTIVE_FAILURES = 3;
const SOURCE_CANDIDATES = 10;
const SESSION_STATUS_DELETED = 0;

const PUSH_COPY = {
  en: {
    fail: (n) => (n === 1 ? 'Auto-renew failed for 1 flash deal' : `Auto-renew failed for ${n} flash deals`),
    paused: (n) => `Auto-renew paused after ${n} failures`,
    partial: (got, total) => `Auto-renew partial: ${got}/${total} items`,
  },
  'zh-CN': {
    fail: (n) => `${n} 个限时抢购自动续期失败`,
    paused: (n) => `连续 ${n} 次失败，自动续期已暂停`,
    partial: (got, total) => `自动续期部分成功：${got}/${total} 个商品`,
  },
};

const PUSH_REASONS = 3;

function pushCopy(locale) {
  return PUSH_COPY[locale] ?? PUSH_COPY.en;
}

function ms(iso) {
  return new Date(iso).getTime();
}

/**
 * LEGACY, only until supabase/flash_auto_renew_template_migration.sql is
 * applied (after that the template is always used). This is the source rule
 * that caused the shrink: see the WHAT IS COPIED note at the top.
 *
 * Newest session of this store that has enabled variants in flash_sale_items.
 * That is what the user copied by hand: every store runs one product set, and
 * a change made to the newest session then carries forward.
 */
async function pickSource(storeId) {
  const { data: sessions, error } = await supabaseAdmin
    .from('flash_sales')
    .select('id, flash_sale_id, start_time, status')
    .eq('store_id', storeId)
    .neq('status', SESSION_STATUS_DELETED)
    .order('start_time', { ascending: false })
    .limit(SOURCE_CANDIDATES);
  if (error) throw new Error(`load source candidates: ${error.message}`);

  for (const s of sessions ?? []) {
    const { count, error: countError } = await supabaseAdmin
      .from('flash_sale_items')
      .select('id', { count: 'exact', head: true })
      .eq('flash_sale_row_id', s.id)
      .eq('status', 1);
    if (countError) throw new Error(`count source items: ${countError.message}`);
    if ((count ?? 0) > 0) return s;
  }
  return null;
}

/**
 * Works out whether this store needs a slot booked and, if so, which one.
 * Pure reads. Returns { slot } or { skipped, ...context }.
 */
export async function planRenew(storeId, nowMs = Date.now()) {
  const nowIso = new Date(nowMs).toISOString();

  const [slotsRes, sessionsRes, attemptsRes] = await Promise.all([
    supabaseAdmin
      .from('flash_sale_slots')
      .select('timeslot_id, start_time, end_time')
      .gt('start_time', nowIso)
      .order('start_time')
      .limit(500),
    supabaseAdmin
      .from('flash_sales')
      .select('timeslot_id, status')
      .eq('store_id', storeId)
      .gt('start_time', nowIso),
    supabaseAdmin
      .from('flash_sale_renew_attempts')
      .select('timeslot_id, status')
      .eq('store_id', storeId)
      .gt('slot_start', nowIso),
  ]);
  for (const r of [slotsRes, sessionsRes, attemptsRes]) {
    if (r.error) throw new Error(`plan auto-renew: ${r.error.message}`);
  }

  const slots = slotsRes.data ?? [];
  const target = slots.filter((s) => ms(s.start_time) <= nowMs + HORIZON_MS).length;
  if (target === 0) return { skipped: 'no-slots-cached', target };

  // Any session row on a slot makes it unusable (copyFlashSale's own guard
  // agrees); only non-deleted ones count as coverage.
  const sessionSlots = new Set((sessionsRes.data ?? []).map((s) => String(s.timeslot_id)));
  const attemptSlots = new Set((attemptsRes.data ?? []).map((a) => String(a.timeslot_id)));
  const booked = new Set([
    ...(sessionsRes.data ?? []).filter((s) => s.status !== SESSION_STATUS_DELETED).map((s) => String(s.timeslot_id)),
    ...(attemptsRes.data ?? [])
      .filter((a) => RENEW_SLOT_TAKEN_STATUSES.includes(a.status))
      .map((a) => String(a.timeslot_id)),
  ]);

  if (booked.size >= target) return { skipped: 'enough-booked', target, booked: booked.size };

  const slot = slots.find((s) => {
    const id = String(s.timeslot_id);
    return ms(s.start_time) >= nowMs + MIN_LEAD_MS && !sessionSlots.has(id) && !attemptSlots.has(id);
  });
  if (!slot) return { skipped: 'no-free-slot', target, booked: booked.size };

  return { slot, target, booked: booked.size };
}

async function updateRule(storeId, patch) {
  const { error } = await supabaseAdmin
    .from('flash_sale_auto_renew')
    .update({ ...patch, last_run_at: new Date().toISOString() })
    .eq('store_id', storeId);
  if (error) console.error('[flash-renew] failed to update rule', storeId, error);
}

// Push only when a run needs attention. A clean success stays quiet: it
// still shows in the detail sheet's last-run line and the session badge.
// A PARTIAL session gets the count ("4/10 items") and the top reasons.
async function notify(store, outcome, failures, result = null) {
  if (outcome === 'success') return;
  const name = store.shop_name ?? 'Shopee store';
  const paused = failures >= MAX_CONSECUTIVE_FAILURES;
  const partial = outcome === 'partial' && result?.templateItemCount != null;
  const reasons = partial
    ? topRejectionReasons(result.itemRejections, PUSH_REASONS)
        .map((r) => `${r.reason} (${r.count})`)
        .join('; ')
    : '';
  await sendStorePush(store, (locale) => {
    const copy = pushCopy(locale);
    return {
      title: paused
        ? copy.paused(failures)
        : partial
          ? copy.partial(result.enabledItemCount, result.templateItemCount)
          : copy.fail(1),
      body: `Shopee · ${name}${reasons ? ` — ${reasons}` : ''}`,
      url: '/flash-deals',
      tag: `flash-renew-fail-${store.id}`,
    };
  });
}

/**
 * The store's template, creating it on first use from the session with the
 * most items in the last 14 days (stores switched on before templates
 * existed and missed the migration's backfill). Returns:
 *   { template }            normal case
 *   { template: null, legacy: true }  template table not installed yet
 *   { template: null }      nothing to build one from
 */
async function resolveTemplate(storeId) {
  let template;
  try {
    template = await loadTemplate(storeId);
  } catch (err) {
    if (isMissingTable(err)) return { template: null, legacy: true };
    throw err;
  }
  if (template?.items?.length) return { template };

  const best = await pickBestRecentSession(storeId);
  if (!best) return { template: null };
  await saveTemplateFromSession(storeId, best.id, 'auto');
  return { template: await loadTemplate(storeId) };
}

/**
 * One auto-renew pass for one Shopee store. Called by api/cron/sync-all.js
 * right after a successful flash sale sync, sharing that store's deadline.
 * Never books more than one slot per call.
 */
export async function autoRenewStore(store, options = {}) {
  const deadline = options.deadline ?? Date.now() + 45_000;

  const { data: rule, error: ruleError } = await supabaseAdmin
    .from('flash_sale_auto_renew')
    .select('enabled, consecutive_failures')
    .eq('store_id', store.id)
    .maybeSingle();
  // Migration not applied yet: nothing can be switched on, so nothing to do.
  if (isMissingTable(ruleError)) return { renewed: 0, skipped: 'not-installed' };
  if (ruleError) throw new Error(`load auto-renew rule: ${ruleError.message}`);
  if (!rule?.enabled) return { renewed: 0, skipped: 'off' };
  if (!COPY_ENABLED) return { renewed: 0, skipped: 'copy-disabled' };
  if ((rule.consecutive_failures ?? 0) >= MAX_CONSECUTIVE_FAILURES) {
    return { renewed: 0, skipped: 'paused' };
  }

  const plan = await planRenew(store.id);
  if (!plan.slot) return { renewed: 0, ...plan };
  const slot = plan.slot;
  const slotId = String(slot.timeslot_id);

  if (deadline - Date.now() < MIN_TIME_LEFT_MS) return { renewed: 0, skipped: 'no-time' };

  // ---- shared limiter with the manual Copy endpoint (fails closed) ----
  const { count, error: countError } = await supabaseAdmin
    .from('sync_logs')
    .select('id', { count: 'exact', head: true })
    .eq('store_id', store.id)
    .eq('sync_type', SYNC_TYPE)
    .gte('synced_at', new Date(Date.now() - COPY_WINDOW_MS).toISOString());
  if (countError) return { renewed: 0, skipped: 'rate-limiter-unavailable' };
  if ((count ?? 0) >= COPY_MAX_PER_WINDOW) return { renewed: 0, skipped: 'rate-limited' };
  if (!(await acquireSyncLock(store.id, SYNC_TYPE))) return { renewed: 0, skipped: 'locked' };

  const failures = rule.consecutive_failures ?? 0;
  const { template, legacy } = await resolveTemplate(store.id);
  // Legacy path only while the template migration is not applied.
  const source = legacy ? await pickSource(store.id) : null;
  if (!template && !source) {
    const message = legacy
      ? 'no session with enabled items to copy from'
      : 'no auto-renew template, and no session in the last 14 days to make one from';
    await updateRule(store.id, { last_status: 'error', last_message: message, consecutive_failures: failures + 1 });
    await notify(store, 'error', failures + 1);
    return { renewed: 0, outcome: 'error', error: message };
  }
  const sourceFlashSaleId = String(template ? template.source_flash_sale_id : source.flash_sale_id);

  // ---- claim the slot BEFORE anything reaches Shopee ----
  const { data: attempt, error: claimError } = await supabaseAdmin
    .from('flash_sale_renew_attempts')
    .insert({
      store_id: store.id,
      timeslot_id: slotId,
      slot_start: slot.start_time,
      source_flash_sale_id: sourceFlashSaleId,
      status: 'pending',
    })
    .select('id')
    .single();
  if (claimError) {
    if (claimError.code === '23505') return { renewed: 0, skipped: 'slot-already-claimed' };
    throw new Error(`claim slot: ${claimError.message}`);
  }

  const logId = await logSyncStart(store.id, SYNC_TYPE);
  let outcome;
  let message;
  let flashSaleId = null;
  let result = null;

  try {
    result = await copyFlashSale(
      store,
      template ? { template, timeslotId: slotId } : { sourceRowId: source.id, timeslotId: slotId },
      { deadline, ownAttemptId: attempt.id }
    );
    outcome = result.status; // success | partial | unverified
    flashSaleId = result.flashSaleId ?? null;
    message = `[auto] ${describeCopyResult(result)}`;
  } catch (err) {
    if (err.beforeShopeeWrite) {
      outcome = 'error'; // nothing was sent — the slot stays usable
    } else if (err.shopeeRejected) {
      outcome = 'rejected'; // Shopee refused the create: no session, never retry this slot
    } else {
      outcome = 'unverified'; // network/unknown after the create call: a session may exist
    }
    message = `[auto] slot ${slotId}: ${outcome.toUpperCase()} — ${err.message}`;
    console.error(`[flash-renew] [${store.id}] slot ${slotId} ${outcome}:`, err.message);
  }

  await logSyncComplete(logId, outcome === 'success' ? 'success' : 'error', message);

  if (outcome === 'error') {
    const { error } = await supabaseAdmin.from('flash_sale_renew_attempts').delete().eq('id', attempt.id);
    if (error) console.error('[flash-renew] failed to release slot claim', attempt.id, error);
  } else {
    const update = { status: outcome, flash_sale_id: flashSaleId, message, finished_at: new Date().toISOString() };
    // Columns added by the template migration; the legacy path predates them.
    if (template) {
      update.template_item_count = result?.templateItemCount ?? null;
      update.enabled_item_count = result?.enabledItemCount ?? null;
      update.rejections = result?.itemRejections ?? null;
    }
    const { error } = await supabaseAdmin.from('flash_sale_renew_attempts').update(update).eq('id', attempt.id);
    if (error) console.error('[flash-renew] failed to record attempt', attempt.id, error);
  }

  // A created session (even partial) proves Shopee accepts writes, so it
  // clears the failure streak; an unknown outcome leaves it as it was.
  const nextFailures =
    outcome === 'success' || outcome === 'partial' ? 0 : outcome === 'unverified' ? failures : failures + 1;
  await updateRule(store.id, { last_status: outcome, last_message: message, consecutive_failures: nextFailures });
  await notify(store, outcome, nextFailures, result);

  return {
    renewed: outcome === 'success' || outcome === 'partial' ? 1 : 0,
    outcome,
    timeslotId: slotId,
    flashSaleId,
    target: plan.target,
    booked: plan.booked,
  };
}
