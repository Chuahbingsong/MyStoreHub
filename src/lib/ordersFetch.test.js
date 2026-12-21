import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  fetchOrderRows,
  fetchPagesParallel,
  clearOrdersHistoryCache,
  _getHistoryCache,
  HISTORY_REFRESH_MS,
} from './ordersFetch.js'

// A fake order table: rows newest first, split at a cutoff like the real queries.
function makeTable(rows) {
  const calls = { recent: 0, history: 0, count: 0 }
  const recentOf = (cutoff) => rows.filter((r) => r.at && r.at >= cutoff)
  const olderOf = (cutoff) => rows.filter((r) => !r.at || r.at < cutoff)
  const builder = (list, kind) => ({
    range(from, to) {
      calls[kind]++
      return Promise.resolve({ data: list.slice(from, to + 1), error: null })
    },
  })
  return {
    calls,
    rows,
    ctx: (extra = {}) => ({
      userId: 'u1',
      hiddenIds: [],
      maxRows: 20_000,
      selectAllPaged: async (_label, build, { maxRows }) => {
        const all = []
        for (let from = 0; from < maxRows; from += 1000) {
          const { data } = await build(from, from + 999)
          all.push(...data)
          if (data.length < 1000) return { data: all, error: null, truncated: false }
        }
        return { data: all, error: null, truncated: true }
      },
      recentQuery: (cutoff) => builder(recentOf(cutoff), 'recent'),
      historyCountQuery: (cutoff) => {
        calls.count++
        return Promise.resolve({ count: olderOf(cutoff).length, error: null })
      },
      historyQuery: (cutoff) => builder(olderOf(cutoff), 'history'),
      ...extra,
    }),
  }
}

const NOW = Date.parse('2026-12-18T00:00:00Z')
const day = (n) => new Date(NOW - n * 86_400_000).toISOString()

function rowsSpanning(count) {
  // one row per hour going back, plus one undated row
  const rows = []
  for (let i = 0; i < count; i++) rows.push({ id: `o${i}`, at: new Date(NOW - i * 3_600_000).toISOString() })
  rows.push({ id: 'undated', at: null })
  return rows
}

beforeEach(() => clearOrdersHistoryCache())

test('cold load returns every row once, recent first, and shows recent early', async () => {
  const table = makeTable(rowsSpanning(2500)) // ~104 days
  let early = null
  const res = await fetchOrderRows(table.ctx({ now: NOW, onRecent: (r) => (early = r) }))
  assert.equal(res.error, null)
  assert.equal(res.rows.length, 2501)
  assert.equal(new Set(res.rows.map((r) => r.id)).size, 2501)
  assert.ok(early.length > 0 && early.length < 2501)
  assert.ok(early.every((r) => r.at >= day(30)))
  assert.ok(res.rows.some((r) => r.id === 'undated'))
})

test('warm refetch reads only recent rows and keeps the same total', async () => {
  const table = makeTable(rowsSpanning(2500))
  await fetchOrderRows(table.ctx({ now: NOW }))
  const historyCalls = table.calls.history
  let early = null
  const res = await fetchOrderRows(table.ctx({ now: NOW + 60_000, onRecent: (r) => (early = r) }))
  assert.equal(table.calls.history, historyCalls)
  assert.equal(early, null)
  assert.equal(res.rows.length, 2501)
})

test('history is re-read after the refresh window', async () => {
  const table = makeTable(rowsSpanning(1500))
  await fetchOrderRows(table.ctx({ now: NOW }))
  const before = table.calls.count
  await fetchOrderRows(table.ctx({ now: NOW + HISTORY_REFRESH_MS + 1 }))
  assert.equal(table.calls.count, before + 1)
})

test('a different account or hidden-store set does not reuse the cache', async () => {
  const table = makeTable(rowsSpanning(1500))
  await fetchOrderRows(table.ctx({ now: NOW }))
  const before = table.calls.count
  await fetchOrderRows(table.ctx({ now: NOW, hiddenIds: ['s1'] }))
  await fetchOrderRows(table.ctx({ now: NOW, userId: 'u2' }))
  assert.equal(table.calls.count, before + 2)
})

test('a failed history read is not cached', async () => {
  const table = makeTable(rowsSpanning(1500))
  const res = await fetchOrderRows(
    table.ctx({
      now: NOW,
      historyQuery: () => ({ range: () => Promise.resolve({ data: null, error: new Error('boom') }) }),
    })
  )
  assert.ok(res.error)
  assert.equal(_getHistoryCache(), null)
})

test('parallel pager keeps going when rows were added after counting', async () => {
  const list = Array.from({ length: 2300 }, (_, i) => ({ id: i }))
  const res = await fetchPagesParallel(
    (from, to) => Promise.resolve({ data: list.slice(from, to + 1), error: null }),
    1000,
    { maxRows: 20_000 }
  )
  assert.equal(res.data.length, 2300)
  assert.equal(res.truncated, false)
})

test('parallel pager reports truncation at the ceiling', async () => {
  const list = Array.from({ length: 3000 }, (_, i) => ({ id: i }))
  const res = await fetchPagesParallel(
    (from, to) => Promise.resolve({ data: list.slice(from, to + 1), error: null }),
    3000,
    { maxRows: 2000 }
  )
  assert.equal(res.data.length, 2000)
  assert.equal(res.truncated, true)
})

test('parallel pager retries a failed page once', async () => {
  const list = Array.from({ length: 2500 }, (_, i) => ({ id: i }))
  let failed = false
  const res = await fetchPagesParallel(
    (from, to) => {
      if (from === 1000 && !failed) {
        failed = true
        return Promise.resolve({ data: null, error: new Error('timeout') })
      }
      return Promise.resolve({ data: list.slice(from, to + 1), error: null })
    },
    2500,
    { maxRows: 20_000 }
  )
  assert.equal(res.error, null)
  assert.equal(res.data.length, 2500)
})
