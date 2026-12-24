import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { AlertTriangle, ChevronRight, Clock, Loader2, RefreshCw } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useTranslation } from '@/lib/i18n/I18nContext'
import { useDateTime } from '@/lib/i18n/datetime'
import { describeRequestError } from '@/lib/apiBase'
import { PLATFORM_DISPLAY, platformLabel } from '@/lib/orderDisplay'
import { URGENT_MS, pickExpiring } from '@/lib/expiringPromos'
import { postPromotions } from '@/pages/promotions/api'

// Dashboard "Ending soon" card: discounts, vouchers and Shopee deals that end
// within 3 days, per store, soonest first. Each row opens its Discounts or
// Vouchers page with that promotion highlighted.
//
// Kept off the dashboard's critical path: the list is read LIVE from three
// platforms (several seconds), so the card loads on its own after the page
// renders, shows the last result from localStorage at once, and only re-reads
// the platforms when that copy is older than CACHE_MS (or on Refresh). That
// keeps API use low — opening the dashboard ten times in a row costs one read.

const CACHE_KEY = 'msh.expiringPromos.v1'
const CACHE_MS = 15 * 60 * 1000
const MAX_ROWS = 8
const KNOWN_TYPES = new Set([
  'product_discount',
  'shop_voucher',
  'product_voucher',
  'flexi_combo',
  'tiktok_coupon',
  'tiktok_fixed_price',
  'tiktok_direct_discount',
  'tiktok_flashsale',
  'add_on_deal',
  'gift_with_min_spend',
  'bundle_deal',
])

function readCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    return parsed && Array.isArray(parsed.stores) ? parsed : null
  } catch {
    return null
  }
}

function writeCache(value) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(value))
  } catch {
    // Full or locked-down storage: the card still works, it just refetches.
  }
}

export default function ExpiringPromosCard({ storeId = 'all' }) {
  const navigate = useNavigate()
  const { t } = useTranslation()
  const { formatDateTime, formatDuration, formatTimeOfDay } = useDateTime()
  const [data, setData] = useState(() => readCache())
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const load = useCallback(
    async (isCancelled = () => false) => {
      setLoading(true)
      setError(null)
      try {
        const res = await postPromotions({ status: 'ongoing' })
        if (isCancelled()) return
        const next = { stores: res.stores ?? [], fetchedAt: res.fetchedAt ?? new Date().toISOString() }
        writeCache(next)
        setData(next)
        setNowMs(Date.now())
      } catch (err) {
        console.error('[dashboard] expiring promotions load failed', err)
        if (!isCancelled()) setError(describeRequestError(t, err, t('dashboard.expiring.loadError')))
      } finally {
        if (!isCancelled()) setLoading(false)
      }
    },
    [t]
  )

  useEffect(() => {
    const cached = readCache()
    const fresh = cached?.fetchedAt && Date.now() - new Date(cached.fetchedAt).getTime() < CACHE_MS
    if (fresh) return undefined
    let cancelled = false
    ;(async () => {
      await load(() => cancelled)
    })()
    return () => {
      cancelled = true
    }
  }, [load])

  // Countdowns stay honest between reads.
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 60_000)
    return () => clearInterval(id)
  }, [])

  const { items, failedStores } = useMemo(
    () => (data ? pickExpiring(data.stores, nowMs, { storeId }) : { items: [], failedStores: [] }),
    [data, nowMs, storeId]
  )
  const shown = items.slice(0, MAX_ROWS)
  const more = items.length - shown.length

  const open = (item) => {
    navigate(item.page, { state: { focusPromo: item.key } })
  }

  return (
    <section className="mt-5 px-4">
      <div className="mb-2.5 flex items-center justify-between">
        <h2 className="flex items-center gap-1.5 font-semibold text-[#1F2937]">
          {t('dashboard.expiring.title')}
          {items.length > 0 && (
            <span className="rounded-full bg-red-100 px-1.5 text-xs font-semibold text-red-700">{items.length}</span>
          )}
        </h2>
        <button
          type="button"
          onClick={() => load()}
          disabled={loading}
          className="flex items-center gap-1 text-xs font-medium text-[#2563EB] disabled:opacity-60"
          aria-label={t('dashboard.expiring.refresh')}
        >
          <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
          {data?.fetchedAt ? t('dashboard.expiring.checkedAt', { time: formatTimeOfDay(data.fetchedAt) }) : t('dashboard.expiring.refresh')}
        </button>
      </div>
      <div className="rounded-2xl border border-[#E8E6E1] bg-white shadow-card">
        {!data && loading ? (
          <div className="flex items-center justify-center gap-2 py-6 text-sm text-[#6B7280]">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t('dashboard.expiring.loading')}
          </div>
        ) : !data && error ? (
          <p className="px-3.5 py-4 text-sm text-red-700">{error}</p>
        ) : shown.length === 0 ? (
          <p className="px-3.5 py-5 text-center text-sm text-gray-500">{t('dashboard.expiring.empty')}</p>
        ) : (
          <ul>
            {shown.map((item, i) => {
              const left = item.endMs - nowMs
              const urgent = left <= URGENT_MS
              const display = PLATFORM_DISPLAY[platformLabel(item.platform)]
              const type = t(
                `promotions.types.${KNOWN_TYPES.has(item.promo.typeLabel) ? item.promo.typeLabel : 'other'}`
              )
              return (
                <li key={item.key} className={cn(i < shown.length - 1 && 'border-b border-[#E8E6E1]')}>
                  <button
                    type="button"
                    onClick={() => open(item)}
                    className="flex w-full items-center gap-3 px-3.5 py-3 text-left active:bg-gray-50"
                  >
                    <span
                      className={cn(
                        'flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-bold text-white',
                        display?.badgeClass ?? 'bg-gray-400'
                      )}
                    >
                      {display?.letter ?? '?'}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-[#1F2937]">{item.promo.name}</span>
                      <span className="mt-0.5 block truncate text-xs text-[#6B7280]">
                        {item.shopName} · {type}
                        {item.promo.code ? ` · ${item.promo.code}` : ''}
                      </span>
                    </span>
                    <span className="flex shrink-0 flex-col items-end">
                      <span
                        className={cn(
                          'flex items-center gap-1 text-xs font-semibold tabular-nums',
                          urgent ? 'text-red-600' : 'text-amber-700'
                        )}
                      >
                        <Clock className="h-3 w-3" />
                        {formatDuration(left)}
                      </span>
                      <span className="mt-0.5 text-[11px] tabular-nums text-[#9CA3AF]">
                        {formatDateTime(item.promo.end)}
                      </span>
                    </span>
                    <ChevronRight className="h-4 w-4 shrink-0 text-[#2563EB]" />
                  </button>
                </li>
              )
            })}
          </ul>
        )}
        {more > 0 && (
          <button
            type="button"
            onClick={() => navigate('/discounts')}
            className="w-full border-t border-[#E8E6E1] py-2.5 text-center text-xs font-medium text-[#2563EB]"
          >
            {t('dashboard.expiring.more', { count: more })}
          </button>
        )}
        {(failedStores.length > 0 || (data && error)) && (
          <p className="flex items-start gap-1.5 border-t border-[#E8E6E1] px-3.5 py-2 text-[11px] text-amber-700">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
            {data && error ? error : t('dashboard.expiring.couldNotCheck', { stores: failedStores.join(', ') })}
          </p>
        )}
      </div>
      <p className="mt-1 px-1 text-[11px] text-gray-500">{t('dashboard.expiring.basis')}</p>
    </section>
  )
}
