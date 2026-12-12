import { supabaseAdmin } from './supabaseAdmin.js';
import { selectAllPaged } from './supabaseSelect.js';

// Flash Deals AUTO-RENEW TEMPLATE: one stable product set per store.
//
// WHY: auto-renew used to copy the NEWEST session's ENABLED variants. The
// newest session is usually the one auto-renew made on its previous run, so
// any variant Shopee rejected or disabled in one copy (stock, quota, price)
// was never sent again: each session could only lose items, 10 -> 4 within
// days. Now every auto-renew copies this template in full. A variant Shopee
// rejects is skipped for THAT session only; it is never removed from here.
//
// The template is stored as JSON on one row (flash_sale_renew_templates), so
// it is replaced atomically and outlives the 7-day session prune (no foreign
// key to flash_sales). Written only by the server (service role).

// Shopee model status: 0 disabled, 1 enabled, 2 deleted, 4 system rejected,
// 5 manual rejected. Disabled and system-rejected variants are kept: those are
// mostly stock / quota / one-off price refusals that can pass next time.
// Deleted (2) and manual-rejected (5) ones were removed on purpose.
const TEMPLATE_MODEL_STATUSES = new Set([0, 1, 4]);

// Recent sessions considered when a store needs a template and has none.
export const TEMPLATE_LOOKBACK_DAYS = 14;
const SESSION_STATUS_DELETED = 0;

/**
 * Pure: a session's FULL variant list (flash_sale_items rows) -> template
 * entries. A non-enabled variant is kept only if it carries a real promo price:
 * Shopee lists every sibling variant of an added item as disabled with price 0,
 * and those were never part of the deal.
 */
export function templateEntriesFromItems(rows) {
  const out = [];
  const seen = new Set();
  for (const r of rows ?? []) {
    const status = r.status == null ? null : Number(r.status);
    const price = Number(r.input_promotion_price);
    if (!TEMPLATE_MODEL_STATUSES.has(status) || !(price > 0)) continue;
    const key = `${r.item_id}:${r.model_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const stock = Number(r.campaign_stock);
    out.push({
      item_id: String(r.item_id),
      model_id: String(r.model_id),
      item_name: r.item_name ?? null,
      model_name: r.model_name ?? null,
      input_promo_price: price,
      // campaign_stock is the allocated quota. A variant disabled for stock
      // can come back at 0; send 1 rather than drop it, Shopee decides.
      stock: stock > 0 ? stock : 1,
      purchase_limit: r.purchase_limit ?? 0,
      was_enabled: status === 1,
    });
  }
  return out;
}

/** Distinct Shopee items in a template. */
export function templateItemCount(entries) {
  return new Set((entries ?? []).map((e) => String(e.item_id))).size;
}

/**
 * Pure: template entries -> add_shop_flash_sale_items payload. One entry per
 * item; purchase_limit is per item on Shopee, so the first variant's wins.
 */
export function templatePayload(entries) {
  const byItem = new Map();
  for (const e of entries ?? []) {
    const key = String(e.item_id);
    if (!byItem.has(key)) byItem.set(key, []);
    byItem.get(key).push(e);
  }
  return [...byItem.entries()].map(([itemId, models]) => ({
    item_id: Number(itemId),
    purchase_limit: Number(models[0].purchase_limit ?? 0),
    models: models.map((m) => ({
      model_id: Number(m.model_id),
      input_promo_price: Number(m.input_promo_price),
      stock: Number(m.stock),
    })),
    // Variants that were live on the source. Used only by the per-item retry
    // in flashSaleCopy.js; stripped before anything is sent to Shopee.
    enabledModelIds: models.filter((m) => m.was_enabled).map((m) => Number(m.model_id)),
  }));
}

async function loadSessionItems(rowId) {
  const { data, error } = await selectAllPaged(`flashTemplate.items[${rowId}]`, (from, to) =>
    supabaseAdmin
      .from('flash_sale_items')
      .select('item_id, model_id, item_name, model_name, status, input_promotion_price, campaign_stock, purchase_limit')
      .eq('flash_sale_row_id', rowId)
      .range(from, to)
  );
  if (error) throw new Error(`load session items: ${error.message}`);
  return data ?? [];
}

/**
 * Saves the template for a store from one of its sessions (flash_sales row
 * id). Replaces any existing template. Returns the saved template summary.
 * Throws if the session is not this store's or yields no usable variants.
 */
export async function saveTemplateFromSession(storeId, rowId, setBy) {
  const { data: session, error } = await supabaseAdmin
    .from('flash_sales')
    .select('id, store_id, flash_sale_id')
    .eq('id', rowId)
    .eq('store_id', storeId)
    .maybeSingle();
  if (error) throw new Error(`load session: ${error.message}`);
  if (!session) throw new Error('session not found for this store');

  const entries = templateEntriesFromItems(await loadSessionItems(session.id));
  if (entries.length === 0) throw new Error('this session has no variants to use as a template');

  const row = {
    store_id: storeId,
    source_flash_sale_id: String(session.flash_sale_id),
    items: entries,
    item_count: templateItemCount(entries),
    model_count: entries.length,
    set_by: setBy,
    updated_at: new Date().toISOString(),
  };
  const { data: saved, error: saveError } = await supabaseAdmin
    .from('flash_sale_renew_templates')
    .upsert(row, { onConflict: 'store_id' })
    .select('store_id, source_flash_sale_id, item_count, model_count, set_by, updated_at')
    .single();
  if (saveError) {
    const err = new Error(`save template: ${saveError.message}`);
    err.code = saveError.code;
    throw err;
  }
  return saved;
}

/**
 * The store's session with the most template-worthy items among the last
 * TEMPLATE_LOOKBACK_DAYS (newest wins a tie), or null. Same rule as the
 * migration's backfill.
 */
export async function pickBestRecentSession(storeId, nowMs = Date.now()) {
  const since = new Date(nowMs - TEMPLATE_LOOKBACK_DAYS * 24 * 3_600_000).toISOString();
  const { data: sessions, error } = await supabaseAdmin
    .from('flash_sales')
    .select('id, flash_sale_id, start_time, status')
    .eq('store_id', storeId)
    .neq('status', SESSION_STATUS_DELETED)
    .gte('start_time', since)
    .order('start_time', { ascending: false })
    // ~7 sessions a day, and sessions are pruned 7 days after they end; 100
    // also keeps the .in() list below a sane URL length.
    .limit(100);
  if (error) throw new Error(`load recent sessions: ${error.message}`);

  const ids = (sessions ?? []).map((s) => s.id);
  if (ids.length === 0) return null;
  const { data: rows, error: itemsError } = await selectAllPaged(`flashTemplate.recent[${storeId}]`, (from, to) =>
    supabaseAdmin
      .from('flash_sale_items')
      .select('flash_sale_row_id, item_id, model_id, status, input_promotion_price')
      .in('flash_sale_row_id', ids)
      .range(from, to)
  );
  if (itemsError) throw new Error(`load recent session items: ${itemsError.message}`);
  const rowsBySession = new Map();
  for (const r of rows ?? []) {
    if (!rowsBySession.has(r.flash_sale_row_id)) rowsBySession.set(r.flash_sale_row_id, []);
    rowsBySession.get(r.flash_sale_row_id).push(r);
  }

  // sessions are newest-first and only a strictly larger count replaces the
  // pick, so the newest session wins a tie.
  let best = null;
  for (const s of sessions) {
    const count = templateItemCount(templateEntriesFromItems(rowsBySession.get(s.id)));
    if (count > 0 && (!best || count > best.count)) best = { session: s, count };
  }
  return best?.session ?? null;
}

/** The store's template row (with items) or null. Throws on a real error. */
export async function loadTemplate(storeId) {
  const { data, error } = await supabaseAdmin
    .from('flash_sale_renew_templates')
    .select('store_id, source_flash_sale_id, items, item_count, model_count, set_by, updated_at')
    .eq('store_id', storeId)
    .maybeSingle();
  if (error) {
    const err = new Error(`load template: ${error.message}`);
    err.code = error.code;
    throw err;
  }
  return data ?? null;
}
