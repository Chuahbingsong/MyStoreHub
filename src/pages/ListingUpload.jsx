import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import { prefillAttributes } from '@/lib/listingPrefill'
import { ArrowLeft, CheckCircle2, Loader2, Package, Upload } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { supabase } from '@/lib/supabase'
import { cn } from '@/lib/utils'
import { useTranslation } from '@/lib/i18n/I18nContext'
import { apiUrl, describeRequestError } from '@/lib/apiBase'
import { similarity } from '@/lib/listingCompare'

// Listing upload: the products ticked on the Listing check page, prepared for
// one Lazada or TikTok store. Each product is read from Shopee and paired with
// the store's suggested category (api/_lib/listingUpload.js). Nothing is
// created until the seller presses Upload and confirms. TikTok uploads are
// saved as drafts; Lazada has no draft, so its uploads go to Lazada's review.

const PICKS_KEY = 'mystorehub-listing-picks'
const ERRORS_KEY = 'mystorehub-listing-errors'

// Last upload error per product, so it still shows after the page reloads.
function savedErrors(targetId) {
  try {
    return JSON.parse(localStorage.getItem(`${ERRORS_KEY}:${targetId}`) || '{}')
  } catch {
    return {}
  }
}
function saveError(targetId, id, message) {
  const all = savedErrors(targetId)
  if (message) all[id] = message
  else delete all[id]
  localStorage.setItem(`${ERRORS_KEY}:${targetId}`, JSON.stringify(all))
}


async function post(body) {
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
    body: JSON.stringify(body),
  })
  const data = await res.json()
  if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

function readPicks(targetId) {
  try {
    return JSON.parse(localStorage.getItem(`${PICKS_KEY}:${targetId}`) || '[]')
      .filter((k) => k.startsWith('p:'))
      .map((k) => k.slice(2))
  } catch {
    return []
  }
}

function dropPick(targetId, itemId) {
  const key = `${PICKS_KEY}:${targetId}`
  try {
    const list = JSON.parse(localStorage.getItem(key) || '[]').filter((k) => k !== `p:${itemId}`)
    localStorage.setItem(key, JSON.stringify(list))
  } catch {
    // ignore
  }
}

function price(v, settings) {
  const pct = Number(settings.priceAdjustPct) || 0
  return Math.max(0.01, Math.round((Number(v.price) || 0) * (1 + pct / 100) * 100) / 100)
}

function stock(v, settings) {
  return settings.stockMode === 'set' ? Math.max(0, Math.floor(Number(settings.stockValue) || 0)) : v.stock
}

function Field({ label, children }) {
  return (
    <label className="block">
      <span className="block text-[11px] text-[#6B7280]">{label}</span>
      {children}
    </label>
  )
}

const inputCls = 'mt-0.5 w-full rounded-md border border-[#E5E7EB] bg-white px-2 py-1.5 text-xs'

function ProductCard({ item, settings, platform, onChange, onUpload, onCheck, categoryChoices, onCategory }) {
  const { t } = useTranslation()
  const [showAll, setShowAll] = useState(false)
  const d = item.draft

  if (item.loading) {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-[#ECECEC] bg-white p-3 text-xs text-[#6B7280]">
        <Loader2 className="h-4 w-4 animate-spin" /> {t('listingUpload.preparing')}
      </div>
    )
  }
  if (!d) {
    return <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-700">{item.error}</div>
  }

  const variants = showAll ? d.variants : d.variants.slice(0, 8)
  const set = (patch) => onChange({ ...d, ...patch })
  const setAttr = (name, value) => set({ attributes: { ...(d.attributes ?? {}), [name]: value } })
  const missingRequired = (d.required ?? []).filter((r) => !d.attributes?.[r.name])

  const status = item.result ? 'done' : item.uploading ? 'uploading' : item.error ? 'failed' : 'ready'
  const statusCls = {
    done: 'bg-emerald-100 text-emerald-700',
    uploading: 'bg-blue-100 text-blue-700',
    failed: 'bg-red-100 text-red-700',
    ready: 'bg-[#F3F4F6] text-[#6B7280]',
  }[status]

  return (
    <div
      className={cn(
        'rounded-xl border bg-white p-3 shadow-sm',
        status === 'done' ? 'border-emerald-300' : status === 'failed' ? 'border-red-300' : 'border-[#ECECEC]'
      )}
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className={cn('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium', statusCls)}>
          {status === 'uploading' && <Loader2 className="h-3 w-3 animate-spin" />}
          {status === 'done' && <CheckCircle2 className="h-3 w-3" />}
          {t(`listingUpload.status.${status}`)}
        </span>
      </div>
      <div className="flex gap-2 overflow-x-auto pb-1">
        {d.images.map((src) => (
          <img key={src} src={src} alt="" className="h-16 w-16 shrink-0 rounded-md object-cover" loading="lazy" />
        ))}
        {d.images.length === 0 && (
          <span className="flex h-16 w-16 items-center justify-center rounded-md bg-[#F3F4F6]">
            <Package className="h-5 w-5 text-gray-400" />
          </span>
        )}
      </div>

      <div className="mt-2 space-y-2">
        <Field label={t('listingUpload.title')}>
          <textarea className={inputCls} rows={2} value={d.title} onChange={(e) => set({ title: e.target.value })} disabled={!!item.result} />
        </Field>

        <Field label={t('listingUpload.category')}>
          <select
            className={inputCls}
            value={categoryChoices.some((c) => c.id === d.categoryId) ? d.categoryId : d.categoryId ? '__other' : ''}
            onChange={(e) => {
              const v = e.target.value
              if (v === '__other') set({ categoryId: '', customCategory: true })
              else onCategory(v)
            }}
            disabled={!!item.result}
          >
            <option value="">{t('listingUpload.choose')}</option>
            {categoryChoices.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
            <option value="__other">{t('listingUpload.otherCategory')}</option>
          </select>
          {(d.customCategory || (d.categoryId && !categoryChoices.some((c) => c.id === d.categoryId))) && (
            <input
              className={inputCls}
              value={d.categoryId ?? ''}
              placeholder={t('listingUpload.categoryId')}
              onChange={(e) => set({ categoryId: e.target.value.trim() })}
              onBlur={(e) => e.target.value.trim() && onCategory(e.target.value.trim())}
              disabled={!!item.result}
            />
          )}
          {d.fieldsLoading && <p className="text-[11px] text-[#6B7280]">{t('listingUpload.loadingFields')}</p>}
        </Field>

        {(d.required ?? []).map((r) => (
          <Field key={r.name} label={`${r.label} *`}>
            {r.options.length ? (
              <select className={inputCls} value={d.attributes?.[r.name] ?? ''} onChange={(e) => setAttr(r.name, e.target.value)} disabled={!!item.result}>
                <option value="">{t('listingUpload.choose')}</option>
                {r.options.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
            ) : (
              <input className={inputCls} value={d.attributes?.[r.name] ?? ''} onChange={(e) => setAttr(r.name, e.target.value)} disabled={!!item.result} />
            )}
          </Field>
        ))}

        <div className="grid grid-cols-4 gap-1.5">
          {[
            ['weightKg', 'kg'],
            ['lengthCm', 'L cm'],
            ['widthCm', 'W cm'],
            ['heightCm', 'H cm'],
          ].map(([k, label]) => (
            <Field key={k} label={label}>
              <input type="number" step="0.01" className={inputCls} value={d[k]} onChange={(e) => set({ [k]: e.target.value })} disabled={!!item.result} />
            </Field>
          ))}
        </div>

        <div>
          <p className="text-[11px] text-[#6B7280]">
            {t('listingUpload.variants', { count: d.variants.length })}
            {d.tiers.length ? ` · ${d.tiers.map((x) => x.name).join(' / ')}` : ''}
          </p>
          <table className="mt-1 w-full text-[11px]">
            <tbody>
              {variants.map((v, i) => (
                <tr key={i} className="border-t border-[#F3F4F6]">
                  <td className="py-0.5 pr-2 text-[#1F2937]">{v.options.join(' / ') || t('listingUpload.single')}</td>
                  <td className="py-0.5 pr-2 text-right tabular-nums">RM{price(v, settings).toFixed(2)}</td>
                  <td className="py-0.5 text-right tabular-nums text-[#6B7280]">{t('listingUpload.stock', { count: stock(v, settings) })}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {d.variants.length > 8 && (
            <button type="button" className="text-[11px] text-[#EE4D2D]" onClick={() => setShowAll((x) => !x)}>
              {showAll ? t('listingCheck.showLess') : t('listingCheck.showAll', { count: d.variants.length })}
            </button>
          )}
        </div>

        {item.error && item.draft && (
          <p className="rounded-md bg-red-50 px-2 py-1.5 text-xs text-red-700">{t('listingUpload.failedLine', { error: item.error })}</p>
        )}
        {item.result ? (
          <p className="flex items-center gap-1 text-xs text-emerald-700">
            <CheckCircle2 className="h-4 w-4" />
            {item.result.draft
              ? t('listingUpload.doneDraft', { id: item.result.productId })
              : t('listingUpload.doneLive', { id: item.result.productId })}
            {item.result.skippedPhotos > 0 && ` ${t('listingUpload.skippedPhotos', { count: item.result.skippedPhotos })}`}
          </p>
        ) : (
          <>
          {platform === 'tiktok' && (
            <>
              <Button
                size="sm"
                variant="outline"
                className="w-full gap-1.5"
                disabled={item.checking || item.uploading || !d.categoryId}
                onClick={onCheck}
              >
                {item.checking ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                {item.checking ? t('listingUpload.checking') : t('listingUpload.check')}
              </Button>
              {item.check && (
                <p
                  className={cn(
                    'rounded-md px-2 py-1.5 text-xs',
                    item.check.ok ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-800'
                  )}
                >
                  {item.check.ok ? t('listingUpload.checkOk') : t('listingUpload.checkProblems', { list: item.check.blockers.join(' ') })}
                  {item.check.tips.length > 0 && (
                    <span className="mt-1 block text-[#6B7280]">{t('listingUpload.checkTips', { list: item.check.tips.join(' ') })}</span>
                  )}
                </p>
              )}
            </>
          )}
          <Button
            size="sm"
            className="w-full gap-1.5"
            disabled={item.uploading || !d.categoryId || d.fieldsLoading || missingRequired.length > 0}
            onClick={onUpload}
          >
            {item.uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
            {item.uploading
              ? t('listingUpload.uploading')
              : missingRequired.length
                ? t('listingUpload.fillRequired', { count: missingRequired.length })
                : item.error
                  ? t('listingUpload.retry')
                : platform === 'tiktok'
                  ? t('listingUpload.uploadDraft')
                  : t('listingUpload.upload')}
          </Button>
          </>
        )}
      </div>
    </div>
  )
}

export default function ListingUpload() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const targetId = params.get('target')
  const masterId = params.get('master')
  const [stores, setStores] = useState([])
  const [items, setItems] = useState([])
  const [settings, setSettings] = useState({ priceAdjustPct: 0, stockMode: 'same', stockValue: 10 })
  const [confirm, setConfirm] = useState(null) // list of item ids to upload

  const target = stores.find((s) => s.id === targetId)
  const master = stores.find((s) => s.id === masterId)
  const platform = target?.platform

  useEffect(() => {
    supabase
      .from('stores')
      .select('id, platform, shop_name')
      .in('id', [targetId, masterId].filter(Boolean))
      .then(({ data }) => setStores(data ?? []))
  }, [targetId, masterId])

  useEffect(() => {
    if (!targetId || !masterId) return undefined
    let cancelled = false
    const ids = readPicks(targetId)
    setItems(ids.map((id) => ({ id, loading: true })))
    ;(async () => {
      // Two at a time: each one reads Shopee and the target's category API.
      let next = 0
      const worker = async () => {
        while (next < ids.length && !cancelled) {
          const id = ids[next++]
          try {
            const { draft } = await post({ op: 'prepare', store_id: targetId, master_store_id: masterId, item_id: id })
            const ready = {
              ...draft,
              categoryId: draft.category?.id ?? '',
              attributes: prefillAttributes(draft.required, draft.title),
              skuAttributes: (draft.required ?? []).filter((r) => r.level === 'sku').map((r) => r.name),
            }
            const lastError = savedErrors(targetId)[id] ?? null
            if (!cancelled) setItems((cur) => cur.map((x) => (x.id === id ? { id, draft: ready, error: lastError } : x)))
          } catch (err) {
            if (!cancelled) {
              setItems((cur) =>
                cur.map((x) =>
                  x.id === id ? { id, error: err.loginRequired ? t('listingCheck.loginRequired') : describeRequestError(t, err, t('listingUpload.prepareError')) } : x
                )
              )
            }
          }
        }
      }
      await Promise.all([worker(), worker()])
    })()
    return () => {
      cancelled = true
    }
  }, [targetId, masterId, t])

  const update = (id, patch) => setItems((cur) => cur.map((x) => (x.id === id ? { ...x, ...patch } : x)))
  const updateDraft = (id, patch) =>
    setItems((cur) => cur.map((x) => (x.id === id && x.draft ? { ...x, draft: { ...x.draft, ...patch } } : x)))

  // The target store's own listings, read once: their categories are offered
  // as "same category as <listing>", nearest name first.
  const [storeProducts, setStoreProducts] = useState([])
  useEffect(() => {
    if (!targetId) return
    post({ store_id: targetId })
      .then((data) => setStoreProducts((data.products ?? []).filter((p) => p.categoryId)))
      .catch((err) => console.error('[listing-upload] store products failed', err))
  }, [targetId])

  const choicesFor = (draft) => {
    const seen = new Map()
    if (draft?.category?.id) {
      seen.set(draft.category.id, { id: draft.category.id, label: `${t('listingUpload.suggested')}: ${draft.category.path || draft.category.name}`, score: 2 })
    }
    for (const p of storeProducts) {
      const score = similarity(draft?.title ?? '', p.title)
      const cur = seen.get(p.categoryId)
      if (!cur || (cur.score < 2 && score > cur.score)) {
        const name = p.categoryName ? p.categoryName.split(' > ').slice(-1)[0] : null
        seen.set(p.categoryId, {
          id: p.categoryId,
          label: `${name ? `${name} · ` : ''}${t('listingUpload.sameAs', { title: p.title.slice(0, 45) })}`,
          score,
        })
      }
    }
    return [...seen.values()].sort((a, b) => b.score - a.score).slice(0, 15)
  }

  const loadFields = async (id, categoryId) => {
    updateDraft(id, { categoryId, customCategory: false })
    if ((platform !== 'lazada' && platform !== 'tiktok') || !categoryId) return
    updateDraft(id, { fieldsLoading: true })
    try {
      const { required } = await post({ op: 'category_fields', store_id: targetId, category_id: categoryId })
      const title = items.find((x) => x.id === id)?.draft?.title
      updateDraft(id, {
        fieldsLoading: false,
        required,
        attributes: prefillAttributes(required, title),
        skuAttributes: required.filter((r) => r.level === 'sku').map((r) => r.name),
      })
    } catch (err) {
      console.error('[listing-upload] category fields failed', err)
      updateDraft(id, { fieldsLoading: false })
    }
  }

  // No platform suggestion: start from the category of the nearest-named
  // listing already on this store, if one is reasonably close.
  useEffect(() => {
    if (storeProducts.length === 0) return
    for (const x of items) {
      if (!x.draft || x.draft.categoryId || x.draft.customCategory || x.draft.autoPicked) continue
      const best = choicesFor(x.draft)[0]
      updateDraft(x.id, { autoPicked: true })
      if (best && best.score >= 0.35) loadFields(x.id, best.id)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeProducts, items])

  const uploadOne = async (id) => {
    const item = items.find((x) => x.id === id)
    if (!item?.draft || item.result) return
    update(id, { uploading: true, error: null })
    try {
      const { result } = await post({ op: 'upload', store_id: targetId, draft: { ...item.draft, ...settings } })
      update(id, { uploading: false, result, error: null })
      dropPick(targetId, id)
      saveError(targetId, id, null)
      toast.success(t(result.draft ? 'listingUpload.toastDraft' : 'listingUpload.toastLive', { title: item.draft.title.slice(0, 40) }))
    } catch (err) {
      const message = describeRequestError(t, err, t('listingUpload.uploadError'))
      update(id, { uploading: false, error: message })
      saveError(targetId, id, message)
      toast.error(t('listingUpload.toastFailed', { title: item.draft.title.slice(0, 40) }))
    }
  }

  // Asks TikTok to check the listing. Creates nothing on the shop.
  const checkOne = async (id) => {
    const item = items.find((x) => x.id === id)
    if (!item?.draft) return
    update(id, { checking: true, check: null, error: null })
    try {
      const { result } = await post({ op: 'check', store_id: targetId, draft: { ...item.draft, ...settings } })
      const collect = (v, out) => {
        if (!v) return out
        if (typeof v === 'string') {
          // Skip bare codes and field names like SEO_DIAGNOSTIC_ITEM or TITLE.
          if (!/^[A-Z0-9_]+$/.test(v) && v.trim().split(/\s+/).length > 2) out.push(v.trim())
        } else if (Array.isArray(v)) v.forEach((x) => collect(x, out))
        else if (typeof v === 'object') Object.values(v).forEach((x) => collect(x, out))
        return out
      }
      const blockers = [...new Set(collect(result.fail_reasons, []))]
      const tips = [...new Set(collect(result.diagnoses, []))]
      const ok = String(result.check_result ?? '').toUpperCase() !== 'FAILED' && blockers.length === 0
      update(id, { checking: false, check: { ok, blockers: blockers.slice(0, 5), tips: tips.slice(0, 5) } })
    } catch (err) {
      update(id, { checking: false, error: describeRequestError(t, err, t('listingUpload.uploadError')) })
    }
  }

  const runConfirmed = async () => {
    const ids = confirm ?? []
    setConfirm(null)
    for (const id of ids) {
      // One at a time, so the platform isn't hit with many uploads at once.
      await uploadOne(id)
    }
  }

  const ready = useMemo(
    () =>
      items.filter(
        (x) => x.draft && !x.result && x.draft.categoryId && !x.draft.fieldsLoading && !(x.draft.required ?? []).some((r) => !x.draft.attributes?.[r.name])
      ),
    [items]
  )

  return (
    <div className="pb-24">
      <header className="flex items-center gap-2 border-b border-[#E8E6E1] px-4 py-3">
        <button type="button" onClick={() => navigate('/listing-check')} aria-label="Back">
          <ArrowLeft className="h-5 w-5 text-[#6B7280]" />
        </button>
        <div className="min-w-0">
          <h1 className="truncate text-xl font-bold text-[#1F2937]">
            {t('listingUpload.heading', { name: target?.shop_name ?? '…' })}
          </h1>
          <p className="text-[11px] text-[#6B7280]">{t('listingUpload.from', { name: master?.shop_name ?? '…' })}</p>
        </div>
      </header>

      <div className="space-y-3 px-4 pt-3">
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
          {platform === 'tiktok' ? t('listingUpload.noteTikTok') : t('listingUpload.noteLazada')}
        </p>

        <div className="grid grid-cols-2 gap-2 rounded-xl border border-[#ECECEC] bg-white p-3">
          <Field label={t('listingUpload.priceAdjust')}>
            <input
              type="number"
              className={inputCls}
              value={settings.priceAdjustPct}
              onChange={(e) => setSettings((s) => ({ ...s, priceAdjustPct: e.target.value }))}
            />
          </Field>
          <Field label={t('listingUpload.stockMode')}>
            <select className={inputCls} value={settings.stockMode} onChange={(e) => setSettings((s) => ({ ...s, stockMode: e.target.value }))}>
              <option value="same">{t('listingUpload.stockSame')}</option>
              <option value="set">{t('listingUpload.stockSet')}</option>
            </select>
          </Field>
          {settings.stockMode === 'set' && (
            <Field label={t('listingUpload.stockValue')}>
              <input type="number" className={inputCls} value={settings.stockValue} onChange={(e) => setSettings((s) => ({ ...s, stockValue: e.target.value }))} />
            </Field>
          )}
        </div>

        {items.length > 0 && (
          <p className="text-xs text-[#1F2937]">
            {t('listingUpload.summary', {
              done: items.filter((x) => x.result).length,
              uploading: items.filter((x) => x.uploading).length,
              failed: items.filter((x) => x.error && !x.result && x.draft).length,
              total: items.length,
            })}
          </p>
        )}
        {items.length === 0 && <p className="py-10 text-center text-sm text-[#6B7280]">{t('listingUpload.nothingTicked')}</p>}

        {items.map((item) => (
          <ProductCard
            key={item.id}
            item={item}
            settings={settings}
            platform={platform}
            onChange={(draft) => update(item.id, { draft })}
            onUpload={() => setConfirm([item.id])}
            onCheck={() => checkOne(item.id)}
            categoryChoices={item.draft ? choicesFor(item.draft) : []}
            onCategory={(categoryId) => loadFields(item.id, categoryId)}
          />
        ))}

        {ready.length > 1 && (
          <Button className="w-full gap-1.5" onClick={() => setConfirm(ready.map((x) => x.id))}>
            <Upload className="h-4 w-4" /> {t('listingUpload.uploadAll', { count: ready.length })}
          </Button>
        )}
      </div>

      {confirm && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-4 sm:items-center" role="dialog">
          <div className="w-full max-w-sm rounded-xl bg-white p-4">
            <p className="font-semibold text-[#1F2937]">
              {t('listingUpload.confirmTitle', { count: confirm.length, name: target?.shop_name ?? '' })}
            </p>
            <p className="mt-1 text-xs text-[#6B7280]">
              {platform === 'tiktok' ? t('listingUpload.confirmTikTok') : t('listingUpload.confirmLazada')}
            </p>
            <div className="mt-3 flex gap-2">
              <Button variant="outline" className="flex-1" onClick={() => setConfirm(null)}>
                {t('listingUpload.cancel')}
              </Button>
              <Button className="flex-1" onClick={runConfirmed}>
                {t('listingUpload.confirm')}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
