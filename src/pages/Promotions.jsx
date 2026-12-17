import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { AlertTriangle, ChevronDown, ChevronUp, Copy, Loader2, Package, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { supabase } from '@/lib/supabase'
import { cn } from '@/lib/utils'
import { useTranslation } from '@/lib/i18n/I18nContext'
import { useDateTime } from '@/lib/i18n/datetime'
import { apiUrl, describeRequestError } from '@/lib/apiBase'
import { PLATFORM_DISPLAY, platformLabel } from '@/lib/orderDisplay'

// Discounts & vouchers — every Shopee, Lazada and TikTok store's promotions in
// one place. Read LIVE from the platforms on load (nothing stored), and
// read-only: nothing on this page changes a promotion. See
// api/_lib/promotions.js for what each platform returns.

const STATUSES = ['ongoing', 'upcoming', 'expired']
const KINDS = ['all', 'discount', 'voucher']
// Type labels the dictionaries carry; anything else reads "Promotion".
const KNOWN_TYPES = new Set([
  'product_discount',
  'shop_voucher',
  'product_voucher',
  'flexi_combo',
  'tiktok_coupon',
  'tiktok_fixed_price',
  'tiktok_direct_discount',
  'tiktok_flashsale',
])
const KNOWN_DETAILS = new Set(['amountOff', 'percentOff', 'coinsBack', 'capped', 'minSpend'])

async function postPromotions(body) {
  const {
    data: { session },
  } = await supabase.auth.getSession()
  if (!session) {
    const err = new Error('login')
    err.loginRequired = true
    throw err
  }
  const res = await fetch(apiUrl('/api/tiktok?action=promotions'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.access_token}`,
    },
    body: JSON.stringify(body),
  })
  const data = await res.json()
  if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

function PlatformBadge({ platform }) {
  const label = platformLabel(platform)
  const display = PLATFORM_DISPLAY[label]
  return (
    <span
      className={cn(
        'inline-flex h-5 min-w-5 items-center justify-center rounded px-1 text-[10px] font-bold text-white',
        display?.badgeClass ?? 'bg-gray-400'
      )}
    >
      {display?.letter ?? '?'}
    </span>
  )
}

function DiscountProducts({ storeId, discountId }) {
  const { t } = useTranslation()
  const [state, setState] = useState({ loading: true, items: [], error: null })

  useEffect(() => {
    let cancelled = false
    postPromotions({ store_id: storeId, discount_id: discountId })
      .then((data) => !cancelled && setState({ loading: false, items: data.items ?? [], error: null }))
      .catch((err) => {
        console.error('[promotions] products load failed', err)
        if (!cancelled) setState({ loading: false, items: [], error: describeRequestError(t, err, t('promotions.productsError')) })
      })
    return () => {
      cancelled = true
    }
  }, [storeId, discountId, t])

  if (state.loading) {
    return (
      <div className="flex items-center gap-2 py-2 text-xs text-[#6B7280]">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        {t('promotions.loadingProducts')}
      </div>
    )
  }
  if (state.error) return <p className="py-2 text-xs text-red-600">{state.error}</p>
  if (state.items.length === 0) return <p className="py-2 text-xs text-[#6B7280]">{t('promotions.noProducts')}</p>

  return (
    <ul className="mt-2 space-y-2">
      {state.items.map((it) => (
        <li key={it.itemId} className="flex items-center gap-2">
          {it.imageUrl ? (
            <img src={it.imageUrl} alt="" className="h-9 w-9 shrink-0 rounded-md object-cover" />
          ) : (
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-[#F3F4F6]">
              <Package className="h-4 w-4 text-gray-400" />
            </span>
          )}
          <span className="min-w-0 flex-1">
            <span className="block truncate text-xs text-[#1F2937]">{it.name}</span>
            <span className="block text-[11px] text-[#6B7280]">
              {it.variants > 0 && t('promotions.variants', { count: it.variants })}
              {it.purchaseLimit ? ` · ${t('promotions.limit', { count: it.purchaseLimit })}` : ''}
            </span>
          </span>
          <span className="shrink-0 text-right tabular-nums">
            <span className="block text-xs font-semibold text-[#EE4D2D]">
              RM{it.promoPrice ?? '–'}
              {it.promoPriceMax && it.promoPriceMax !== it.promoPrice ? `–${it.promoPriceMax}` : ''}
            </span>
            {it.originalPrice && (
              <span className="block text-[11px] text-[#9CA3AF] line-through">RM{it.originalPrice}</span>
            )}
          </span>
        </li>
      ))}
    </ul>
  )
}

function PromoRow({ promo, storeId, platform, nowMs }) {
  const { t } = useTranslation()
  const { formatDateTime, formatDuration } = useDateTime()
  const [open, setOpen] = useState(false)

  const typeText = t(`promotions.types.${KNOWN_TYPES.has(promo.typeLabel) ? promo.typeLabel : 'other'}`)
  const details = (promo.detail ?? [])
    .filter((d) => KNOWN_DETAILS.has(d.key) && d.value != null)
    .map((d) => t(`promotions.detail.${d.key}`, { value: d.value }))

  let timing = null
  if (promo.status === 'ongoing' && promo.end) {
    timing = `${t('promotions.ends', { date: formatDateTime(promo.end) })} · ${t('promotions.endsIn', {
      duration: formatDuration(new Date(promo.end).getTime() - nowMs),
    })}`
  } else if (promo.status === 'upcoming' && promo.start) {
    timing = `${t('promotions.starts', { date: formatDateTime(promo.start) })} · ${t('promotions.startsIn', {
      duration: formatDuration(new Date(promo.start).getTime() - nowMs),
    })}`
  } else if (promo.status === 'expired' && promo.end) {
    timing = t('promotions.ended', { date: formatDateTime(promo.end) })
  }

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(promo.code)
      toast.success(t('promotions.copied'))
    } catch (err) {
      console.error('[promotions] copy failed', err)
    }
  }

  const canExpand = platform === 'shopee' && promo.kind === 'discount'

  return (
    <li className="py-2.5">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-[#1F2937]">{promo.name}</p>
          <p className="text-[11px] text-[#6B7280]">
            {typeText}
            {details.length > 0 && <span className="text-[#1F2937]"> · {details.join(', ')}</span>}
          </p>
          {timing && <p className="text-[11px] text-[#6B7280]">{timing}</p>}
          {promo.used != null && (
            <p className="text-[11px] text-[#6B7280]">
              {promo.total != null
                ? t('promotions.used', { used: promo.used, total: promo.total })
                : t('promotions.usedOnly', { used: promo.used })}
            </p>
          )}
        </div>
        {promo.code && (
          <button
            type="button"
            onClick={copyCode}
            className="flex shrink-0 items-center gap-1 rounded-md border border-dashed border-[#D1D5DB] px-2 py-1 font-mono text-[11px] text-[#1F2937]"
            aria-label={`${t('promotions.code')} ${promo.code}`}
          >
            {promo.code}
            <Copy className="h-3 w-3 text-[#9CA3AF]" />
          </button>
        )}
      </div>
      {canExpand && (
        <>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className="mt-1 flex items-center gap-1 text-[11px] font-medium text-[#2563EB]"
          >
            {open ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
            {open ? t('promotions.hideProducts') : t('promotions.showProducts')}
          </button>
          {open && <DiscountProducts storeId={storeId} discountId={promo.id} />}
        </>
      )}
    </li>
  )
}

function Section({ title, list, error, store, nowMs }) {
  const { t } = useTranslation()
  return (
    <div className="mt-3">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-[#6B7280]">
        {title} {!error && <span className="font-normal">({list.length})</span>}
      </h3>
      {error ? (
        <p className="mt-1 flex items-start gap-1.5 text-[12px] text-amber-700">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          {t('promotions.couldNotRead', { message: error })}
        </p>
      ) : list.length === 0 ? (
        <p className="mt-1 text-[12px] text-[#9CA3AF]">{t('promotions.none')}</p>
      ) : (
        <ul className="divide-y divide-[#F3F4F6]">
          {list.map((p) => (
            <PromoRow key={`${p.kind}-${p.id}`} promo={p} storeId={store.storeId} platform={store.platform} nowMs={nowMs} />
          ))}
        </ul>
      )}
    </div>
  )
}

function StoreCard({ store, kind, nowMs }) {
  const { t } = useTranslation()
  return (
    <div className="rounded-xl border border-[#ECECEC] bg-white p-4 shadow-sm">
      <div className="flex items-center gap-2">
        <PlatformBadge platform={store.platform} />
        <span className="truncate text-sm font-semibold text-[#1F2937]">{store.shopName}</span>
      </div>

      {store.skipped === 'bigseller' ? (
        <p className="mt-2 text-[12px] text-[#6B7280]">{t('promotions.bigseller')}</p>
      ) : store.errors?.store ? (
        <p className="mt-2 flex items-start gap-1.5 text-[12px] text-red-700">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          {t('promotions.storeFailed', { message: store.errors.store })}
        </p>
      ) : (
        <>
          {kind !== 'voucher' && (
            <Section
              title={t('promotions.discounts')}
              list={store.discounts}
              error={store.errors?.discounts}
              store={store}
              nowMs={nowMs}
            />
          )}
          {kind !== 'discount' && (
            <Section
              title={t('promotions.vouchers')}
              list={store.vouchers}
              error={store.errors?.vouchers}
              store={store}
              nowMs={nowMs}
            />
          )}
        </>
      )}
    </div>
  )
}

export default function Promotions() {
  const { t } = useTranslation()
  const { formatTimeOfDay } = useDateTime()

  const [status, setStatus] = useState('ongoing')
  const [kind, setKind] = useState('all')
  // One cached result per status tab, so switching tabs back is instant.
  const [byStatus, setByStatus] = useState({})
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState(null)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const load = useCallback(
    async (which, isCancelled = () => false) => {
      setLoading(true)
      setLoadError(null)
      try {
        const data = await postPromotions({ status: which })
        if (isCancelled()) return
        setByStatus((prev) => ({ ...prev, [which]: { stores: data.stores ?? [], fetchedAt: data.fetchedAt } }))
        setNowMs(Date.now())
      } catch (err) {
        console.error('[promotions] load failed', err)
        if (isCancelled()) return
        setLoadError(err.loginRequired ? t('promotions.loginRequired') : describeRequestError(t, err, t('promotions.loadError')))
      } finally {
        if (!isCancelled()) setLoading(false)
      }
    },
    [t]
  )

  useEffect(() => {
    if (byStatus[status]) return undefined
    let cancelled = false
    ;(async () => {
      await load(status, () => cancelled)
    })()
    return () => {
      cancelled = true
    }
  }, [status, byStatus, load])

  // Keep the "ends in" countdowns honest without refetching.
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 60_000)
    return () => clearInterval(id)
  }, [])

  const current = byStatus[status]
  const stores = current?.stores ?? []
  const shown = stores.filter((s) => {
    if (s.skipped || s.errors?.store) return true
    const hasErrors = (kind !== 'voucher' && s.errors?.discounts) || (kind !== 'discount' && s.errors?.vouchers)
    const count = (kind !== 'voucher' ? s.discounts.length : 0) + (kind !== 'discount' ? s.vouchers.length : 0)
    return hasErrors || count > 0
  })

  return (
    <div className="pb-24">
      <header className="flex items-center justify-between border-b border-[#E8E6E1] px-4 py-3">
        <div>
          <h1 className="text-xl font-bold text-[#1F2937]">{t('promotions.title')}</h1>
          <p className="text-[11px] text-[#6B7280]">
            {current?.fetchedAt
              ? t('promotions.liveAt', { time: formatTimeOfDay(current.fetchedAt) })
              : t('promotions.subtitle')}
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => load(status)} disabled={loading} className="gap-1.5">
          <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
          {t('promotions.refresh')}
        </Button>
      </header>

      <div className="px-4 pt-3">
        <div className="flex rounded-xl bg-[#F3F4F6] p-1">
          {STATUSES.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setStatus(s)}
              aria-pressed={status === s}
              className={cn(
                'flex-1 rounded-lg py-1.5 text-sm font-medium transition-colors',
                status === s ? 'bg-white text-[#1F2937] shadow-sm' : 'text-[#6B7280]'
              )}
            >
              {t(`promotions.tabs.${s}`)}
            </button>
          ))}
        </div>
        <div className="mt-2 flex gap-2">
          {KINDS.map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => setKind(k)}
              aria-pressed={kind === k}
              className={cn(
                'rounded-full border px-3 py-1 text-xs font-medium',
                kind === k ? 'border-[#2563EB] bg-[#2563EB] text-white' : 'border-[#E5E7EB] bg-white text-[#6B7280]'
              )}
            >
              {t(`promotions.kinds.${k}`)}
            </button>
          ))}
        </div>
      </div>

      {loading && !current ? (
        <div className="flex items-center justify-center gap-2 py-16 text-sm text-[#6B7280]">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t('promotions.loading')}
        </div>
      ) : loadError && !current ? (
        <div className="mx-4 mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {loadError}
        </div>
      ) : stores.length === 0 ? (
        <div className="px-4 py-16 text-center text-sm text-[#6B7280]">{t('promotions.noStores')}</div>
      ) : (
        <div className="space-y-3 px-4 pt-3">
          {loadError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700">{loadError}</div>
          )}
          {shown.length === 0 ? (
            <div className="py-12 text-center text-sm text-[#6B7280]">{t('promotions.nothingAtAll')}</div>
          ) : (
            shown.map((s) => <StoreCard key={s.storeId} store={s} kind={kind} nowMs={nowMs} />)
          )}
          <p className="pb-2 text-center text-[11px] text-[#9CA3AF]">{t('promotions.capNote')}</p>
        </div>
      )}
    </div>
  )
}
