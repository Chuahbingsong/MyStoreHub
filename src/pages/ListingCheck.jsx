import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { AlertTriangle, Copy, Loader2, Package, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { supabase } from '@/lib/supabase'
import { cn } from '@/lib/utils'
import { useTranslation } from '@/lib/i18n/I18nContext'
import { useDateTime } from '@/lib/i18n/datetime'
import { apiUrl, describeRequestError } from '@/lib/apiBase'
import { PLATFORM_DISPLAY, platformLabel } from '@/lib/orderDisplay'
import { compareCatalogs } from '@/lib/listingCompare'

// Listing check: is every Shopee product (and variant) of a master store also
// listed on a Lazada or TikTok store? Each store's catalogue is read LIVE
// through /api/tiktok?action=listings (api/_lib/listingCatalog.js); the
// comparison runs here (src/lib/listingCompare.js). Read only for now.

const PREF_KEY = 'mystorehub-listing-check'

function loadPrefs() {
  try {
    return JSON.parse(localStorage.getItem(PREF_KEY) || '{}')
  } catch {
    return {}
  }
}

async function fetchCatalog(storeId) {
  const {
    data: { session },
  } = await supabase.auth.getSession()
  if (!session) {
    const err = new Error('login')
    err.loginRequired = true
    throw err
  }
  const res = await fetch(apiUrl('/api/tiktok?action=listings'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
    body: JSON.stringify({ store_id: storeId }),
  })
  const data = await res.json()
  if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

function PlatformBadge({ platform }) {
  const display = PLATFORM_DISPLAY[platformLabel(platform)]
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

// Tap a photo to see it big.
function Thumb({ src, size = 'h-14 w-14' }) {
  const [open, setOpen] = useState(false)
  if (!src) {
    return (
      <span className={cn('flex shrink-0 items-center justify-center rounded-md bg-[#F3F4F6]', size)}>
        <Package className="h-4 w-4 text-gray-400" />
      </span>
    )
  }
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="shrink-0" aria-label="Photo">
        <img src={src} alt="" className={cn('rounded-md object-cover', size)} loading="lazy" />
      </button>
      {open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          onClick={() => setOpen(false)}
          role="presentation"
        >
          <img src={src} alt="" className="max-h-full max-w-full rounded-lg" />
        </div>
      )}
    </>
  )
}

function skuText(v) {
  return v?.sku ? `SKU ${v.sku}` : null
}

function ProductLine({ product, sub, children, picked, onPick }) {
  return (
    <li className={cn('flex gap-2 py-2', picked && 'bg-[#FFF7F4]')}>
      {onPick && (
        <input
          type="checkbox"
          checked={Boolean(picked)}
          onChange={onPick}
          className="mt-4 h-5 w-5 shrink-0 accent-[#EE4D2D]"
          aria-label={product.title}
        />
      )}
      <Thumb src={product.image} />
      <div className="min-w-0 flex-1">
        <p className="line-clamp-2 text-xs font-medium text-[#1F2937]">{product.title || `#${product.id}`}</p>
        {sub && <p className="text-[11px] text-[#6B7280]">{sub}</p>}
        {children}
      </div>
    </li>
  )
}

// The seller's picks of what to add to each target store, kept in this
// browser only for now (nothing is sent anywhere). Keys: "p:<shopee item id>"
// for a whole product, "v:<shopee item id>" for a product's missing variants.
const PICKS_KEY = 'mystorehub-listing-picks'

function usePicks(targetStoreId) {
  const [picks, setPicks] = useState(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(`${PICKS_KEY}:${targetStoreId}`) || '[]'))
    } catch {
      return new Set()
    }
  })
  const save = (next) => {
    setPicks(next)
    localStorage.setItem(`${PICKS_KEY}:${targetStoreId}`, JSON.stringify([...next]))
  }
  const toggle = (key) => {
    const next = new Set(picks)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    save(next)
  }
  return { picks, toggle, clear: () => save(new Set()) }
}

// What the target listing itself has, so a "missing" variant can be checked
// by eye against how this store names it.
function TargetVariants({ variants }) {
  const { t } = useTranslation()
  const [all, setAll] = useState(false)
  const SHOW = 12
  const list = all ? variants : variants.slice(0, SHOW)
  return (
    <div className="mt-1.5 rounded-md bg-[#F9FAFB] px-2 py-1.5">
      <p className="text-[11px] font-medium text-[#6B7280]">{t('listingCheck.listedHere', { count: variants.length })}</p>
      {variants.length === 0 ? (
        <p className="text-[11px] text-[#9CA3AF]">{t('listingCheck.noVariantsHere')}</p>
      ) : (
        <p className="text-[11px] text-[#6B7280]">
          {list.map((v) => v.name || (v.sku ? `SKU ${v.sku}` : t('listingCheck.noName'))).join(' · ')}
          {variants.length > SHOW && (
            <button type="button" className="ml-1 text-[#EE4D2D]" onClick={() => setAll((a) => !a)}>
              {all ? t('listingCheck.showLess') : t('listingCheck.showAll', { count: variants.length })}
            </button>
          )}
        </p>
      )}
    </div>
  )
}

function variantSummary(t, product) {
  const vs = product.variants ?? []
  const named = vs.filter((v) => v.name)
  const parts = []
  if (named.length > 0) parts.push(t('listingCheck.variants', { count: named.length }))
  const sku = product.sku || (vs.length === 1 ? vs[0].sku : null)
  if (sku) parts.push(`SKU ${sku}`)
  return parts.join(' · ')
}

function listAsText(t, tab, result, targetName) {
  const lines = [`${t(`listingCheck.tabs.${tab}`)} — ${targetName}`]
  if (tab === 'missingProducts') {
    for (const x of result.missingProducts) lines.push(`- ${x.master.title}${x.master.sku ? ` (${x.master.sku})` : ''}`)
  } else if (tab === 'missingVariants') {
    for (const x of result.missingVariants) {
      lines.push(`- ${x.master.title}`)
      for (const v of x.missingVariants) lines.push(`    · ${v.name || v.sku || v.id}${v.sku && v.name ? ` (${v.sku})` : ''}`)
    }
  } else if (tab === 'notOnMaster') {
    for (const p of result.notOnMaster) lines.push(`- ${p.title}`)
  } else {
    for (const x of result.matched) lines.push(`- ${x.master.title} = ${x.target.title}`)
  }
  return lines.join('\n')
}

export function TargetCard({ target, master }) {
  const { t } = useTranslation()
  const [tab, setTab] = useState('missingProducts')
  const { picks, toggle, clear } = usePicks(target.storeId)
  const navigate = useNavigate()

  const result = useMemo(
    () => (master?.products && target.products ? compareCatalogs(master.products, target.products) : null),
    [master, target]
  )

  return (
    <div className="rounded-xl border border-[#ECECEC] bg-white p-3 shadow-sm">
      <div className="flex items-center gap-2">
        <PlatformBadge platform={target.platform} />
        <h2 className="min-w-0 flex-1 truncate font-semibold text-[#1F2937]">{target.shopName}</h2>
        {target.loading && <Loader2 className="h-4 w-4 animate-spin text-[#6B7280]" />}
      </div>

      {target.error && <p className="mt-2 text-xs text-red-600">{target.error}</p>}
      {target.partial && (
        <p className="mt-2 flex items-start gap-1 text-[11px] text-amber-700">
          <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
          {t('listingCheck.partial', { name: target.shopName })}
        </p>
      )}

      {result && (
        <>
          <div className="mt-3 grid grid-cols-4 gap-1 text-center">
            {[
              ['matched', result.counts.matched],
              ['missingProducts', result.counts.missingProducts],
              ['missingVariants', result.counts.missingVariants],
              ['notOnMaster', result.counts.notOnMaster],
            ].map(([key, value]) => (
              <button
                key={key}
                type="button"
                onClick={() => setTab(key)}
                className={cn(
                  'rounded-lg px-1 py-2 transition-colors',
                  tab === key ? 'bg-[#FFF1EC]' : 'bg-[#F9FAFB]'
                )}
              >
                <span
                  className={cn(
                    'block text-lg font-bold tabular-nums',
                    key === 'matched' ? 'text-emerald-600' : value > 0 ? 'text-[#EE4D2D]' : 'text-[#1F2937]'
                  )}
                >
                  {value}
                </span>
                <span className="block text-[10px] leading-tight text-[#6B7280]">{t(`listingCheck.counts.${key}`)}</span>
              </button>
            ))}
          </div>
          <p className="mt-2 text-[11px] text-[#6B7280]">
            {t('listingCheck.matchNote', {
              sku: result.counts.matchedBySku,
              name: result.counts.matchedByName,
              products: result.counts.productsMissingVariants,
            })}
          </p>

          <div className="mt-3 flex items-center justify-between">
            <h3 className="text-sm font-semibold text-[#1F2937]">{t(`listingCheck.tabs.${tab}`)}</h3>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2 text-xs"
              onClick={() => {
                navigator.clipboard
                  ?.writeText(listAsText(t, tab, result, target.shopName))
                  .then(() => toast.success(t('listingCheck.copied')))
                  .catch(() => toast.error(t('listingCheck.copyFailed')))
              }}
            >
              <Copy className="h-3.5 w-3.5" />
              {t('listingCheck.copy')}
            </Button>
          </div>

          {(tab === 'missingProducts' || tab === 'missingVariants') && (
            <div className="mt-1 flex items-center justify-between rounded-lg bg-[#F9FAFB] px-2 py-1.5">
              <p className="text-[11px] text-[#6B7280]">
                {t('listingCheck.pickHint', { name: target.shopName })}
                {(() => {
                  const keys = [...picks].filter((k) =>
                    k.startsWith('p:')
                      ? result.missingProducts.some((x) => `p:${x.master.id}` === k)
                      : result.missingVariants.some((x) => `v:${x.master.id}` === k)
                  )
                  return keys.length ? ` ${t('listingCheck.picked', { count: keys.length })}` : ''
                })()}
              </p>
              {picks.size > 0 && (
                <button type="button" className="text-[11px] text-[#EE4D2D]" onClick={clear}>
                  {t('listingCheck.clearPicks')}
                </button>
              )}
            </div>
          )}
          {tab === 'missingProducts' &&
            (() => {
              const n = result.missingProducts.filter((x) => picks.has(`p:${x.master.id}`)).length
              return n > 0 ? (
                <Button
                  size="sm"
                  className="mt-2 w-full"
                  onClick={() => navigate(`/listing-upload?target=${target.storeId}&master=${master.storeId}`)}
                >
                  {t('listingCheck.uploadTicked', { count: n, name: target.shopName })}
                </Button>
              ) : null
            })()}
          <ul className="divide-y divide-[#F3F4F6]">
            {tab === 'missingProducts' &&
              result.missingProducts.map(({ master: m, possible }) => (
                <ProductLine
                  key={m.id}
                  product={m}
                  sub={variantSummary(t, m)}
                  picked={picks.has(`p:${m.id}`)}
                  onPick={() => toggle(`p:${m.id}`)}
                >
                  {possible && (
                    <div className="mt-1 flex items-start gap-2 rounded-md bg-amber-50 px-2 py-1.5">
                      <Thumb src={possible.target.image} size="h-10 w-10" />
                      <p className="text-[11px] text-amber-800">
                        {t('listingCheck.possible', {
                          title: possible.target.title,
                          score: Math.round(possible.score * 100),
                        })}
                      </p>
                    </div>
                  )}
                </ProductLine>
              ))}
            {tab === 'missingVariants' &&
              result.missingVariants.map((x) => (
                <ProductLine
                  key={x.master.id}
                  product={x.master}
                  sub={t('listingCheck.onTarget', { title: x.target.title })}
                  picked={picks.has(`v:${x.master.id}`)}
                  onPick={() => toggle(`v:${x.master.id}`)}
                >
                  <p className="mt-1 text-[11px] font-medium text-[#1F2937]">
                    {t('listingCheck.missingHere', { count: x.missingVariants.length })}
                  </p>
                  <ul className="space-y-0.5">
                    {x.missingVariants.map((v) => (
                      <li key={v.id} className="text-[11px] text-[#EE4D2D]">
                        + {v.name || skuText(v) || v.id}
                        {v.name && v.sku ? <span className="text-[#9CA3AF]"> · {v.sku}</span> : null}
                      </li>
                    ))}
                  </ul>
                  <TargetVariants variants={x.target.variants ?? []} />
                </ProductLine>
              ))}
            {tab === 'notOnMaster' &&
              result.notOnMaster.map((p) => <ProductLine key={p.id} product={p} sub={variantSummary(t, p)} />)}
            {tab === 'matched' &&
              result.matched.map((x) => (
                <ProductLine
                  key={x.master.id}
                  product={x.master}
                  sub={
                    x.by === 'sku'
                      ? t('listingCheck.bySku', { title: x.target.title })
                      : t('listingCheck.byName', { title: x.target.title, score: Math.round(x.score * 100) })
                  }
                >
                  <p className="text-[11px] text-[#9CA3AF]">
                    {t('listingCheck.variantCounts', {
                      shopee: (x.master.variants ?? []).length,
                      here: (x.target.variants ?? []).length,
                    })}
                  </p>
                </ProductLine>
              ))}
          </ul>
          {((tab === 'missingProducts' && result.missingProducts.length === 0) ||
            (tab === 'missingVariants' && result.missingVariants.length === 0) ||
            (tab === 'notOnMaster' && result.notOnMaster.length === 0) ||
            (tab === 'matched' && result.matched.length === 0)) && (
            <p className="py-3 text-center text-xs text-[#9CA3AF]">{t('listingCheck.none')}</p>
          )}
        </>
      )}
    </div>
  )
}

export default function ListingCheck() {
  const { t } = useTranslation()
  const { formatTimeOfDay } = useDateTime()
  const [stores, setStores] = useState([])
  const [storesError, setStoresError] = useState(null)
  const [masterId, setMasterId] = useState(() => loadPrefs().masterId ?? null)
  const [targetIds, setTargetIds] = useState(() => loadPrefs().targetIds ?? [])
  const [master, setMaster] = useState(null)
  const [targets, setTargets] = useState([])
  const [running, setRunning] = useState(false)
  const [checkedAt, setCheckedAt] = useState(null)

  useEffect(() => {
    let cancelled = false
    supabase
      .from('stores')
      .select('id, platform, shop_name, is_active, ingest_source')
      .in('platform', ['shopee', 'lazada', 'tiktok'])
      .order('shop_name', { ascending: true })
      .then(({ data, error }) => {
        if (cancelled) return
        if (error) {
          console.error('[listing-check] stores load failed', error)
          setStoresError(t('listingCheck.storesError'))
          return
        }
        const list = (data ?? []).filter((s) => s.is_active !== false)
        setStores(list)
        setMasterId((cur) => cur ?? list.find((s) => s.platform === 'shopee')?.id ?? null)
      })
    return () => {
      cancelled = true
    }
  }, [t])

  useEffect(() => {
    localStorage.setItem(PREF_KEY, JSON.stringify({ masterId, targetIds }))
  }, [masterId, targetIds])

  const shopeeStores = stores.filter((s) => s.platform === 'shopee')
  const targetStores = stores.filter((s) => s.platform === 'lazada' || s.platform === 'tiktok')
  const chosenTargets = targetStores.filter((s) => targetIds.includes(s.id))

  const toggleTarget = (id) =>
    setTargetIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]))

  const errorText = (err) =>
    err.loginRequired ? t('listingCheck.loginRequired') : describeRequestError(t, err, t('listingCheck.loadError'))

  const run = async () => {
    const m = shopeeStores.find((s) => s.id === masterId)
    if (!m || chosenTargets.length === 0) return
    setRunning(true)
    setCheckedAt(null)
    setMaster({ storeId: m.id, shopName: m.shop_name, platform: 'shopee', loading: true })
    setTargets(chosenTargets.map((s) => ({ storeId: s.id, shopName: s.shop_name, platform: s.platform, loading: true })))

    const masterP = fetchCatalog(m.id)
      .then((d) => setMaster({ ...d, loading: false }))
      .catch((err) => {
        console.error('[listing-check] master load failed', err)
        setMaster((cur) => ({ ...cur, loading: false, error: errorText(err) }))
      })
    const targetPs = chosenTargets.map((s) =>
      fetchCatalog(s.id)
        .then((d) => setTargets((cur) => cur.map((x) => (x.storeId === s.id ? { ...d, loading: false } : x))))
        .catch((err) => {
          console.error('[listing-check] target load failed', s.id, err)
          setTargets((cur) => cur.map((x) => (x.storeId === s.id ? { ...x, loading: false, error: errorText(err) } : x)))
        })
    )
    await Promise.all([masterP, ...targetPs])
    setRunning(false)
    setCheckedAt(new Date().toISOString())
  }

  return (
    <div className="pb-24">
      <header className="flex items-center justify-between border-b border-[#E8E6E1] px-4 py-3">
        <div>
          <h1 className="text-xl font-bold text-[#1F2937]">{t('listingCheck.title')}</h1>
          <p className="text-[11px] text-[#6B7280]">
            {checkedAt ? t('listingCheck.liveAt', { time: formatTimeOfDay(checkedAt) }) : t('listingCheck.subtitle')}
          </p>
        </div>
      </header>

      <div className="space-y-3 px-4 pt-3">
        {storesError && <p className="text-sm text-red-600">{storesError}</p>}

        <div className="rounded-xl border border-[#ECECEC] bg-white p-3 shadow-sm">
          <label className="block text-xs font-medium text-[#6B7280]" htmlFor="listing-master">
            {t('listingCheck.master')}
          </label>
          <select
            id="listing-master"
            className="mt-1 w-full rounded-lg border border-[#E5E7EB] bg-white px-2 py-2 text-sm"
            value={masterId ?? ''}
            onChange={(e) => setMasterId(e.target.value || null)}
          >
            {shopeeStores.map((s) => (
              <option key={s.id} value={s.id}>
                {s.shop_name}
              </option>
            ))}
          </select>

          <p className="mt-3 text-xs font-medium text-[#6B7280]">{t('listingCheck.compareWith')}</p>
          <div className="mt-1 flex flex-wrap gap-2">
            {targetStores.map((s) => {
              const on = targetIds.includes(s.id)
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => toggleTarget(s.id)}
                  aria-pressed={on}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs',
                    on ? 'border-[#EE4D2D] bg-[#FFF1EC] text-[#1F2937]' : 'border-[#E5E7EB] bg-white text-[#6B7280]'
                  )}
                >
                  <PlatformBadge platform={s.platform} />
                  {s.shop_name}
                </button>
              )
            })}
          </div>

          <Button
            className="mt-3 w-full gap-1.5"
            onClick={run}
            disabled={running || !masterId || chosenTargets.length === 0}
          >
            {running ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            {running ? t('listingCheck.reading') : t('listingCheck.run')}
          </Button>
          <p className="mt-2 text-[11px] text-[#9CA3AF]">{t('listingCheck.howMatched')}</p>
        </div>

        {master && (
          <div className="flex items-center gap-2 text-xs text-[#6B7280]">
            <PlatformBadge platform="shopee" />
            <span className="min-w-0 flex-1 truncate">
              {master.loading
                ? t('listingCheck.readingStore', { name: master.shopName })
                : master.error
                  ? master.error
                  : t('listingCheck.masterCount', { name: master.shopName, count: master.products?.length ?? 0 })}
            </span>
            {master.partial && <AlertTriangle className="h-3.5 w-3.5 text-amber-600" />}
          </div>
        )}

        {targets.map((target) => (
          <TargetCard key={target.storeId} target={target} master={master?.loading || master?.error ? null : master} />
        ))}
      </div>
    </div>
  )
}
