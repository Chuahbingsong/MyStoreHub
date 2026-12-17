// Decides which stores need a boost run right now, from data we already keep
// in Supabase (no Shopee calls). Used by the fast "boost only" mode of
// api/cron/sync-all.js (?mode=boost), which a short-interval cron hits so a
// slot that ends between two full syncs is refilled within a minute or two
// instead of sitting idle until the next 10-minute sync.
//
// Shopee won't re-boost an item before its cool-down ends, so the gap can't be
// closed by boosting early; it's closed by checking often and calling Shopee
// only when a slot is actually free.

export const BOOST_MAX_SLOTS = 5;

// One boost attempt per store per this window, whoever made it (this fast
// mode or the full sync). Keeps a store whose boosts Shopee keeps refusing
// from being retried every minute.
export const BOOST_RETRY_MS = 5 * 60 * 1000;

/**
 * @param {object} args
 * @param {Array<{id: string}>} args.stores            auto-boost-enabled stores
 * @param {Array<{store_id, product_id, reboostable_at, externally_controlled}>} args.slots
 *        boost_slots snapshot rows
 * @param {Array<{store_id, product_id}>} args.rotation boost_rotation rows
 * @param {Array<{store_id, synced_at}>} args.recentAttempts
 *        auto_boost sync_logs rows from the last BOOST_RETRY_MS
 * @param {number} args.now  ms epoch
 * @returns {string[]} ids of stores that have a free slot and a rotation
 *          product to put in it, and no attempt in the retry window
 */
export function pickDueStores({ stores, slots, rotation, recentAttempts, now, retryMs = BOOST_RETRY_MS }) {
  const recent = new Set(
    (recentAttempts ?? [])
      .filter((a) => a.synced_at && now - new Date(a.synced_at).getTime() < retryMs)
      .map((a) => a.store_id)
  );

  const due = [];
  for (const store of stores ?? []) {
    if (recent.has(store.id)) continue;

    const active = (slots ?? []).filter(
      (s) => s.store_id === store.id && s.reboostable_at && new Date(s.reboostable_at).getTime() > now
    );
    // Another booster holds a slot: autoBoostStore would skip anyway.
    if (active.some((s) => s.externally_controlled)) continue;
    if (active.length >= BOOST_MAX_SLOTS) continue;

    const activeProducts = new Set(active.map((s) => s.product_id).filter(Boolean));
    const hasCandidate = (rotation ?? []).some(
      (r) => r.store_id === store.id && r.product_id && !activeProducts.has(r.product_id)
    );
    if (hasCandidate) due.push(store.id);
  }
  return due;
}
