import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { Loader2, Package, Plus, RefreshCw, Search, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { describeRequestError } from '@/lib/apiBase'
import { useTranslation } from '@/lib/i18n/I18nContext'
import {
  PLATFORM_BADGE,
  PLATFORM_NAME,
  isListed,
  isReadOnlyStore,
  loadProductStores,
  productSummary,
  productsPost,
} from '@/lib/productsApi'

// Products: one store's products, read LIVE from the shop (Shopee, Lazada or
// TikTok), so what shows here is what buyers see. Tap a product to see and
// edit it, or to copy it to other stores; "Add" makes a new one.

const STORE_KEY = 'mystorehub-products-store'
const FILTERS = ['all', 'listed', 'hidden', 'outOfStock', 'lowStock']
const LOW_STOCK = 10

function money(n) {
  return n == null ? '–' : `RM${n.toFixed(2)}`
}

function ProductRow({ product, onClick }) {
  const { t } = useTranslation()
  const s = productSummary(product)
  const listed = isListed(product.status)
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full gap-3 rounded-xl border border-[#ECECEC] bg-white p-3 text-left shadow-sm active:scale-[0.99]"
    >
      {product.image ? (
        <img src={product.image} alt="" loading="lazy" className="h-16 w-16 shrink-0 rounded-lg object-cover" />
      ) : (
        <span className="flex h-16 w-16 shrink-0 items-center justify-center rounded-lg bg-[#F3F4F6]">
          <Package className="h-5 w-5 text-gray-400" />
        </span>
      )}
      <div className="min-w-0 flex-1">
        <p className="line-clamp-2 text-sm font-medium text-[#1F2937]">{product.title || t('productsHub.untitled')}</p>
        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
          <span
            className={cn(
              'rounded-full px-2 py-0.5 font-medium',
              listed ? 'bg-emerald-100 text-emerald-700' : 'bg-gray-100 text-gray-600'
            )}
          >
            {listed ? t('productsHub.listed') : product.status || t('productsHub.hidden')}
          </span>
          {s.variants > 1 && <span className="text-[#6B7280]">{t('productsHub.variantCount', { count: s.variants })}</span>}
        </div>
        <div className="mt-1 flex items-center justify-between text-xs">
          <span className="font-semibold text-[#1F2937]">
            {s.min != null && s.max != null && s.max > s.min ? `${money(s.min)} – ${money(s.max)}` : money(s.min)}
          </span>
          <span className={cn('font-medium', s.stock <= 0 ? 'text-red-600' : s.stock <= LOW_STOCK ? 'text-amber-700' : 'text-[#374151]')}>
            {s.stock <= 0 ? t('productsHub.outOfStock') : t('productsHub.inStock', { count: s.stock })}
          </span>
        </div>
      </div>
    </button>
  )
}

export default function Products() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [stores, setStores] = useState([])
  const [storesError, setStoresError] = useState(null)
  const [storeId, setStoreId] = useState(() => localStorage.getItem(STORE_KEY) || '')
  const [filter, setFilter] = useState('all')
  const [search, setSearch] = useState('')

  useEffect(() => {
    loadProductStores()
      .then((list) => {
        setStores(list)
        setStoreId((cur) => (list.some((s) => s.id === cur) ? cur : (list.find((s) => !isReadOnlyStore(s)) ?? list[0])?.id ?? ''))
      })
      .catch((err) => setStoresError(err.message))
  }, [])

  useEffect(() => {
    if (storeId) localStorage.setItem(STORE_KEY, storeId)
  }, [storeId])

  const store = stores.find((s) => s.id === storeId)
  const readOnly = isReadOnlyStore(store)

  const query = useQuery({
    queryKey: ['store-products', storeId],
    queryFn: () => productsPost({ store_id: storeId, with_unlisted: true }),
    enabled: Boolean(storeId) && !readOnly,
    staleTime: 5 * 60_000,
    gcTime: 60 * 60_000,
    retry: false,
  })

  const products = query.data?.products ?? []
  const q = search.trim().toLowerCase()
  const shown = products.filter((p) => {
    const s = productSummary(p)
    if (filter === 'listed' && !isListed(p.status)) return false
    if (filter === 'hidden' && isListed(p.status)) return false
    if (filter === 'outOfStock' && s.stock > 0) return false
    if (filter === 'lowStock' && !(s.stock > 0 && s.stock <= LOW_STOCK)) return false
    if (!q) return true
    if ((p.title ?? '').toLowerCase().includes(q)) return true
    if (String(p.id).includes(q)) return true
    return (p.variants ?? []).some((v) => (v.sku ?? '').toLowerCase().includes(q))
  })

  return (
    <div className="pb-24">
      <div className="sticky top-0 z-10 bg-[#FAF9F6] px-4 pt-4 pb-1">
        <div className="flex items-center justify-between gap-2">
          <h1 className="text-xl font-bold text-[#1F2937]">{t('productsHub.title')}</h1>
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => query.refetch()}
              disabled={!storeId || query.isFetching || readOnly}
              aria-label={t('productsHub.refresh')}
            >
              {query.isFetching ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            </Button>
            <Button size="sm" className="gap-1 bg-[#2563EB] text-white hover:bg-[#2563EB]/90" onClick={() => navigate('/products/new')}>
              <Plus className="h-4 w-4" /> {t('productsHub.add')}
            </Button>
          </div>
        </div>

        <div className="mt-3 flex gap-2 overflow-x-auto pb-1">
          {stores.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => setStoreId(s.id)}
              className={cn(
                'shrink-0 rounded-full border px-3 py-1 text-xs font-medium',
                s.id === storeId ? 'border-[#2563EB] bg-[#2563EB]/10 text-[#1D4ED8]' : 'border-[#E5E7EB] bg-white text-[#6B7280]'
              )}
            >
              <span className={cn('mr-1 rounded px-1 text-[10px]', PLATFORM_BADGE[s.platform])}>{PLATFORM_NAME[s.platform]}</span>
              {s.shop_name}
            </button>
          ))}
        </div>

        <div className="mt-1 flex gap-2 overflow-x-auto pb-1">
          {FILTERS.map((f) => (
            <button
              key={f}
              type="button"
              onClick={() => setFilter(f)}
              className={cn(
                'shrink-0 rounded-full px-3 py-1 text-xs font-medium',
                filter === f ? 'bg-gray-200 text-[#1F2937]' : 'bg-[#F3F4F6] text-[#6B7280]'
              )}
            >
              {t(`productsHub.filters.${f}`)}
            </button>
          ))}
        </div>

        <div className="relative mt-1">
          <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-gray-400" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('productsHub.searchPlaceholder')}
            className="h-10 rounded-xl border-[#E5E7EB] !bg-white pr-9 pl-9"
          />
          {search && (
            <button type="button" onClick={() => setSearch('')} className="absolute top-1/2 right-3 -translate-y-1/2 text-gray-400" aria-label={t('productsHub.clearSearch')}>
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-2 px-4 pt-2">
        {storesError && <p className="rounded-lg bg-red-50 p-3 text-xs text-red-700">{storesError}</p>}
        {readOnly && <p className="rounded-lg bg-amber-50 p-3 text-xs text-amber-800">{t('productsHub.readOnlyStore')}</p>}
        {query.data && (
          <p className="text-[11px] text-[#6B7280]">
            {t('productsHub.countLine', { shown: shown.length, total: products.length })}
            {query.data.partial ? ` · ${t('productsHub.partial')}` : ''}
          </p>
        )}
        {query.isError && (
          <p className="rounded-lg bg-red-50 p-3 text-xs text-red-700">
            {query.error?.loginRequired ? t('listingCheck.loginRequired') : describeRequestError(t, query.error, t('productsHub.loadError'))}
          </p>
        )}
        {query.isLoading &&
          Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="flex gap-3 rounded-xl border border-[#ECECEC] bg-white p-3">
              <Skeleton className="h-16 w-16 rounded-lg bg-gray-200" />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-4 w-3/4 bg-gray-200" />
                <Skeleton className="h-3 w-1/3 bg-gray-200" />
                <Skeleton className="h-3 w-full bg-gray-200" />
              </div>
            </div>
          ))}
        {query.isLoading && <p className="text-center text-[11px] text-[#6B7280]">{t('productsHub.loadingLive')}</p>}
        {query.data && shown.length === 0 && <p className="py-10 text-center text-sm text-[#6B7280]">{t('productsHub.noMatches')}</p>}
        {shown.map((p) => (
          <ProductRow key={p.id} product={p} onClick={() => navigate(`/products/${storeId}/${p.id}`)} />
        ))}
      </div>
    </div>
  )
}
