// Dashboard "Ending soon" card — picks the running discounts, vouchers and
// Shopee add-on / bundle deals whose end time falls inside the window, from
// the same live list the Discounts and Vouchers pages read
// (POST /api/tiktok?action=promotions, status 'ongoing').
//
// Pure so it can be tested without React; see expiringPromos.test.js.

export const EXPIRING_WINDOW_MS = 3 * 24 * 60 * 60 * 1000 // 3 days
export const URGENT_MS = 24 * 60 * 60 * 1000 // under a day reads red

const LISTS = ['discounts', 'addons', 'bundles', 'vouchers']

/**
 * @param stores  `stores` from the promotions response
 * @param nowMs   current time
 * @param opts.storeId  dashboard store filter ('all' or a store id)
 * @returns { items, failedStores } — items sorted soonest end first
 */
export function pickExpiring(stores, nowMs, { storeId = 'all', windowMs = EXPIRING_WINDOW_MS } = {}) {
  const items = []
  const failedStores = []
  for (const store of stores ?? []) {
    if (storeId !== 'all' && store.storeId !== storeId) continue
    if (store.skipped) continue
    if (store.errors?.store) {
      failedStores.push(store.shopName)
      continue
    }
    for (const list of LISTS) {
      for (const promo of store[list] ?? []) {
        if (promo.status !== 'ongoing' || !promo.end) continue
        const endMs = new Date(promo.end).getTime()
        if (!Number.isFinite(endMs)) continue
        const left = endMs - nowMs
        if (left <= 0 || left > windowMs) continue
        items.push({
          key: `${store.storeId}:${promo.kind}-${promo.id}`,
          storeId: store.storeId,
          shopName: store.shopName,
          platform: store.platform,
          promo,
          endMs,
          // Vouchers live on the Vouchers page; discounts, Flexi Combo,
          // TikTok promotions and Shopee deals on the Discounts page.
          page: promo.kind === 'voucher' ? '/vouchers' : '/discounts',
        })
      }
    }
    // A failed list (e.g. vouchers only) still counts as "couldn't check".
    const listErrors = LISTS.filter((l) => store.errors?.[l])
    if (listErrors.length > 0) failedStores.push(store.shopName)
  }
  items.sort((a, b) => a.endMs - b.endMs)
  return { items, failedStores: [...new Set(failedStores)] }
}
