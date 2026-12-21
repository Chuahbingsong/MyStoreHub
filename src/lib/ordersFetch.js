// Faster Orders loading.
//
// The Orders page used to download EVERY order row (plus items) one 1000-row
// page at a time, on every open, after every pack and on the 60s auto-sync.
// That grows with the shop's history and is what made the page slow.
//
// Orders are now split at a cutoff on order_created_at:
//   recent  — the last RECENT_DAYS days. Where nearly every order that can
//             still change lives (to ship, shipping, cancel requests). Fetched
//             on every load and refetch.
//   history — everything older. Fetched in parallel pages, then kept in a
//             module cache and only re-read every HISTORY_REFRESH_MS, or when
//             the account or the set of hidden stores changes.
//
// While the cache is warm, both halves use the SAME cutoff, so every order is
// in exactly one half: nothing is counted twice and nothing falls in a gap.
//
// No '@/' imports: this file is unit-tested with plain `node --test`.

export const RECENT_DAYS = 30
export const HISTORY_REFRESH_MS = 10 * 60 * 1000
export const PAGE_SIZE = 1000
// Two at a time: four heavy pages at once slowed the database enough that
// pages hit Supabase's 8s statement timeout (seen live on 21 Dec).
export const PARALLEL_PAGES = 2

let historyCache = null

export function clearOrdersHistoryCache() {
  historyCache = null
}

// Test hook only.
export function _getHistoryCache() {
  return historyCache
}

function historyKey(userId, hiddenIds) {
  return `${userId ?? ''}|${[...(hiddenIds ?? [])].sort().join(',')}`
}

/**
 * Pages a query in parallel. buildPage(from, to) must return a FRESH
 * PostgREST builder (with a deterministic order) each call. `count` is the
 * expected row total; if the last page comes back full (rows were added after
 * counting) paging carries on one page at a time until a short page.
 */
export async function fetchPagesParallel(buildPage, count, { maxRows, pageSize = PAGE_SIZE, parallel = PARALLEL_PAGES } = {}) {
  const limit = Math.max(0, maxRows ?? Infinity)
  const wanted = Math.min(Math.max(count ?? 0, 0), limit)
  const pageCount = Math.max(1, Math.ceil(wanted / pageSize))
  const pages = []

  for (let start = 0; start < pageCount; start += parallel) {
    const batch = []
    for (let p = start; p < Math.min(pageCount, start + parallel); p++) {
      batch.push(buildPage(p * pageSize, p * pageSize + pageSize - 1))
    }
    const results = await Promise.all(batch)
    for (let i = 0; i < results.length; i++) {
      let res = results[i]
      // One retry, on its own, for a page that failed (usually a timeout
      // while the database was busy).
      if (res.error) {
        const from = (start + i) * pageSize
        res = await buildPage(from, from + pageSize - 1)
      }
      if (res.error) return { data: null, error: res.error, truncated: false }
      pages.push(res.data ?? [])
    }
  }

  let from = pageCount * pageSize
  let last = pages[pages.length - 1] ?? []
  while (last.length === pageSize && from < limit) {
    const res = await buildPage(from, from + pageSize - 1)
    if (res.error) return { data: null, error: res.error, truncated: false }
    last = res.data ?? []
    pages.push(last)
    from += pageSize
  }

  const seen = new Set()
  const rows = []
  for (const page of pages) {
    for (const row of page) {
      const key = row.id ?? row
      if (seen.has(key)) continue
      seen.add(key)
      rows.push(row)
    }
  }

  const truncated = rows.length >= limit && last.length === pageSize
  return { data: rows.slice(0, limit), error: null, truncated }
}

/**
 * Fetches the order rows for the Orders page.
 *
 *   ctx.recentQuery(cutoffIso)          -> builder for recent rows (>= cutoff)
 *   ctx.historyCountQuery(cutoffIso)    -> head/count builder for older rows
 *   ctx.historyQuery(cutoffIso)         -> builder for older rows (< cutoff or null)
 *   ctx.selectAllPaged(label, build, o) -> the existing sequential pager
 *   ctx.userId, ctx.hiddenIds           -> cache key
 *   ctx.maxRows                         -> overall ceiling
 *   ctx.onRecent(rows)                  -> called with the recent rows before
 *                                          history is fetched (cold cache only)
 *   ctx.now                             -> Date.now() override for tests
 *
 * Returns { rows, error, truncated }. rows are newest first.
 */
export async function fetchOrderRows(ctx) {
  const now = ctx.now ?? Date.now()
  const key = historyKey(ctx.userId, ctx.hiddenIds)
  const maxRows = ctx.maxRows ?? 20_000
  const warm =
    historyCache &&
    historyCache.key === key &&
    now - historyCache.fetchedAt < HISTORY_REFRESH_MS

  const cutoff = warm ? historyCache.cutoff : new Date(now - RECENT_DAYS * 86_400_000).toISOString()

  const recentRes = await ctx.selectAllPaged(
    'orders.recent',
    (from, to) => ctx.recentQuery(cutoff).range(from, to),
    { maxRows }
  )
  if (recentRes.error) return { rows: [], error: recentRes.error, truncated: false }
  const recent = recentRes.data ?? []

  if (warm) {
    return {
      rows: recent.concat(historyCache.rows),
      error: null,
      truncated: recentRes.truncated === true || historyCache.truncated,
    }
  }

  if (ctx.onRecent) ctx.onRecent(recent)

  const room = Math.max(0, maxRows - recent.length)
  if (recentRes.truncated || room === 0) {
    return { rows: recent, error: null, truncated: true }
  }

  const countRes = await ctx.historyCountQuery(cutoff)
  if (countRes.error) return { rows: recent, error: countRes.error, truncated: false }

  const historyRes = await fetchPagesParallel(
    (from, to) => ctx.historyQuery(cutoff).range(from, to),
    countRes.count ?? 0,
    { maxRows: room }
  )
  if (historyRes.error) return { rows: recent, error: historyRes.error, truncated: false }

  historyCache = {
    key,
    cutoff,
    fetchedAt: now,
    rows: historyRes.data,
    truncated: historyRes.truncated,
  }

  return {
    rows: recent.concat(historyRes.data),
    error: null,
    truncated: historyRes.truncated,
  }
}
