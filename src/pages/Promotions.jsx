import { useCallback, useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { toast } from 'sonner'
import { AlertTriangle, ChevronDown, ChevronUp, Copy, CopyPlus, Loader2, Package, Pencil, ReceiptText, RefreshCw, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useTranslation } from '@/lib/i18n/I18nContext'
import { useDateTime } from '@/lib/i18n/datetime'
import { describeRequestError } from '@/lib/apiBase'
import { PLATFORM_DISPLAY, platformLabel } from '@/lib/orderDisplay'
import { postPromotions } from './promotions/api'
import { DiscountFormDialog, OrdersDialog, RemoveDialog, VoucherFormDialog } from './promotions/PromotionDialogs'
import { DealFormDialog, DealProducts } from './promotions/DealDialogs'

// Discounts page and Vouchers page — one component, two routes (kind =
// 'discount' | 'voucher'). The Discounts page also lists Shopee Add-on Deals
// and Bundle Deals (api/_lib/promotionDeals.js). Lists are read LIVE from Shopee, Lazada and TikTok
// on load (nothing stored); see api/_lib/promotions.js. Shopee rows can be
// edited, duplicated and deleted (or ended, when running); every row that the
// platform can trace offers "Orders" — the synced orders that used it. See
// api/_lib/promotionActions.js.

const STATUSES = ['ongoing', 'upcoming', 'expired']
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
  'add_on_deal',
  'gift_with_min_spend',
  'bundle_deal',
])
const KNOWN_DETAILS = new Set(['amountOff', 'percentOff', 'coinsBack', 'capped', 'minSpend', 'bundleFixed', 'bundlePercent', 'bundleAmount'])
const DEAL_KINDS = new Set(['addon', 'bundle'])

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

function PromoRow({ promo, store, nowMs, onAction, focusKey }) {
  const storeId = store.storeId
  const platform = store.platform
  const { t } = useTranslation()
  const { formatDateTime, formatDuration } = useDateTime()
  const [open, setOpen] = useState(false)

  const typeText = t(`promotions.types.${KNOWN_TYPES.has(promo.typeLabel) ? promo.typeLabel : 'other'}`)
  const details = (promo.detail ?? [])
    .filter((d) => KNOWN_DETAILS.has(d.key) && d.value != null)
    .map((d) => t(`promotions.detail.${d.key}`, { value: d.value, count: d.count }))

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

  const isDeal = DEAL_KINDS.has(promo.kind)
  const canExpand = platform === 'shopee' && (promo.kind === 'discount' || isDeal)
  const canWrite = platform === 'shopee'
  const canOrders =
    (platform === 'shopee' && (promo.kind === 'discount' || isDeal || promo.code)) ||
    (platform === 'lazada' && promo.kind === 'voucher')
  const actionBtn = 'flex items-center gap-1 text-[11px] font-medium'

  return (
    <li
      id={`promo-${storeId}:${promo.kind}-${promo.id}`}
      className={cn(
        'py-2.5',
        focusKey === `${storeId}:${promo.kind}-${promo.id}` && '-mx-2 rounded-lg bg-amber-50 px-2 ring-1 ring-amber-300'
      )}
    >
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
          {open &&
            (isDeal ? <DealProducts storeId={storeId} promo={promo} /> : <DiscountProducts storeId={storeId} discountId={promo.id} />)}
        </>
      )}
      {(canWrite || canOrders) && (
        <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1">
          {canOrders && (
            <button type="button" onClick={() => onAction('orders', promo)} className={cn(actionBtn, 'text-[#2563EB]')}>
              <ReceiptText className="h-3 w-3" />
              {t('promotions.actions.orders')}
            </button>
          )}
          {canWrite && promo.status !== 'expired' && (
            <button type="button" onClick={() => onAction('edit', promo)} className={cn(actionBtn, 'text-[#2563EB]')}>
              <Pencil className="h-3 w-3" />
              {t('promotions.actions.edit')}
            </button>
          )}
          {canWrite && (
            <button type="button" onClick={() => onAction('duplicate', promo)} className={cn(actionBtn, 'text-[#2563EB]')}>
              <CopyPlus className="h-3 w-3" />
              {t('promotions.actions.duplicate')}
            </button>
          )}
          {canWrite && promo.status !== 'expired' && (
            <button type="button" onClick={() => onAction('remove', promo)} className={cn(actionBtn, 'text-red-600')}>
              <Trash2 className="h-3 w-3" />
              {promo.status === 'ongoing' ? t('promotions.actions.end') : t('promotions.actions.delete')}
            </button>
          )}
        </div>
      )}
    </li>
  )
}

function Section({ title, list, error, store, nowMs, onAction, focusKey }) {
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
            <PromoRow key={`${p.kind}-${p.id}`} promo={p} store={store} nowMs={nowMs} onAction={onAction} focusKey={focusKey} />
          ))}
        </ul>
      )}
    </div>
  )
}

function StoreCard({ store, kind, nowMs, onAction, focusKey }) {
  const { t } = useTranslation()
  return (
    <div className="rounded-xl border border-[#ECECEC] bg-white p-4 shadow-sm">
      <div className="flex items-center gap-2">
        <PlatformBadge platform={store.platform} />
        <span className="truncate text-sm font-semibold text-[#1F2937]">{store.shopName}</span>
      </div>

      {store.platform !== 'shopee' && !store.skipped && (
        <p className="mt-1 text-[11px] text-[#9CA3AF]">{t('promotions.viewOnly')}</p>
      )}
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
              onAction={(action, promo) => onAction(action, promo, store)}
              focusKey={focusKey}
            />
          )}
          {/* Add-on and bundle deals are Shopee features; Lazada and TikTok
              have no API for them, so their stores skip these sections. */}
          {kind !== 'voucher' && store.platform === 'shopee' && (
            <>
              <Section
                title={t('promotions.addOnDeals')}
                list={store.addons ?? []}
                error={store.errors?.addons}
                store={store}
                nowMs={nowMs}
                onAction={(action, promo) => onAction(action, promo, store)}
                focusKey={focusKey}
              />
              <Section
                title={t('promotions.bundleDeals')}
                list={store.bundles ?? []}
                error={store.errors?.bundles}
                store={store}
                nowMs={nowMs}
                onAction={(action, promo) => onAction(action, promo, store)}
                focusKey={focusKey}
              />
            </>
          )}
          {kind !== 'discount' && (
            <Section
              title={t('promotions.vouchers')}
              list={store.vouchers}
              error={store.errors?.vouchers}
              store={store}
              nowMs={nowMs}
              onAction={(action, promo) => onAction(action, promo, store)}
              focusKey={focusKey}
            />
          )}
        </>
      )}
    </div>
  )
}

export default function Promotions({ kind = 'discount' }) {
  const { t } = useTranslation()
  const { formatTimeOfDay } = useDateTime()

  // Set when opened from the dashboard's "Ending soon" card: that promotion
  // is highlighted and scrolled into view once the Ongoing list loads.
  const location = useLocation()
  const focusKey = location.state?.focusPromo ?? null
  const [status, setStatus] = useState('ongoing')
  // One cached result per status tab, so switching tabs back is instant.
  const [byStatus, setByStatus] = useState({})
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState(null)
  const [nowMs, setNowMs] = useState(() => Date.now())
  // Which dialog is open: { action, promo, store, mode? }
  const [dialog, setDialog] = useState(null)

  const load = useCallback(
    async (which, isCancelled = () => false) => {
      setLoading(true)
      setLoadError(null)
      try {
        const data = await postPromotions({ status: which, kind })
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
    [t, kind]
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

  const onAction = (action, promo, store) => {
    setDialog({ action, promo, store, mode: action === 'duplicate' ? 'duplicate' : 'edit' })
  }
  const closeDialog = () => setDialog(null)
  // After a change, drop every cached tab: an edit can move a promotion
  // between Upcoming, Ongoing and Ended.
  const afterChange = () => {
    setDialog(null)
    setByStatus({})
  }

  const current = byStatus[status]

  useEffect(() => {
    if (!focusKey || status !== 'ongoing' || !current) return
    const el = document.getElementById(`promo-${focusKey}`)
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, [focusKey, status, current])
  const stores = current?.stores ?? []
  const title = kind === 'voucher' ? t('promotions.vouchersTitle') : t('promotions.discountsTitle')
  const formTarget = dialog && (dialog.action === 'edit' || dialog.action === 'duplicate') ? dialog : null
  const dealTarget = formTarget && DEAL_KINDS.has(formTarget.promo.kind) ? formTarget : null
  const plainTarget = dealTarget ? null : formTarget

  return (
    <div className="pb-24">
      <header className="flex items-center justify-between border-b border-[#E8E6E1] px-4 py-3">
        <div>
          <h1 className="text-xl font-bold text-[#1F2937]">{title}</h1>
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
          {/* Every store shows, empty or not, so a store with nothing running
              reads as "None" rather than looking like it was never checked. */}
          {stores.map((s) => (
            <StoreCard key={s.storeId} store={s} kind={kind} nowMs={nowMs} onAction={onAction} focusKey={focusKey} />
          ))}
          <p className="pb-2 text-center text-[11px] text-[#9CA3AF]">{t('promotions.capNote')}</p>
        </div>
      )}

      {kind === 'discount' ? (
        <DiscountFormDialog target={plainTarget} onClose={closeDialog} onSaved={afterChange} />
      ) : (
        <VoucherFormDialog target={plainTarget} onClose={closeDialog} onSaved={afterChange} />
      )}
      <DealFormDialog target={dealTarget} onClose={closeDialog} onSaved={afterChange} />
      <RemoveDialog key={dialog?.action === 'remove' ? `${dialog.store.storeId}:${dialog.promo.id}` : 'none'} target={dialog?.action === 'remove' ? dialog : null} onClose={closeDialog} onDone={afterChange} />
      <OrdersDialog target={dialog?.action === 'orders' ? dialog : null} onClose={closeDialog} />
    </div>
  )
}
