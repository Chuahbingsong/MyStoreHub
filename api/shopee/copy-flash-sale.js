import { supabaseAdmin } from '../_lib/supabaseAdmin.js';
import { acquireSyncLock, logSyncStart, logSyncComplete } from '../_lib/shopeeSync.js';
import {
  copyFlashSale,
  describeCopyResult,
  COPY_ENABLED,
  COPY_WINDOW_MS,
  COPY_MAX_PER_WINDOW,
  isMissingTable,
} from '../_lib/flashSaleCopy.js';
import { saveTemplateFromSession } from '../_lib/flashRenewTemplate.js';
import { withCors } from '../_lib/cors.js';
import { planCrossCopy, loadSourceRows, crossPayload } from '../_lib/flashCrossStore.js';

// Copies one flash sale session into a free upcoming slot. This is the ONLY
// endpoint in the app that writes to Shopee.
//
// COPY_ENABLED is checked first, before any store or session is loaded. See
// api/_lib/flashSaleCopy.js for the gate's history.
//
// Throttling mirrors sync-flash-sale.js, tightened because this writes:
//   1. per-store rolling window, COPY_MAX_PER_WINDOW per COPY_WINDOW_MS,
//      counted from this endpoint's own sync_logs rows. Fails CLOSED.
//   2. acquireSyncLock on store+'flash_sale_copy'.
// There is no per-session cooldown — each copy targets a different slot — but
// copyFlashSale itself refuses a slot that already holds a session for the
// store, which is the check that actually matters here.
export const config = { maxDuration: 30 };

const SYNC_TYPE = 'flash_sale_copy';

export default withCors(handler);

async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ success: false, error: 'Unauthorized' });

  const {
    data: { user },
    error: authError,
  } = await supabaseAdmin.auth.getUser(token);
  if (authError || !user) {
    console.error('[copy-flash-sale] auth verification failed', authError);
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }

  // Auto-renew switch. Saved here (service role) rather than by a browser
  // upsert, so the browser stays read-only on flash_sale_auto_renew. Writes
  // nothing to Shopee, so it sits before the Copy gate.
  if (req.query?.action === 'auto-renew') return handleAutoRenewSave(req, res, user);
  // "Set as auto-renew template": local write only, nothing reaches Shopee.
  if (req.query?.action === 'renew-template') return handleTemplateSave(req, res, user);
  // Read-only plan for copying a session into another Shopee store.
  if (req.query?.action === 'cross-plan') return handleCrossPlan(req, res, user);

  // The gate, before anything can reach Shopee.
  if (!COPY_ENABLED) {
    return res.status(503).json({
      success: false,
      error: 'Copy is not enabled yet.',
      disabled: true,
    });
  }

  const { source_row_id, timeslot_id, target_store_id, pairs } = req.body ?? {};
  if (!source_row_id || !timeslot_id) {
    return res
      .status(400)
      .json({ success: false, error: 'source_row_id and timeslot_id are required' });
  }

  const { data: source, error: sourceError } = await supabaseAdmin
    .from('flash_sales')
    .select('id, store_id, flash_sale_id')
    .eq('id', source_row_id)
    .maybeSingle();
  if (sourceError) {
    console.error('[copy-flash-sale] failed to load source', sourceError);
    return res.status(500).json({ success: false, error: 'Failed to load source session' });
  }
  if (!source) return res.status(404).json({ success: false, error: 'Source session not found' });

  const { data: store, error: storeError } = await supabaseAdmin
    .from('stores')
    .select('*')
    .eq('id', source.store_id)
    .eq('platform', 'shopee')
    .maybeSingle();
  if (storeError) {
    console.error('[copy-flash-sale] failed to load store', storeError);
    return res.status(500).json({ success: false, error: 'Failed to load store' });
  }
  if (!store) return res.status(404).json({ success: false, error: 'Store not found' });
  if (store.user_id !== user.id) return res.status(403).json({ success: false, error: 'Forbidden' });

  // Copy into ANOTHER store: everything below (rate window, lock, log, the
  // write) runs against the TARGET store; the items are mapped to its own
  // listings, prices taken from the source session.
  let target = store;
  let crossItems = null;
  if (target_store_id && String(target_store_id) !== String(store.id)) {
    const { data: other, error: otherError } = await supabaseAdmin
      .from('stores')
      .select('*')
      .eq('id', target_store_id)
      .eq('platform', 'shopee')
      .maybeSingle();
    if (otherError) return res.status(500).json({ success: false, error: 'Failed to load target store' });
    if (!other) return res.status(404).json({ success: false, error: 'Target store not found' });
    if (other.user_id !== user.id) return res.status(403).json({ success: false, error: 'Forbidden' });
    try {
      crossItems = crossPayload(await loadSourceRows(source_row_id), Array.isArray(pairs) ? pairs : []);
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
    if (crossItems.length === 0) {
      return res.status(422).json({ success: false, error: 'None of the items could be matched in this store.' });
    }
    target = other;
  }

  // ---- rolling window ----
  const windowStart = new Date(Date.now() - COPY_WINDOW_MS).toISOString();
  const { count, error: countError } = await supabaseAdmin
    .from('sync_logs')
    .select('id', { count: 'exact', head: true })
    .eq('store_id', target.id)
    .eq('sync_type', SYNC_TYPE)
    .gte('synced_at', windowStart);

  // `reason` distinguishes the refusals a caller must handle DIFFERENTLY. A
  // batching client (the multi-slot copy in src/pages/FlashDeals.jsx) cannot
  // tell them apart from the message or from retryAfterMs alone, and the
  // required wait is an order of magnitude apart:
  //   rate_limited — the rolling window; clears in at most COPY_WINDOW_MS.
  //   locked       — a copy is in flight, OR a previous one was hard-killed by
  //                  the platform and left a 'started' row holding the lock for
  //                  the full LOCK_TTL_MS (90s). retryAfterMs is a poll
  //                  interval here, NOT a time-to-clear.
  // Neither refusal writes a sync_logs row, so neither consumes rate budget.
  if (countError) {
    console.error('[copy-flash-sale] failed to read rate window, refusing', countError);
    return res.status(503).json({
      success: false,
      reason: 'rate_limiter_unavailable',
      error: 'Rate limiter unavailable, try again shortly.',
      retryAfterMs: COPY_WINDOW_MS,
    });
  }
  if ((count ?? 0) >= COPY_MAX_PER_WINDOW) {
    return res.status(429).json({
      success: false,
      reason: 'rate_limited',
      error: `Too many copies for this store. Limit is ${COPY_MAX_PER_WINDOW} per minute.`,
      retryAfterMs: COPY_WINDOW_MS,
    });
  }

  // ---- in-flight lock ----
  const canProceed = await acquireSyncLock(target.id, SYNC_TYPE);
  if (!canProceed) {
    return res.status(429).json({
      success: false,
      reason: 'locked',
      error: 'A copy is already running for this store.',
      retryAfterMs: 5_000,
    });
  }

  const logId = await logSyncStart(target.id, SYNC_TYPE);

  try {
    const result = await copyFlashSale(
      target,
      crossItems
        ? { timeslotId: timeslot_id, crossItems, crossSourceFlashSaleId: source.flash_sale_id }
        : { sourceRowId: source_row_id, timeslotId: timeslot_id },
      { deadline: Date.now() + 25_000 }
    );

    // 'partial' and 'unverified' are logged as errors, not successes — a copy
    // that didn't fully land must stay visible in sync_logs.
    const logStatus = result.status === 'success' ? 'success' : 'error';
    const detail = describeCopyResult(result);

    await logSyncComplete(logId, logStatus, detail);

    // HTTP 200 even for partial: the request was handled and the diff is the
    // payload. The caller branches on result.status, which is never inferred
    // from the write call.
    return res.status(200).json({ success: result.status === 'success', ...result });
  } catch (err) {
    console.error('[copy-flash-sale] failed', err);
    await logSyncComplete(logId, 'error', err.message);
    return res.status(502).json({ success: false, error: err.message });
  }
}

/**
 * POST ?action=auto-renew  body { store_id, enabled, source_row_id? }
 * Turns a store's flash-deal auto-renew on or off. Switching ON also clears a
 * failure pause (consecutive_failures), which is the documented way to resume,
 * and saves the auto-renew TEMPLATE from source_row_id (the session whose
 * switch was flipped): its FULL variant list, disabled / rejected ones
 * included. If that cannot be saved the switch stays off, so auto-renew never
 * runs on a template the user did not see.
 */
async function handleAutoRenewSave(req, res, user) {
  const { store_id: storeId, enabled, source_row_id: sourceRowId } = req.body ?? {};
  if (!storeId || typeof enabled !== 'boolean') {
    return res.status(400).json({ success: false, error: 'store_id and enabled (boolean) are required' });
  }

  const { data: store, error: storeError } = await supabaseAdmin
    .from('stores')
    .select('id, user_id')
    .eq('id', storeId)
    .eq('platform', 'shopee')
    .maybeSingle();
  if (storeError) {
    console.error('[copy-flash-sale] auto-renew: failed to load store', storeError);
    return res.status(500).json({ success: false, error: 'Failed to load store' });
  }
  if (!store) return res.status(404).json({ success: false, error: 'Store not found' });
  if (store.user_id !== user.id) return res.status(403).json({ success: false, error: 'Forbidden' });

  let template = null;
  if (enabled && sourceRowId) {
    try {
      template = await saveTemplateFromSession(store.id, sourceRowId, 'auto-renew-on');
    } catch (err) {
      if (isMissingTable(err)) {
        // Template migration not applied yet: the cron falls back to the old
        // source rule, so switching on still works.
        console.warn('[copy-flash-sale] flash_sale_renew_templates missing — run supabase/flash_auto_renew_template_migration.sql');
      } else {
        console.error('[copy-flash-sale] auto-renew: template save failed', err);
        return res.status(422).json({ success: false, error: `Could not save the auto-renew template: ${err.message}` });
      }
    }
  }

  const row = {
    store_id: store.id,
    enabled,
    updated_at: new Date().toISOString(),
    ...(enabled ? { consecutive_failures: 0 } : {}),
  };
  const { data: rule, error } = await supabaseAdmin
    .from('flash_sale_auto_renew')
    .upsert(row, { onConflict: 'store_id' })
    .select('store_id, enabled, consecutive_failures, last_run_at, last_status, last_message')
    .single();
  if (error) {
    console.error('[copy-flash-sale] auto-renew: save failed', error);
    return res.status(500).json({ success: false, error: `Could not save auto-renew: ${error.message}` });
  }
  return res.status(200).json({ success: true, rule, template });
}

/**
 * POST ?action=renew-template  body { source_row_id }
 * Replaces the store's auto-renew template with this session's full variant
 * list. Does not change whether auto-renew is on.
 */
async function handleTemplateSave(req, res, user) {
  const { source_row_id: sourceRowId } = req.body ?? {};
  if (!sourceRowId) return res.status(400).json({ success: false, error: 'source_row_id is required' });

  const { data: session, error: sessionError } = await supabaseAdmin
    .from('flash_sales')
    .select('id, store_id')
    .eq('id', sourceRowId)
    .maybeSingle();
  if (sessionError) {
    console.error('[copy-flash-sale] template: failed to load session', sessionError);
    return res.status(500).json({ success: false, error: 'Failed to load session' });
  }
  if (!session) return res.status(404).json({ success: false, error: 'Session not found' });

  const { data: store, error: storeError } = await supabaseAdmin
    .from('stores')
    .select('id, user_id')
    .eq('id', session.store_id)
    .eq('platform', 'shopee')
    .maybeSingle();
  if (storeError) {
    console.error('[copy-flash-sale] template: failed to load store', storeError);
    return res.status(500).json({ success: false, error: 'Failed to load store' });
  }
  if (!store) return res.status(404).json({ success: false, error: 'Store not found' });
  if (store.user_id !== user.id) return res.status(403).json({ success: false, error: 'Forbidden' });

  try {
    const template = await saveTemplateFromSession(session.store_id, session.id, 'manual');
    return res.status(200).json({ success: true, template });
  } catch (err) {
    if (isMissingTable(err)) {
      return res
        .status(503)
        .json({ success: false, error: 'Auto-renew templates are not installed yet (database migration pending).' });
    }
    console.error('[copy-flash-sale] template: save failed', err);
    return res.status(422).json({ success: false, error: err.message });
  }
}

/**
 * POST ?action=cross-plan  body { source_row_id, target_store_id }
 * Read only: how a session would map onto another Shopee store's listings,
 * per item and variant, with the reason for anything left out.
 */
async function handleCrossPlan(req, res, user) {
  const { source_row_id: sourceRowId, target_store_id: targetStoreId } = req.body ?? {};
  if (!sourceRowId || !targetStoreId) {
    return res.status(400).json({ success: false, error: 'source_row_id and target_store_id are required' });
  }
  const { data: source, error: sourceError } = await supabaseAdmin
    .from('flash_sales')
    .select('id, store_id, flash_sale_id')
    .eq('id', sourceRowId)
    .maybeSingle();
  if (sourceError) return res.status(500).json({ success: false, error: 'Failed to load source session' });
  if (!source) return res.status(404).json({ success: false, error: 'Source session not found' });

  const { data: stores, error: storesError } = await supabaseAdmin
    .from('stores')
    .select('*')
    .in('id', [source.store_id, targetStoreId])
    .eq('platform', 'shopee');
  if (storesError) return res.status(500).json({ success: false, error: 'Failed to load stores' });
  const sourceStore = (stores ?? []).find((s) => s.id === source.store_id);
  const targetStore = (stores ?? []).find((s) => s.id === targetStoreId);
  if (!sourceStore || !targetStore) return res.status(404).json({ success: false, error: 'Store not found' });
  if (sourceStore.user_id !== user.id || targetStore.user_id !== user.id) {
    return res.status(403).json({ success: false, error: 'Forbidden' });
  }

  try {
    const plan = await planCrossCopy({
      sourceStore,
      sourceRowId: source.id,
      targetStore,
      deadline: Date.now() + 25_000,
    });
    return res.status(200).json({ success: true, targetStoreId: targetStore.id, ...plan });
  } catch (err) {
    console.error('[copy-flash-sale] cross-plan failed', err);
    return res.status(502).json({ success: false, error: err.message });
  }
}
