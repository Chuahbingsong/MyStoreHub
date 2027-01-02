import { useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { ArrowLeft, CheckCircle2, ImagePlus, Loader2, Plus, Trash2, Upload, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { describeRequestError } from '@/lib/apiBase'
import { useTranslation } from '@/lib/i18n/I18nContext'
import { prefillAttributes } from '@/lib/listingPrefill'
import { similarity } from '@/lib/listingCompare'
import {
  PLATFORM_BADGE,
  PLATFORM_NAME,
  combineTiers,
  compressImage,
  isReadOnlyStore,
  loadProductStores,
  productsPost,
} from '@/lib/productsApi'

// Add a new product, or copy one to other stores (/products/new and
// /products/copy?from=<store>&id=<product>). The product's own details are
// shared; each store picked gets its own category, required fields and price
// change. Nothing is created until the seller presses Create and confirms.
//   Shopee: created live, or hidden if "Show to buyers now" is off.
//   Lazada: created and sent to Lazada's own review.
//   TikTok: saved as a draft, published in TikTok Seller Center or from the
//           product's page here.

const inputCls = 'mt-0.5 w-full rounded-md border border-[#E5E7EB] bg-white px-2 py-1.5 text-sm disabled:bg-[#F9FAFB]'
const MAX_PHOTOS = 9

function Field({ label, children, className }) {
  return (
    <label className={cn('block', className)}>
      <span className="block text-[11px] font-medium text-[#6B7280]">{label}</span>
      {children}
    </label>
  )
}

const emptyVariant = (options = []) => ({ options, price: '', stock: '', sku: '', image: null })

function draftFromDetail(d) {
  return {
    itemId: d.id,
    title: d.title,
    description: d.description,
    images: d.images.map((url) => ({ url })),
    tiers: d.tiers,
    variants: d.variants.map((v) => ({
      options: v.options,
      price: v.price != null ? String(v.price) : '',
      stock: String(v.stock ?? 0),
      sku: v.sku ?? '',
      image: v.image,
    })),
    weightKg: d.weightKg || 0.5,
    lengthCm: d.lengthCm || 10,
    widthCm: d.widthCm || 10,
    heightCm: d.heightCm || 10,
  }
}

const blankDraft = () => ({
  itemId: '',
  title: '',
  description: '',
  images: [],
  tiers: [],
  variants: [emptyVariant()],
  weightKg: 0.5,
  lengthCm: 10,
  widthCm: 10,
  heightCm: 10,
})

function TierEditor({ tiers, onChange, t }) {
  const [texts, setTexts] = useState(() => tiers.map((x) => x.options.join(', ')))
  const update = (i, patch) => onChange(tiers.map((x, j) => (j === i ? { ...x, ...patch } : x)))
  return (
    <div className="space-y-2">
      {tiers.map((tier, i) => (
        <div key={i} className="rounded-lg bg-[#F9FAFB] p-2">
          <div className="flex items-end gap-2">
            <Field label={t('productsHub.tierName')} className="w-1/3">
              <input className={inputCls} value={tier.name} placeholder={i === 0 ? 'Colour' : 'Size'} onChange={(e) => update(i, { name: e.target.value })} />
            </Field>
            <Field label={t('productsHub.tierOptions')} className="flex-1">
              <input
                className={inputCls}
                value={texts[i] ?? ''}
                placeholder="Red, Blue, Green"
                onChange={(e) => {
                  const v = e.target.value
                  setTexts((cur) => cur.map((x, j) => (j === i ? v : x)))
                  update(i, { options: [...new Set(v.split(',').map((s) => s.trim()).filter(Boolean))] })
                }}
              />
            </Field>
            <button
              type="button"
              className="pb-2 text-[#9CA3AF]"
              aria-label={t('productsHub.remove')}
              onClick={() => {
                setTexts((cur) => cur.filter((_, j) => j !== i))
                onChange(tiers.filter((_, j) => j !== i))
              }}
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </div>
        </div>
      ))}
      {tiers.length < 2 && (
        <Button
          size="sm"
          variant="outline"
          className="gap-1"
          onClick={() => {
            setTexts((cur) => [...cur, ''])
            onChange([...tiers, { name: tiers.length === 0 ? 'Colour' : 'Size', options: [] }])
          }}
        >
          <Plus className="h-4 w-4" /> {t('productsHub.addTier')}
        </Button>
      )}
    </div>
  )
}

function TargetCard({ store, target, draft, onChange, onCategory, onSearch, onCreate, onOpen, t }) {
  const [searchText, setSearchText] = useState('')
  const set = (patch) => onChange({ ...target, ...patch })
  const setAttr = (name, value) => set({ attributes: { ...(target.attributes ?? {}), [name]: value } })
  const choices = target.choices ?? []
  const missing = (target.required ?? []).filter((r) => !target.attributes?.[r.name])
  const done = Boolean(target.result)

  return (
    <div className={cn('space-y-2 rounded-xl border bg-white p-3', done ? 'border-emerald-300' : target.error ? 'border-red-300' : 'border-[#ECECEC]')}>
      <p className="flex items-center gap-1.5 text-sm font-semibold text-[#1F2937]">
        <span className={cn('rounded px-1 text-[10px]', PLATFORM_BADGE[store.platform])}>{PLATFORM_NAME[store.platform]}</span>
        {store.shop_name}
      </p>
      {target.loading && (
        <p className="flex items-center gap-1 text-xs text-[#6B7280]">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t('productsHub.findingCategory')}
        </p>
      )}

      <Field label={t('productsHub.category')}>
        <select
          className={inputCls}
          value={target.categoryId ?? ''}
          disabled={done}
          onChange={(e) => e.target.value && onCategory(e.target.value)}
        >
          <option value="">{t('listingUpload.choose')}</option>
          {target.categoryId && !choices.some((c) => c.id === target.categoryId) && (
            <option value={target.categoryId}>{target.categoryLabel || target.categoryId}</option>
          )}
          {choices.map((c) => (
            <option key={c.id} value={c.id}>
              {c.label}
            </option>
          ))}
        </select>
      </Field>
      {store.platform === 'shopee' && !done && (
        <div>
          <div className="flex gap-1.5">
            <input className={inputCls} placeholder={t('productsHub.searchCategory')} value={searchText} onChange={(e) => setSearchText(e.target.value)} />
            <Button size="sm" variant="outline" className="mt-0.5" disabled={searchText.trim().length < 2} onClick={() => onSearch(searchText)}>
              {t('productsHub.find')}
            </Button>
          </div>
          {(target.searchResults ?? []).length > 0 && (
            <div className="mt-1 max-h-40 overflow-y-auto rounded-md border border-[#E5E7EB]">
              {target.searchResults.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className="block w-full border-b border-[#F3F4F6] px-2 py-1.5 text-left text-xs"
                  onClick={() => {
                    set({ searchResults: [], categoryLabel: c.path })
                    onCategory(c.id, c.path)
                  }}
                >
                  {c.path}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {target.fieldsLoading && <p className="text-[11px] text-[#6B7280]">{t('listingUpload.loadingFields')}</p>}

      {(target.required ?? []).map((r) => (
        <Field key={r.name} label={`${r.label} *`}>
          {r.options.length ? (
            <>
              <select className={inputCls} value={r.options.includes(target.attributes?.[r.name]) ? target.attributes[r.name] : target.attributes?.[r.name] ? '__own' : ''} onChange={(e) => setAttr(r.name, e.target.value === '__own' ? ' ' : e.target.value)} disabled={done}>
                <option value="">{t('listingUpload.choose')}</option>
                {r.options.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
                {r.custom && <option value="__own">{t('productsHub.typeOwn')}</option>}
              </select>
              {r.custom && target.attributes?.[r.name] && !r.options.includes(target.attributes[r.name]) && (
                <input className={inputCls} value={target.attributes[r.name].trim()} onChange={(e) => setAttr(r.name, e.target.value)} disabled={done} />
              )}
            </>
          ) : (
            <input className={inputCls} value={target.attributes?.[r.name] ?? ''} onChange={(e) => setAttr(r.name, e.target.value)} disabled={done} />
          )}
        </Field>
      ))}

      <div className="grid grid-cols-2 gap-2">
        <Field label={t('productsHub.priceAdjust')}>
          <input type="number" className={inputCls} value={target.priceAdjustPct ?? 0} onChange={(e) => set({ priceAdjustPct: e.target.value })} disabled={done} />
        </Field>
        {store.platform === 'shopee' && (
          <label className="flex items-end gap-2 pb-1.5 text-xs">
            <input type="checkbox" className="h-4 w-4" checked={target.listNow !== false} onChange={(e) => set({ listNow: e.target.checked })} disabled={done} />
            {t('productsHub.showToBuyersNow')}
          </label>
        )}
      </div>
      <p className="text-[11px] text-[#6B7280]">{t(`productsHub.createNote.${store.platform}`)}</p>

      {target.error && <p className="rounded-md bg-red-50 px-2 py-1.5 text-xs text-red-700">{target.error}</p>}
      {done ? (
        <p className="flex flex-wrap items-center gap-1 text-xs text-emerald-700">
          <CheckCircle2 className="h-4 w-4" />
          {t(`productsHub.created.${store.platform}`, { id: target.result.productId })}
          {target.result.productId && (
            <button type="button" className="underline" onClick={() => onOpen(target.result.productId)}>
              {t('productsHub.openIt')}
            </button>
          )}
        </p>
      ) : (
        <Button
          size="sm"
          className="w-full gap-1.5"
          disabled={target.creating || !target.categoryId || target.fieldsLoading || missing.length > 0 || !draft.title.trim()}
          onClick={onCreate}
        >
          {target.creating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
          {target.creating
            ? t('productsHub.creating')
            : missing.length
              ? t('listingUpload.fillRequired', { count: missing.length })
              : t('productsHub.createIn', { name: store.shop_name })}
        </Button>
      )}
    </div>
  )
}

export default function ProductCreate() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [params] = useSearchParams()
  const fromId = params.get('from')
  const sourceProductId = params.get('id')
  const copying = Boolean(fromId && sourceProductId)

  const [stores, setStores] = useState([])
  const [draft, setDraft] = useState(blankDraft)
  const [loadingSource, setLoadingSource] = useState(copying)
  const [sourceError, setSourceError] = useState(null)
  const [targets, setTargets] = useState({}) // storeId -> per-store state
  const [confirm, setConfirm] = useState(null) // store ids
  const [bulk, setBulk] = useState({ price: '', stock: '' })
  const fileRef = useRef(null)
  const targetsRef = useRef(targets)
  useEffect(() => {
    targetsRef.current = targets
  }, [targets])

  useEffect(() => {
    loadProductStores()
      .then(setStores)
      .catch((err) => setSourceError(err.message))
  }, [])

  useEffect(() => {
    if (!copying) return
    productsPost({ op: 'detail', store_id: fromId, product_id: sourceProductId })
      .then(({ product }) => setDraft(draftFromDetail(product)))
      .catch((err) => setSourceError(err.loginRequired ? t('listingCheck.loginRequired') : describeRequestError(t, err, t('productsHub.loadError'))))
      .finally(() => setLoadingSource(false))
  }, [copying, fromId, sourceProductId, t])

  const source = stores.find((s) => s.id === fromId)
  const pickable = stores.filter((s) => s.id !== fromId && !isReadOnlyStore(s))
  const picked = pickable.filter((s) => targets[s.id])

  const setTarget = (id, patch) => setTargets((cur) => (cur[id] ? { ...cur, [id]: { ...cur[id], ...(typeof patch === 'function' ? patch(cur[id]) : patch) } } : cur))

  // The target store's own listings give "same category as <listing>" choices.
  const storeListings = (storeId) =>
    queryClient.fetchQuery({
      queryKey: ['store-products', storeId],
      queryFn: () => productsPost({ store_id: storeId, with_unlisted: true }),
      staleTime: 5 * 60_000,
    })

  const choicesFor = (title, category, listings) => {
    const seen = new Map()
    if (category?.id) seen.set(category.id, { id: category.id, label: `${t('listingUpload.suggested')}: ${category.path || category.name || category.id}`, score: 2 })
    for (const p of listings ?? []) {
      if (!p.categoryId) continue
      const score = similarity(title ?? '', p.title)
      const cur = seen.get(p.categoryId)
      if (!cur || (cur.score < 2 && score > cur.score)) {
        const name = p.categoryName ? p.categoryName.split(' > ').slice(-1)[0] : null
        seen.set(p.categoryId, { id: p.categoryId, label: `${name ? `${name} · ` : ''}${t('listingUpload.sameAs', { title: p.title.slice(0, 45) })}`, score })
      }
    }
    return [...seen.values()].sort((a, b) => b.score - a.score).slice(0, 15)
  }

  const loadFields = async (storeId, categoryId, label) => {
    setTarget(storeId, { categoryId, categoryLabel: label ?? null, fieldsLoading: true })
    try {
      const { required } = await productsPost({ op: 'category_fields', store_id: storeId, category_id: categoryId })
      setTarget(storeId, (cur) => ({
        fieldsLoading: false,
        required,
        attributes: { ...prefillAttributes(required, draft.title), ...(cur.keepAttributes ?? {}) },
        skuAttributes: required.filter((r) => r.level === 'sku').map((r) => r.name),
      }))
    } catch (err) {
      setTarget(storeId, { fieldsLoading: false, error: describeRequestError(t, err, t('productsHub.fieldsError')) })
    }
  }

  const suggest = async (storeId) => {
    const title = draft.title.trim()
    if (!title) return
    setTarget(storeId, { loading: true, error: null })
    try {
      const [{ category, required }, listings] = await Promise.all([
        productsPost({ op: 'suggest', store_id: storeId, title }),
        storeListings(storeId)
          .then((d) => d.products)
          .catch(() => []),
      ])
      const choices = choicesFor(title, category, listings)
      const pick = category?.id ?? (choices[0]?.score >= 0.35 ? choices[0].id : '')
      setTarget(storeId, {
        loading: false,
        suggestedFor: title,
        choices,
        categoryId: pick,
        required: category?.id ? required : [],
        attributes: category?.id ? prefillAttributes(required, title) : {},
        skuAttributes: (required ?? []).filter((r) => r.level === 'sku').map((r) => r.name),
      })
      if (!category?.id && pick) loadFields(storeId, pick)
    } catch (err) {
      setTarget(storeId, { loading: false, error: err.loginRequired ? t('listingCheck.loginRequired') : describeRequestError(t, err, t('productsHub.fieldsError')) })
    }
  }

  const toggleTarget = (storeId) => {
    if (targets[storeId]) {
      setTargets((cur) => {
        const next = { ...cur }
        delete next[storeId]
        return next
      })
      return
    }
    setTargets((cur) => ({ ...cur, [storeId]: { priceAdjustPct: 0, listNow: true } }))
    if (draft.title.trim()) setTimeout(() => suggest(storeId), 0)
  }

  // After the title is typed (new product) or the source is read (copy), find
  // categories for stores that don't have one yet.
  const refreshSuggestions = () => {
    for (const s of picked) {
      const cur = targetsRef.current[s.id]
      if (cur && !cur.result && !cur.loading && cur.suggestedFor !== draft.title.trim()) suggest(s.id)
    }
  }
  useEffect(() => {
    if (copying && !loadingSource) refreshSuggestions()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadingSource])

  const searchCategories = async (storeId, query) => {
    try {
      const { categories } = await productsPost({ op: 'search_categories', store_id: storeId, query })
      setTarget(storeId, { searchResults: categories })
      if (!categories.length) toast(t('productsHub.noCategories'))
    } catch (err) {
      toast.error(describeRequestError(t, err, t('productsHub.fieldsError')))
    }
  }

  // New product: rebuild the variant list when the variation types change,
  // keeping what was typed for combinations that still exist.
  const setTiers = (tiers) => {
    setDraft((d) => {
      const clean = tiers.map((x) => ({ name: x.name.trim() || 'Variation', options: x.options }))
      const combos = combineTiers(clean)
      const old = new Map(d.variants.map((v) => [v.options.join('\u0001'), v]))
      const used = clean.filter((x) => x.options.length)
      return {
        ...d,
        tiers: used.length ? clean.filter((x) => x.options.length) : [],
        _tierInputs: tiers,
        variants: combos.map((o) => old.get(o.join('\u0001')) ?? { ...emptyVariant(o), price: d.variants[0]?.price ?? '', stock: d.variants[0]?.stock ?? '' }),
      }
    })
  }

  const setVariant = (i, patch) => setDraft((d) => ({ ...d, variants: d.variants.map((v, j) => (j === i ? { ...v, ...patch } : v)) }))
  const applyBulk = () =>
    setDraft((d) => ({
      ...d,
      variants: d.variants.map((v) => ({ ...v, ...(bulk.price !== '' ? { price: bulk.price } : {}), ...(bulk.stock !== '' ? { stock: bulk.stock } : {}) })),
    }))

  const addPhotos = async (files) => {
    const room = MAX_PHOTOS - draft.images.length
    const list = [...files].slice(0, room)
    for (const file of list) {
      try {
        const { dataUrl, width, height } = await compressImage(file)
        if (Math.min(width, height) < 330) toast(t('productsHub.smallPhoto'))
        setDraft((d) => ({ ...d, images: [...d.images, { dataUrl }] }))
      } catch (err) {
        toast.error(err.message)
      }
    }
  }

  // Photos from the phone are put on one store's image host first (a Shopee
  // store if one is picked), and that link is used for every store.
  const ensurePhotoUrls = async (storeId) => {
    const pending = draft.images.filter((x) => !x.url)
    if (!pending.length) return draft.images.map((x) => x.url)
    const host = picked.find((s) => s.platform === 'shopee') ?? stores.find((s) => s.id === storeId)
    const urls = []
    const next = []
    for (const img of draft.images) {
      if (img.url) {
        urls.push(img.url)
        next.push(img)
        continue
      }
      const { url } = await productsPost({ op: 'photo', store_id: host.id, data: img.dataUrl, type: 'image/jpeg' })
      urls.push(url)
      next.push({ url })
    }
    setDraft((d) => ({ ...d, images: next }))
    return urls
  }

  const validDraft = () => {
    if (!draft.title.trim()) return t('productsHub.needTitle')
    if (!draft.images.length) return t('productsHub.needPhoto')
    if (draft.variants.some((v) => !(Number(v.price) > 0))) return t('productsHub.needPrices')
    if (draft.variants.some((v) => v.stock === '' || !(Number(v.stock) >= 0))) return t('productsHub.needStock')
    return null
  }

  const createOne = async (storeId) => {
    const target = targetsRef.current[storeId]
    if (!target || target.result) return
    setTarget(storeId, { creating: true, error: null })
    try {
      const images = await ensurePhotoUrls(storeId)
      const body = {
        itemId: draft.itemId,
        title: draft.title.trim(),
        description: draft.description,
        images,
        tiers: draft.tiers,
        variants: draft.variants.map((v) => ({
          options: v.options,
          price: Number(v.price),
          stock: Math.max(0, Math.floor(Number(v.stock) || 0)),
          sku: v.sku?.trim() || null,
          image: v.image ?? null,
        })),
        weightKg: Number(draft.weightKg) || 0.5,
        lengthCm: Number(draft.lengthCm) || 10,
        widthCm: Number(draft.widthCm) || 10,
        heightCm: Number(draft.heightCm) || 10,
        categoryId: target.categoryId,
        required: target.required ?? [],
        attributes: Object.fromEntries(Object.entries(target.attributes ?? {}).map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v])),
        skuAttributes: target.skuAttributes ?? [],
        priceAdjustPct: Number(target.priceAdjustPct) || 0,
        stockMode: 'same',
        listNow: target.listNow !== false,
      }
      const { result } = await productsPost({ op: 'upload', store_id: storeId, draft: body })
      setTarget(storeId, { creating: false, result })
      queryClient.invalidateQueries({ queryKey: ['store-products', storeId] })
      toast.success(t('productsHub.createdToast', { name: stores.find((s) => s.id === storeId)?.shop_name ?? '' }))
    } catch (err) {
      setTarget(storeId, { creating: false, error: describeRequestError(t, err, t('productsHub.createError')) })
      toast.error(t('productsHub.createFailedToast', { name: stores.find((s) => s.id === storeId)?.shop_name ?? '' }))
    }
  }

  const askCreate = (ids) => {
    const problem = validDraft()
    if (problem) {
      toast.error(problem)
      return
    }
    setConfirm(ids)
  }

  const runConfirmed = async () => {
    const ids = confirm ?? []
    setConfirm(null)
    for (const id of ids) await createOne(id)
  }

  const ready = picked.filter((s) => {
    const x = targets[s.id]
    return x && !x.result && !x.creating && x.categoryId && !x.fieldsLoading && !(x.required ?? []).some((r) => !x.attributes?.[r.name])
  })

  const sharedLocked = picked.some((s) => targets[s.id]?.result)

  return (
    <div className="pb-28">
      <header className="sticky top-0 z-10 flex items-center gap-2 border-b border-[#E8E6E1] bg-[#FAF9F6] px-4 py-3">
        <button type="button" onClick={() => navigate(copying ? `/products/${fromId}/${sourceProductId}` : '/products')} aria-label={t('productsHub.back')}>
          <ArrowLeft className="h-5 w-5 text-[#6B7280]" />
        </button>
        <div className="min-w-0">
          <h1 className="truncate text-base font-bold text-[#1F2937]">{copying ? t('productsHub.copyHeading') : t('productsHub.newHeading')}</h1>
          {copying && source && <p className="text-[11px] text-[#6B7280]">{t('productsHub.copyFrom', { name: source.shop_name })}</p>}
        </div>
      </header>

      {sourceError && <p className="m-4 rounded-lg bg-red-50 p-3 text-xs text-red-700">{sourceError}</p>}
      {loadingSource ? (
        <div className="flex items-center justify-center gap-2 py-16 text-sm text-[#6B7280]">
          <Loader2 className="h-4 w-4 animate-spin" /> {t('productsHub.loadingProduct')}
        </div>
      ) : (
        <div className="space-y-4 px-4 pt-3">
          <section className="rounded-xl border border-[#ECECEC] bg-white p-3">
            <p className="text-sm font-semibold text-[#1F2937]">{t('productsHub.stepStores')}</p>
            <div className="mt-2 flex flex-wrap gap-2">
              {pickable.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => toggleTarget(s.id)}
                  disabled={Boolean(targets[s.id]?.result || targets[s.id]?.creating)}
                  className={cn(
                    'rounded-full border px-3 py-1 text-xs font-medium',
                    targets[s.id] ? 'border-[#2563EB] bg-[#2563EB]/10 text-[#1D4ED8]' : 'border-[#E5E7EB] bg-white text-[#6B7280]'
                  )}
                >
                  <span className={cn('mr-1 rounded px-1 text-[10px]', PLATFORM_BADGE[s.platform])}>{PLATFORM_NAME[s.platform]}</span>
                  {s.shop_name}
                </button>
              ))}
            </div>
          </section>

          <section className="space-y-3 rounded-xl border border-[#ECECEC] bg-white p-3">
            <p className="text-sm font-semibold text-[#1F2937]">{t('productsHub.stepDetails')}</p>
            <div>
              <span className="block text-[11px] font-medium text-[#6B7280]">{t('productsHub.photos', { count: draft.images.length, max: MAX_PHOTOS })}</span>
              <div className="mt-1 flex gap-2 overflow-x-auto pb-1">
                {draft.images.map((img, i) => (
                  <div key={img.url ?? i} className="relative shrink-0">
                    <img src={img.url ?? img.dataUrl} alt="" className="h-20 w-20 rounded-lg object-cover" />
                    {i === 0 && <span className="absolute bottom-0 left-0 rounded-tr bg-black/60 px-1 text-[9px] text-white">{t('productsHub.cover')}</span>}
                    {!sharedLocked && (
                      <button
                        type="button"
                        className="absolute -top-1 -right-1 rounded-full bg-white p-0.5 shadow"
                        aria-label={t('productsHub.remove')}
                        onClick={() => setDraft((d) => ({ ...d, images: d.images.filter((_, j) => j !== i) }))}
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                ))}
                {draft.images.length < MAX_PHOTOS && !sharedLocked && (
                  <button
                    type="button"
                    onClick={() => fileRef.current?.click()}
                    className="flex h-20 w-20 shrink-0 flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-[#D1D5DB] text-[11px] text-[#6B7280]"
                  >
                    <ImagePlus className="h-5 w-5" /> {t('productsHub.addPhoto')}
                  </button>
                )}
              </div>
              <input
                ref={fileRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                multiple
                className="hidden"
                onChange={(e) => {
                  addPhotos(e.target.files)
                  e.target.value = ''
                }}
              />
            </div>

            <Field label={t('productsHub.titleField')}>
              <textarea
                className={inputCls}
                rows={2}
                value={draft.title}
                disabled={sharedLocked}
                onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))}
                onBlur={refreshSuggestions}
              />
            </Field>
            <Field label={t('productsHub.descriptionField')}>
              <textarea className={inputCls} rows={5} value={draft.description} disabled={sharedLocked} onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))} />
            </Field>
            <div className="grid grid-cols-4 gap-1.5">
              {[
                ['weightKg', 'kg'],
                ['lengthCm', 'L cm'],
                ['widthCm', 'W cm'],
                ['heightCm', 'H cm'],
              ].map(([k, label]) => (
                <Field key={k} label={label}>
                  <input type="number" step="0.01" className={inputCls} value={draft[k]} disabled={sharedLocked} onChange={(e) => setDraft((d) => ({ ...d, [k]: e.target.value }))} />
                </Field>
              ))}
            </div>
          </section>

          <section className="space-y-2 rounded-xl border border-[#ECECEC] bg-white p-3">
            <p className="text-sm font-semibold text-[#1F2937]">{t('productsHub.stepVariants', { count: draft.variants.length })}</p>
            {!copying && !sharedLocked && <TierEditor tiers={draft._tierInputs ?? draft.tiers} onChange={setTiers} t={t} />}
            {copying && draft.tiers.length > 0 && <p className="text-[11px] text-[#6B7280]">{draft.tiers.map((x) => `${x.name}: ${x.options.join(', ')}`).join(' · ')}</p>}
            {draft.variants.length > 1 && !sharedLocked && (
              <div className="flex items-end gap-2">
                <Field label={t('productsHub.allPrices')}>
                  <input type="number" inputMode="decimal" className={inputCls} value={bulk.price} onChange={(e) => setBulk((b) => ({ ...b, price: e.target.value }))} />
                </Field>
                <Field label={t('productsHub.allStock')}>
                  <input type="number" inputMode="numeric" className={inputCls} value={bulk.stock} onChange={(e) => setBulk((b) => ({ ...b, stock: e.target.value }))} />
                </Field>
                <Button size="sm" variant="outline" onClick={applyBulk} disabled={bulk.price === '' && bulk.stock === ''}>
                  {t('productsHub.apply')}
                </Button>
              </div>
            )}
            <div className="divide-y divide-[#F3F4F6]">
              {draft.variants.map((v, i) => (
                <div key={v.options.join('/') || i} className="py-2">
                  <p className="text-xs font-medium text-[#1F2937]">{v.options.join(' / ') || t('productsHub.single')}</p>
                  <div className="mt-1 grid grid-cols-3 gap-1.5">
                    <Field label={t('productsHub.price')}>
                      <input type="number" inputMode="decimal" step="0.01" className={inputCls} value={v.price} disabled={sharedLocked} onChange={(e) => setVariant(i, { price: e.target.value })} />
                    </Field>
                    <Field label={t('productsHub.stock')}>
                      <input type="number" inputMode="numeric" className={inputCls} value={v.stock} disabled={sharedLocked} onChange={(e) => setVariant(i, { stock: e.target.value })} />
                    </Field>
                    <Field label={t('productsHub.sku')}>
                      <input className={inputCls} value={v.sku} disabled={sharedLocked} onChange={(e) => setVariant(i, { sku: e.target.value })} />
                    </Field>
                  </div>
                </div>
              ))}
            </div>
          </section>

          {picked.length === 0 ? (
            <p className="rounded-lg bg-[#F3F4F6] p-3 text-center text-xs text-[#6B7280]">{t('productsHub.pickStoresFirst')}</p>
          ) : (
            <section className="space-y-2">
              <p className="text-sm font-semibold text-[#1F2937]">{t('productsHub.stepPerStore')}</p>
              {!draft.title.trim() && <p className="text-xs text-[#6B7280]">{t('productsHub.typeTitleFirst')}</p>}
              {picked.map((s) => (
                <TargetCard
                  key={s.id}
                  store={s}
                  target={targets[s.id]}
                  draft={draft}
                  t={t}
                  onChange={(next) => setTargets((cur) => ({ ...cur, [s.id]: next }))}
                  onCategory={(id, label) => loadFields(s.id, id, label)}
                  onSearch={(q) => searchCategories(s.id, q)}
                  onCreate={() => askCreate([s.id])}
                  onOpen={(pid) => navigate(`/products/${s.id}/${pid}`)}
                />
              ))}
            </section>
          )}
        </div>
      )}

      {ready.length > 1 && (
        <div className="fixed inset-x-0 bottom-16 z-20 border-t border-[#ECECEC] bg-white px-4 py-3">
          <Button className="w-full gap-1.5 bg-[#2563EB] text-white hover:bg-[#2563EB]/90" onClick={() => askCreate(ready.map((s) => s.id))}>
            <Upload className="h-4 w-4" /> {t('productsHub.createInAll', { count: ready.length })}
          </Button>
        </div>
      )}

      {confirm && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-4 sm:items-center" role="dialog">
          <div className="w-full max-w-sm rounded-xl bg-white p-4">
            <p className="font-semibold text-[#1F2937]">{t('productsHub.confirmCreate', { count: confirm.length })}</p>
            <ul className="mt-2 space-y-1 text-xs text-[#374151]">
              {confirm.map((id) => {
                const s = stores.find((x) => x.id === id)
                const x = targets[id]
                const note = s.platform === 'shopee' ? (x?.listNow !== false ? t('productsHub.willShopeeLive') : t('productsHub.willShopeeHidden')) : t(`productsHub.will.${s.platform}`)
                return (
                  <li key={id}>
                    <b>{s.shop_name}</b>: {note}
                  </li>
                )
              })}
            </ul>
            <p className="mt-2 text-[11px] text-[#6B7280]">{t('productsHub.confirmCreateNote', { title: draft.title.trim().slice(0, 60), count: draft.variants.length })}</p>
            <div className="mt-3 flex gap-2">
              <Button variant="outline" className="flex-1" onClick={() => setConfirm(null)}>
                {t('productsHub.cancel')}
              </Button>
              <Button className="flex-1" onClick={runConfirmed}>
                {t('productsHub.createNow')}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
