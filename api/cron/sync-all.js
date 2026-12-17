import { supabaseAdmin } from '../_lib/supabaseAdmin.js';
import { syncStoreOrders, syncStoreProducts, logSyncStart, logSyncComplete } from '../_lib/shopeeSync.js';
import { autoPackStore } from '../_lib/autoPack.js';
import { autoBoostStore } from '../_lib/autoBoost.js';
import { pickDueStores, BOOST_RETRY_MS } from '../_lib/boostDue.js';
import { syncStoreFlashSales } from '../_lib/flashSaleSync.js';
import { autoRenewStore } from '../_lib/flashAutoRenew.js';
import { notifyStore } from '../_lib/pushNotify.js';
import { getValidTikTokToken } from '../_lib/tiktok.js';
import { syncTikTokShopOrders, getTikTokStoresToSync } from '../_lib/tiktokSync.js';
import { getValidLazadaToken } from '../_lib/lazada.js';
import { syncLazadaShopOrders, getLazadaStoresToSync } from '../_lib/lazadaSync.js';
import { withCors } from '../_lib/cors.js';

// Offset between Lazada shops' sync starts — see syncLazadaOrderStage.
const LAZADA_SHOP_STAGGER_MS = 1200;

// Cap the runtime. Vercel Hobby allows up to 60s.
export const config = { maxDuration: 60 };

// Every store is synced CONCURRENTLY (Promise.allSettled below), each with
// its own deadline — not one deadline shared across a sequential loop. That
// used to mean 4 stores sharing a single 45-55s budget could hard-timeout
// mid-loop and leave later stores silently unsynced. Running them in
// parallel means wall-clock time for N stores is bounded by the SLOWEST
// single store, not the sum of all of them, so this budget only needs to
// cover one store's worth of work (with margin for the final response).
const TIME_BUDGET_MS = 50_000;

// Deliberately narrow: only the last few days, and few enough orders per
// store that even a slow store can't eat the whole budget. This cron's job
// is to keep recent orders fresh, not to backfill history — the foreground
// sync (api/shopee/sync.js) covers the wider window.
const ORDER_SYNC_DAYS = 3;
const MAX_ORDERS_PER_STORE = 50;

// Auto-pack needs real round-trip time before it's worth starting at all —
// acquiring the lock, querying candidates, and shipping even one order are
// all network calls. autoPackStore's own per-order deadline check only
// writes a sync_logs row once it has actually started an order, so with
// less than this left, a store could be silently skipped every tick with no
// trace anywhere. This guard is what leaves that trace instead.
const AUTO_PACK_MIN_TIME_MS = 5_000;

function isAuthorized(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return { ok: false, misconfigured: true };
  }

  const authHeader = req.headers.authorization;
  const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const querySecret = req.query?.secret;

  const provided = bearer || querySecret;
  return { ok: provided === secret, misconfigured: false };
}

export default withCors(handler);

async function handler(req, res) {
  const auth = isAuthorized(req);

  if (auth.misconfigured) {
    console.error('[cron/sync-all] CRON_SECRET is not configured');
    return res.status(500).json({ success: false, error: 'CRON_SECRET not configured' });
  }

  if (!auth.ok) {
    console.warn('[cron/sync-all] unauthorized cron request');
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }

  // Fast boost-only mode (?mode=boost), meant for a short-interval cron.
  // Calls Shopee only for stores whose boost slot has ended, so a slot that
  // ends between two full syncs is refilled within a minute or two.
  if (req.query?.mode === 'boost') {
    return boostOnly(res);
  }

  const startedAt = Date.now();

  // TikTok Shop token refresh: proactively keep every connected shop's access
  // token fresh (getValidTikTokToken refreshes it when within 24h of expiry)
  // so it doesn't go stale purely for lack of user-triggered activity. This
  // runs before — and independently of — the Shopee sync below, since a
  // future TikTok data sync step would need this to have already happened.
  const preSyncErrors = [];
  const { data: tiktokShops, error: tiktokShopsError } = await supabaseAdmin
    .from('tiktok_shops')
    .select('shop_id');

  if (tiktokShopsError) {
    console.error('[cron/sync-all] failed to load tiktok_shops', tiktokShopsError);
    preSyncErrors.push({ storeId: null, type: 'tiktok_token_refresh', error: tiktokShopsError.message });
  } else if (tiktokShops && tiktokShops.length > 0) {
    console.log('[cron/sync-all] checking token freshness for', tiktokShops.length, 'TikTok shop(s)');
    const tiktokResults = await Promise.allSettled(
      tiktokShops.map((shop) => getValidTikTokToken(shop.shop_id))
    );
    tiktokResults.forEach((outcome, i) => {
      if (outcome.status === 'rejected') {
        console.error('[cron/sync-all] tiktok token refresh failed for shop', tiktokShops[i].shop_id, outcome.reason);
        preSyncErrors.push({
          storeId: tiktokShops[i].shop_id,
          type: 'tiktok_token_refresh',
          error: String(outcome.reason?.message ?? outcome.reason),
        });
      }
    });
  }

  // Lazada token refresh: proactively keep every connected shop's access
  // token fresh (getValidLazadaToken refreshes it when within 24h of expiry)
  // the same way the TikTok block above does. Runs before the deadline below
  // is computed, for the same reason: a slow refresh here narrows what's left
  // for the Shopee loop that follows.
  // Shops already marked dead (refresh_token_dead_at) are left out: Lazada
  // will only reject that token again, and the reconnect banner in the UI is
  // what tells the seller. refreshLazadaToken sets the marker the first time.
  const { data: lazadaShopRows, error: lazadaShopsError } = await supabaseAdmin
    .from('lazada_shops')
    .select('seller_id, refresh_token_dead_at');
  const lazadaShops = (lazadaShopRows ?? []).filter((shop) => !shop.refresh_token_dead_at);
  const deadLazadaCount = (lazadaShopRows ?? []).length - lazadaShops.length;
  if (deadLazadaCount > 0) {
    console.log('[cron/sync-all] skipping token refresh for', deadLazadaCount, 'Lazada shop(s) awaiting reconnect');
  }

  if (lazadaShopsError) {
    console.error('[cron/sync-all] failed to load lazada_shops', lazadaShopsError);
    preSyncErrors.push({ storeId: null, type: 'lazada_token_refresh', error: lazadaShopsError.message });
  } else if (lazadaShops && lazadaShops.length > 0) {
    console.log('[cron/sync-all] checking token freshness for', lazadaShops.length, 'Lazada shop(s)');
    const lazadaResults = await Promise.allSettled(
      lazadaShops.map((shop) => getValidLazadaToken(shop.seller_id))
    );
    lazadaResults.forEach((outcome, i) => {
      if (outcome.status === 'rejected') {
        console.error('[cron/sync-all] lazada token refresh failed for seller', lazadaShops[i].seller_id, outcome.reason);
        preSyncErrors.push({
          storeId: lazadaShops[i].seller_id,
          type: 'lazada_token_refresh',
          error: String(outcome.reason?.message ?? outcome.reason),
        });
      }
    });
  }

  // Every store gets its OWN orders+products deadline computed from this
  // run's start, not a budget shared across a sequential loop — see the note
  // further down where this is used for the Shopee stores. Hoisted up here so
  // the TikTok and Lazada order syncs below (which run BEFORE the Shopee loop,
  // but share the same 60s wall) are bounded by the same anchor: a slow
  // marketplace sync here naturally leaves less time for Shopee below, exactly
  // like a slow token refresh above already narrows what's left for all three.
  const deadline = startedAt + TIME_BUDGET_MS;

  // TikTok Shop and Lazada order sync. Both are fully separate from the Shopee
  // pipeline below — their own store queries (platform = 'tiktok' / 'lazada'),
  // their own sync functions. Deliberately NOT run through syncOneStore:
  // autoPack/autoBoost and syncStoreOrders' tracking-number
  // backfill are all written against Shopee's literal order_status strings
  // (READY_TO_SHIP, IN_CANCEL, etc.), so they must never see a TikTok or Lazada
  // store. (notifyStore is the exception: it is platform-aware and is called
  // per store by the two stages below.) The `stores` query below is already filtered to platform = 'shopee',
  // which is what keeps them out — neither block adds to that array.
  //
  // The two stages run CONCURRENTLY with each other. They hit different APIs
  // and share no rate limit, so the marginal wall-clock cost of having both is
  // max(tiktok, lazada) rather than tiktok + lazada — which is what keeps the
  // Shopee loop that follows inside the same 60s tick. They share the one
  // `deadline` computed above, so neither can push past the budget.
  let totalTikTokOrders = 0;
  let totalLazadaOrders = 0;

  // New-order push for a TikTok/Lazada store, right after its orders landed.
  // Same shared notifier the Shopee loop uses (once-per-order, 30-min window,
  // hidden stores skipped). Never throws: a push failure must not fail the sync.
  async function pushNewOrders(store) {
    if (Date.now() >= deadline) return;
    try {
      await notifyStore(store, { deadline });
    } catch (err) {
      console.error('[cron/sync-all] push notify failed for store', store.id, err);
      preSyncErrors.push({ storeId: store.id, type: 'push', error: String(err?.message ?? err) });
    }
  }

  // Each stage swallows its own failures into preSyncErrors and never rejects,
  // so the Promise.all below can't lose one platform's work to the other's
  // failure. (Array.prototype.push from two concurrent async stages is safe —
  // JS runs them on one thread.)
  async function syncTikTokOrderStage() {
    try {
      const { data: storesToSync, error: storesQueryError } = await getTikTokStoresToSync();

      if (storesQueryError) {
        console.error('[cron/sync-all] failed to load TikTok stores for order sync', storesQueryError);
        preSyncErrors.push({ storeId: null, type: 'tiktok_orders', error: storesQueryError.message });
        return;
      }
      if (!storesToSync || storesToSync.length === 0) return;

      console.log('[cron/sync-all] syncing orders for', storesToSync.length, 'TikTok store(s)');
      const outcomes = await Promise.allSettled(
        storesToSync.map(async (store) => {
          const result = await syncTikTokShopOrders(store, { deadline });
          await pushNewOrders(store);
          return result;
        })
      );
      outcomes.forEach((outcome, i) => {
        if (outcome.status === 'rejected') {
          console.error('[cron/sync-all] tiktok order sync failed for store', storesToSync[i].id, outcome.reason);
          preSyncErrors.push({
            storeId: storesToSync[i].id,
            type: 'tiktok_orders',
            error: String(outcome.reason?.message ?? outcome.reason),
          });
        } else {
          totalTikTokOrders += outcome.value.orders.length;
        }
      });
    } catch (err) {
      console.error('[cron/sync-all] tiktok order stage threw', err);
      preSyncErrors.push({ storeId: null, type: 'tiktok_orders', error: String(err?.message ?? err) });
    }
  }

  async function syncLazadaOrderStage() {
    try {
      const { data: storesToSync, error: storesQueryError } = await getLazadaStoresToSync();

      if (storesQueryError) {
        console.error('[cron/sync-all] failed to load Lazada stores for order sync', storesQueryError);
        preSyncErrors.push({ storeId: null, type: 'lazada_orders', error: storesQueryError.message });
        return;
      }
      if (!storesToSync || storesToSync.length === 0) return;

      console.log('[cron/sync-all] syncing orders for', storesToSync.length, 'Lazada store(s)');
      // Staggered, not simultaneous: every shop shares one Lazada app key and
      // its call-frequency limit, and starting them in the same instant is
      // what tripped ApiCallLimit on both shops' first orders/get. Still
      // concurrent after the offset, so the cron's time budget barely moves;
      // lazadaRateLimit.js retries whatever collisions remain.
      const outcomes = await Promise.allSettled(
        storesToSync.map((store, i) =>
          new Promise((resolve) => setTimeout(resolve, i * LAZADA_SHOP_STAGGER_MS)).then(() =>
            syncLazadaShopOrders(store, { deadline }).then(async (result) => {
              await pushNewOrders(store);
              return result;
            })
          )
        )
      );
      outcomes.forEach((outcome, i) => {
        if (outcome.status === 'rejected') {
          console.error('[cron/sync-all] lazada order sync failed for store', storesToSync[i].id, outcome.reason);
          preSyncErrors.push({
            storeId: storesToSync[i].id,
            type: 'lazada_orders',
            error: String(outcome.reason?.message ?? outcome.reason),
          });
        } else {
          totalLazadaOrders += outcome.value.orders.length;
        }
      });
    } catch (err) {
      console.error('[cron/sync-all] lazada order stage threw', err);
      preSyncErrors.push({ storeId: null, type: 'lazada_orders', error: String(err?.message ?? err) });
    }
  }

  await Promise.all([syncTikTokOrderStage(), syncLazadaOrderStage()]);

  // Service-role client: fetch every active Shopee store across ALL users.
  const { data: stores, error: storesError } = await supabaseAdmin
    .from('stores')
    .select('*')
    .eq('platform', 'shopee')
    .eq('is_active', true);

  if (storesError) {
    console.error('[cron/sync-all] failed to load stores', storesError);
    return res.status(500).json({ success: false, error: 'Failed to load stores from Supabase' });
  }

  if (!stores || stores.length === 0) {
    console.log('[cron/sync-all] no active Shopee stores to sync');
    return res.status(200).json({
      success: true,
      stores_synced: 0,
      total_orders: 0,
      total_products: 0,
      total_tiktok_orders: totalTikTokOrders,
      total_lazada_orders: totalLazadaOrders,
      errors: preSyncErrors,
    });
  }

  console.log('[cron/sync-all] syncing', stores.length, 'active Shopee store(s) in parallel');

  // Because the stores below run concurrently (Promise.allSettled), the
  // wall-clock time for this whole invocation is bounded by the slowest
  // single store, not by N * per-store time — that's what keeps 4 stores
  // inside one 60s cron tick. allSettled (not all) so one store's rejection
  // can't cancel the others' in-flight work or their sync_logs bookkeeping.
  // (`deadline` itself is computed earlier, above the TikTok/Lazada order sync
  // stages, so all three share the same anchor.)

  async function syncOneStore(store) {
    console.log('[cron/sync-all] syncing store', store.id, store.shop_id);

    const errors = [];
    let orders = 0;
    let products = 0;
    let touched = false;

    // syncStoreOrders/syncStoreProducts each record their own start/complete
    // rows in sync_logs (including the 'started'-but-never-completed
    // signature of a hard timeout) and their own concurrency lock — no need
    // to duplicate that bookkeeping here.
    try {
      const orderResult = await syncStoreOrders(store, {
        deadline,
        days: ORDER_SYNC_DAYS,
        maxOrders: MAX_ORDERS_PER_STORE,
      });
      orders = orderResult.orders.length;
      if (!orderResult.locked) touched = true;
    } catch (err) {
      console.error('[cron/sync-all] order sync failed for store', store.id, err);
      errors.push({ storeId: store.id, type: 'orders', error: err.message });
    }

    try {
      const productResult = await syncStoreProducts(store, { deadline });
      products = productResult.products.length;
      if (!productResult.locked) touched = true;
    } catch (err) {
      console.error('[cron/sync-all] product sync failed for store', store.id, err);
      errors.push({ storeId: store.id, type: 'products', error: err.message });
    }

    // Push notifications: runs after the orders sync above (so it reads the
    // freshly-upserted local order data, no extra Shopee calls) and BEFORE
    // auto-pack, so a brand-new READY_TO_SHIP order is notified while it's
    // still in a "new" status — auto-pack may flip it to PROCESSED this same
    // tick. Not opt-in per store: delivery is gated by whether the store's
    // owner has any push_subscriptions, and it's a cheap no-op when they don't.
    // Shares this store's deadline; never breaks the sync on failure.
    let notified = 0;
    if (Date.now() < deadline) {
      try {
        const notifyResult = await notifyStore(store, { deadline });
        notified = notifyResult.sent ?? 0;
      } catch (err) {
        console.error('[cron/sync-all] push notify failed for store', store.id, err);
        errors.push({ storeId: store.id, type: 'push', error: err.message });
      }
    }

    // Auto-pack, opt-in per store, runs last and shares this same deadline —
    // it never gets a fresh time window of its own. Orders sync above just
    // refreshed this store's local order_status, so auto-pack reads that
    // fresh data rather than calling Shopee's order list again.
    //
    // Gated on a minimum reserve (AUTO_PACK_MIN_TIME_MS), not just "any time
    // left": acquiring the lock, querying candidates, and shipping even one
    // order are all real round trips, so starting with only a sliver of the
    // budget left almost never packs anything anyway. When there isn't
    // enough left, this defers the whole store rather than starting work it
    // can't finish, and leaves its own sync_logs row — autoPackStore only
    // logs once it has actually attempted an order, so without this the
    // deferral would otherwise be invisible.
    //
    // Paused while the store's orders are hidden (stores.orders_hidden): the
    // operator can't see those orders, so nothing should ship them unseen.
    // auto_pack_enabled itself is left as set, so unhiding resumes auto-pack
    // with no second toggle. Sync above is NOT paused.
    let packed = 0;
    if (store.auto_pack_enabled && store.orders_hidden === true) {
      console.log(`[cron/sync-all] [${store.id}] auto-pack paused: store orders are hidden`);
    } else if (store.auto_pack_enabled) {
      const timeLeft = deadline - Date.now();
      if (timeLeft < AUTO_PACK_MIN_TIME_MS) {
        console.log(
          `[cron/sync-all] [${store.id}] auto-pack deferred, ${timeLeft}ms left (need ${AUTO_PACK_MIN_TIME_MS}ms)`,
        );
        const logId = await logSyncStart(store.id, 'auto_pack');
        await logSyncComplete(
          logId,
          'success',
          `Deferred: ${timeLeft}ms left in shared budget, need >=${AUTO_PACK_MIN_TIME_MS}ms`,
        );
      } else {
        try {
          const packResult = await autoPackStore(store, { deadline });
          packed = packResult.packed;
        } catch (err) {
          console.error('[cron/sync-all] auto-pack failed for store', store.id, err);
          errors.push({ storeId: store.id, type: 'auto_pack', error: err.message });
        }
      }
    }

    // Auto-boost, opt-in per store, runs last and shares this same deadline —
    // never a fresh window. Owns the store's 5 Shopee boost slots when enabled;
    // skips defensively if another booster is holding them (see autoBoostStore).
    let boosted = 0;
    if (store.auto_boost_enabled && Date.now() < deadline) {
      try {
        const boostResult = await autoBoostStore(store, { deadline });
        boosted = boostResult.boosted;
      } catch (err) {
        console.error('[cron/sync-all] auto-boost failed for store', store.id, err);
        errors.push({ storeId: store.id, type: 'auto_boost', error: err.message });
      }
    }

    // Flash Deals, READ-ONLY. Not opt-in per store — it only ever reads, so
    // there is nothing to collide with (BigSeller owns slot creation and keeps
    // it). Runs last and shares this same deadline, never a fresh window, so on
    // a tight tick it defers sessions rather than pushing the cron past 60s.
    let flashSessions = 0;
    let flashSynced = false;
    if (Date.now() < deadline) {
      try {
        const flashResult = await syncStoreFlashSales(store, { deadline });
        flashSessions = flashResult.sessions ?? 0;
        flashSynced = !flashResult.locked;
      } catch (err) {
        console.error('[cron/sync-all] flash sale sync failed for store', store.id, err);
        errors.push({ storeId: store.id, type: 'flash_sales', error: err.message });
      }
    }

    // Flash Deals AUTO-RENEW, opt-in per store (flash_sale_auto_renew). The
    // one Shopee WRITE in this cron. Only after a clean flash sync THIS run, so
    // its view of booked sessions includes anything created by hand since the
    // last tick. Books at most one slot per run; see api/_lib/flashAutoRenew.js.
    let flashRenewed = 0;
    if (flashSynced && Date.now() < deadline) {
      try {
        const renewResult = await autoRenewStore(store, { deadline });
        flashRenewed = renewResult.renewed ?? 0;
        if (renewResult.outcome && renewResult.outcome !== 'success') {
          errors.push({
            storeId: store.id,
            type: 'flash_auto_renew',
            error: `${renewResult.outcome}${renewResult.error ? `: ${renewResult.error}` : ''}`,
          });
        }
      } catch (err) {
        console.error('[cron/sync-all] flash auto-renew failed for store', store.id, err);
        errors.push({ storeId: store.id, type: 'flash_auto_renew', error: err.message });
      }
    }

    return {
      storeId: store.id,
      touched,
      orders,
      products,
      packed,
      boosted,
      notified,
      flashSessions,
      flashRenewed,
      errors,
    };
  }

  const settled = await Promise.allSettled(stores.map(syncOneStore));

  let storesSynced = 0;
  let totalOrders = 0;
  let totalProducts = 0;
  let totalPacked = 0;
  let totalBoosted = 0;
  let totalNotified = 0;
  let totalFlashSessions = 0;
  let totalFlashRenewed = 0;
  const errors = [...preSyncErrors];

  for (let i = 0; i < settled.length; i += 1) {
    const outcome = settled[i];

    if (outcome.status === 'rejected') {
      // syncOneStore itself doesn't throw (both syncs are already wrapped in
      // their own try/catch) — this only fires on a genuinely unexpected
      // failure, so still surface it instead of silently dropping the store.
      console.error('[cron/sync-all] unexpected failure for store', stores[i].id, outcome.reason);
      errors.push({ storeId: stores[i].id, type: 'unexpected', error: String(outcome.reason) });
      continue;
    }

    const { touched, orders, products, packed, boosted, notified, flashSessions, flashRenewed, errors: storeErrors } = outcome.value;
    totalOrders += orders;
    totalProducts += products;
    totalPacked += packed;
    totalBoosted += boosted;
    totalNotified += notified;
    totalFlashSessions += flashSessions;
    totalFlashRenewed += flashRenewed ?? 0;
    errors.push(...storeErrors);
    if (touched) storesSynced += 1;
  }

  // Store-level failures recorded in sync_logs but NOT thrown — e.g. a
  // flash-sale session whose item fetch failed, which syncStoreFlashSales
  // catches, logs as status 'error', and returns from normally. Without this
  // the summary could report errors: 0 while sync_logs held a failure, which is
  // the same class of blind spot as a 'started' row with no completion.
  //
  // Read from sync_logs rather than from return values so this covers EVERY
  // sync type uniformly — orders, products, auto-pack, auto-boost, flash sales,
  // and anything added later — with no per-feature wiring.
  try {
    // 5s of slack absorbs clock skew between this process and Postgres, so a
    // row written moments after startedAt can't fall outside the window.
    const since = new Date(startedAt - 5_000).toISOString();
    const { data: loggedErrors, error: logQueryError } = await supabaseAdmin
      .from('sync_logs')
      .select('store_id, sync_type, message')
      .eq('status', 'error')
      .gte('synced_at', since)
      .limit(200);

    if (logQueryError) {
      console.error('[cron/sync-all] failed to read sync_logs for error reconciliation', logQueryError);
    } else {
      // Don't double-report a failure that already threw and was collected above.
      const seen = new Set(errors.map((e) => `${e.storeId}:${e.type}`));
      for (const row of loggedErrors ?? []) {
        const key = `${row.store_id}:${row.sync_type}`;
        if (seen.has(key)) continue;
        seen.add(key);
        errors.push({
          storeId: row.store_id,
          type: row.sync_type,
          error: row.message ?? 'failed (no message recorded)',
          source: 'sync_logs',
        });
      }
    }
  } catch (err) {
    // Reconciliation is diagnostics — it must never turn a successful cron run
    // into a failed HTTP response.
    console.error('[cron/sync-all] error reconciliation threw', err);
  }

  const elapsedMs = Date.now() - startedAt;
  console.log(
    `[cron/sync-all] done in ${elapsedMs}ms — stores: ${storesSynced}/${stores.length}, orders: ${totalOrders}, products: ${totalProducts}, auto-packed: ${totalPacked}, auto-boosted: ${totalBoosted}, notified: ${totalNotified}, flash sessions: ${totalFlashSessions}, flash auto-renewed: ${totalFlashRenewed}, tiktok orders: ${totalTikTokOrders}, lazada orders: ${totalLazadaOrders}, errors: ${errors.length}`
  );

  return res.status(200).json({
    success: true,
    stores_synced: storesSynced,
    stores_total: stores.length,
    total_orders: totalOrders,
    total_products: totalProducts,
    total_packed: totalPacked,
    total_boosted: totalBoosted,
    total_notified: totalNotified,
    total_flash_sessions: totalFlashSessions,
    total_flash_renewed: totalFlashRenewed,
    total_tiktok_orders: totalTikTokOrders,
    total_lazada_orders: totalLazadaOrders,
    elapsed_ms: elapsedMs,
    errors,
  });
}

async function boostOnly(res) {
  const startedAt = Date.now();
  const now = startedAt;

  const { data: stores, error: storesError } = await supabaseAdmin
    .from('stores')
    .select('id')
    .eq('platform', 'shopee')
    .eq('is_active', true)
    .eq('auto_boost_enabled', true);
  if (storesError) {
    console.error('[cron/sync-all:boost] failed to load stores', storesError);
    return res.status(500).json({ success: false, error: 'Failed to load stores' });
  }
  if (!stores || stores.length === 0) {
    return res.status(200).json({ success: true, mode: 'boost', due: 0, boosted: 0 });
  }

  const storeIds = stores.map((s) => s.id);
  const [slotsRes, rotationRes, attemptsRes] = await Promise.all([
    supabaseAdmin
      .from('boost_slots')
      .select('store_id, product_id, reboostable_at, externally_controlled')
      .in('store_id', storeIds),
    supabaseAdmin.from('boost_rotation').select('store_id, product_id').in('store_id', storeIds),
    supabaseAdmin
      .from('sync_logs')
      .select('store_id, synced_at')
      .eq('sync_type', 'auto_boost')
      .in('store_id', storeIds)
      .gte('synced_at', new Date(now - BOOST_RETRY_MS).toISOString()),
  ]);
  const queryError = slotsRes.error || rotationRes.error || attemptsRes.error;
  if (queryError) {
    console.error('[cron/sync-all:boost] failed to load boost state', queryError);
    return res.status(500).json({ success: false, error: 'Failed to load boost state' });
  }

  const dueIds = pickDueStores({
    stores,
    slots: slotsRes.data,
    rotation: rotationRes.data,
    recentAttempts: attemptsRes.data,
    now,
  });
  if (dueIds.length === 0) {
    return res.status(200).json({ success: true, mode: 'boost', due: 0, boosted: 0 });
  }

  // Full rows (tokens etc.) only for the stores that need a boost.
  const { data: dueStores, error: dueError } = await supabaseAdmin
    .from('stores')
    .select('*')
    .in('id', dueIds);
  if (dueError) {
    console.error('[cron/sync-all:boost] failed to load due stores', dueError);
    return res.status(500).json({ success: false, error: 'Failed to load stores' });
  }

  const deadline = startedAt + TIME_BUDGET_MS;
  const outcomes = await Promise.allSettled(
    (dueStores ?? []).map((store) => autoBoostStore(store, { deadline }))
  );
  let boosted = 0;
  const errors = [];
  outcomes.forEach((o, i) => {
    if (o.status === 'fulfilled') boosted += o.value?.boosted ?? 0;
    else {
      console.error('[cron/sync-all:boost] auto-boost failed for store', dueStores[i].id, o.reason);
      errors.push({ storeId: dueStores[i].id, type: 'auto_boost', error: o.reason?.message ?? String(o.reason) });
    }
  });

  console.log(`[cron/sync-all:boost] due: ${dueIds.length}, boosted: ${boosted}, errors: ${errors.length}`);
  return res.status(200).json({ success: true, mode: 'boost', due: dueIds.length, boosted, errors });
}
