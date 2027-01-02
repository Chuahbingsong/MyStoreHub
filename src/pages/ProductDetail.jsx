import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { ArrowLeft, Copy, ExternalLink, Loader2, Package, Save } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { describeRequestError } from '@/lib/apiBase'
import { useTranslation } from '@/lib/i18n/I18nContext'
import { PLATFORM_BADGE, PLATFORM_NAME, diffProduct, loadProductStores, productsPost } from '@/lib/productsApi'

// One product, read live from its shop. Title, description, each variant's
// price and stock, and whether buyers can see it can be changed here. Only the
// fields the seller changed are sent, after they confirm.

const inputCls = 'mt-0.5 w-full rounded-md border border-[#E5E7EB] bg-white px-2 py-1.5 text-sm'

function Field({ label, children, hint }) {
  return (
    <label className="block">
      <span className="block text-[11px] font-medium text-[#6B7280]">{label}</span>
      {children}
      {hint && <span className="mt-0.5 block text-[11px] text-[#9CA3AF]">{hint}</span>}
    </label>
  )
}

function formFrom(p) {
  return {
    title: p.title ?? '',
    description: p.description ?? '',
    listed: p.listed,
    variants: Object.fromEntries(
      p.variants.map((v) => [
        v.id,
        { price: v.price != null ? String(v.price) : '', salePrice: v.salePrice != null ? String(v.salePrice) : '', stock: String(v.stock ?? 0) },
      ])
    ),
  }
}

export default function ProductDetail() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { storeId, productId } = useParams()
  const [store, setStore] = useState(null)
  const [product, setProduct] = useState(null)
  const [form, setForm] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(true)
  const [confirm, setConfirm] = useState(null)
  const [saving, setSaving] = useState(false)
  const [results, setResults] = useState(null)
  const [bulk, setBulk] = useState({ price: '', stock: '' })

  const load = async () => {
    setLoading(true)
    setError(null)
    try {
      const { product: p } = await productsPost({ op: 'detail', store_id: storeId, product_id: productId })
      setProduct(p)
      setForm(formFrom(p))
    } catch (err) {
      setError(err.loginRequired ? t('listingCheck.loginRequired') : describeRequestError(t, err, t('productsHub.loadError')))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadProductStores()
      .then((list) => setStore(list.find((s) => s.id === storeId) ?? null))
      .catch(() => {})
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeId, productId])

  const changes = product && form ? diffProduct(product, form) : {}
  const changeCount = Object.keys(changes).length
  const setVariant = (id, patch) => setForm((f) => ({ ...f, variants: { ...f.variants, [id]: { ...f.variants[id], ...patch } } }))

  const applyBulk = () => {
    setForm((f) => ({
      ...f,
      variants: Object.fromEntries(
        Object.entries(f.variants).map(([id, v]) => [
          id,
          { ...v, ...(bulk.price !== '' ? { price: bulk.price } : {}), ...(bulk.stock !== '' ? { stock: bulk.stock } : {}) },
        ])
      ),
    }))
  }

  const save = async () => {
    setConfirm(null)
    setSaving(true)
    setResults(null)
    try {
      const { results: out } = await productsPost({ op: 'update', store_id: storeId, product_id: productId, changes })
      setResults(out)
      const failed = out.filter((r) => !r.ok)
      if (failed.length === 0) toast.success(t('productsHub.saved'))
      else toast.error(t('productsHub.savedSome', { count: failed.length }))
      queryClient.invalidateQueries({ queryKey: ['store-products', storeId] })
      await load()
    } catch (err) {
      toast.error(describeRequestError(t, err, t('productsHub.saveError')))
      setResults([{ part: 'all', ok: false, error: err.message }])
    } finally {
      setSaving(false)
    }
  }

  const platform = product?.platform ?? store?.platform

  return (
    <div className="pb-28">
      <header className="sticky top-0 z-10 flex items-center gap-2 border-b border-[#E8E6E1] bg-[#FAF9F6] px-4 py-3">
        <button type="button" onClick={() => navigate('/products')} aria-label={t('productsHub.back')}>
          <ArrowLeft className="h-5 w-5 text-[#6B7280]" />
        </button>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-base font-bold text-[#1F2937]">{product?.title || t('productsHub.productHeading')}</h1>
          {store && (
            <p className="text-[11px] text-[#6B7280]">
              <span className={cn('mr-1 rounded px-1', PLATFORM_BADGE[store.platform])}>{PLATFORM_NAME[store.platform]}</span>
              {store.shop_name} · {productId}
            </p>
          )}
        </div>
      </header>

      {loading && (
        <div className="flex items-center justify-center gap-2 py-16 text-sm text-[#6B7280]">
          <Loader2 className="h-4 w-4 animate-spin" /> {t('productsHub.loadingProduct')}
        </div>
      )}
      {error && <p className="m-4 rounded-lg bg-red-50 p-3 text-xs text-red-700">{error}</p>}

      {product && form && (
        <div className="space-y-4 px-4 pt-3">
          <div className="flex gap-2 overflow-x-auto pb-1">
            {product.images.map((src) => (
              <img key={src} src={src} alt="" className="h-24 w-24 shrink-0 rounded-lg object-cover" loading="lazy" />
            ))}
            {product.images.length === 0 && (
              <span className="flex h-24 w-24 items-center justify-center rounded-lg bg-[#F3F4F6]">
                <Package className="h-6 w-6 text-gray-400" />
              </span>
            )}
          </div>

          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              className="gap-1.5"
              onClick={() => navigate(`/products/copy?from=${storeId}&id=${productId}`)}
            >
              <Copy className="h-4 w-4" /> {t('productsHub.copyToStores')}
            </Button>
            {product.url && (
              <a href={product.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 rounded-md border border-[#E5E7EB] px-3 py-1.5 text-xs text-[#374151]">
                <ExternalLink className="h-3.5 w-3.5" /> {t('productsHub.openInShop')}
              </a>
            )}
          </div>

          <div className="space-y-3 rounded-xl border border-[#ECECEC] bg-white p-3">
            <div className="grid grid-cols-2 gap-2 text-[11px] text-[#6B7280]">
              <span>
                {t('productsHub.status')}: <b className="text-[#1F2937]">{product.status ?? '–'}</b>
              </span>
              <span className="truncate">
                {t('productsHub.category')}: <b className="text-[#1F2937]">{product.category?.name || product.category?.id || '–'}</b>
              </span>
              <span>
                {t('productsHub.brand')}: <b className="text-[#1F2937]">{product.brand || '–'}</b>
              </span>
              <span>
                {t('productsHub.weight')}: <b className="text-[#1F2937]">{product.weightKg != null ? `${product.weightKg} kg` : '–'}</b>
              </span>
            </div>

            {product.canToggleListed && (
              <label className="flex items-center justify-between rounded-lg bg-[#F9FAFB] px-3 py-2 text-sm">
                <span>
                  {t('productsHub.showToBuyers')}
                  {platform === 'tiktok' && product.status === 'DRAFT' && (
                    <span className="block text-[11px] text-[#6B7280]">{t('productsHub.tiktokDraftNote')}</span>
                  )}
                </span>
                <input type="checkbox" className="h-5 w-5" checked={form.listed} onChange={(e) => setForm((f) => ({ ...f, listed: e.target.checked }))} />
              </label>
            )}

            <Field label={t('productsHub.titleField')}>
              <textarea className={inputCls} rows={2} value={form.title} onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))} />
            </Field>
            <Field
              label={t('productsHub.descriptionField')}
              hint={platform === 'shopee' ? (product.descriptionExtended ? t('productsHub.descShopeeExtended') : null) : t('productsHub.descRichNote')}
            >
              <textarea className={inputCls} rows={6} value={form.description} onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} />
            </Field>
            {platform !== 'shopee' && <p className="text-[11px] text-amber-700">{t('productsHub.reviewNote')}</p>}
          </div>

          <div className="rounded-xl border border-[#ECECEC] bg-white p-3">
            <p className="text-sm font-semibold text-[#1F2937]">
              {t('productsHub.variantsHeading', { count: product.variants.length })}
              {product.tiers.length > 0 && <span className="font-normal text-[#6B7280]"> · {product.tiers.map((x) => x.name).join(' / ')}</span>}
            </p>
            {product.variants.length > 1 && (
              <div className="mt-2 flex items-end gap-2">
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
            <div className="mt-2 divide-y divide-[#F3F4F6]">
              {product.variants.map((v) => {
                const f = form.variants[v.id]
                return (
                  <div key={v.id} className="flex gap-2 py-2">
                    {v.image ? (
                      <img src={v.image} alt="" className="h-10 w-10 shrink-0 rounded object-cover" loading="lazy" />
                    ) : (
                      <span className="h-10 w-10 shrink-0 rounded bg-[#F3F4F6]" />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-medium text-[#1F2937]">{v.options.join(' / ') || t('productsHub.single')}</p>
                      <p className="truncate font-mono text-[10px] text-[#9CA3AF]">{v.sku || '–'}</p>
                      <div className={cn('mt-1 grid gap-1.5', product.hasSalePrice ? 'grid-cols-3' : 'grid-cols-2')}>
                        <Field label={t('productsHub.price')}>
                          <input type="number" inputMode="decimal" step="0.01" className={inputCls} value={f.price} onChange={(e) => setVariant(v.id, { price: e.target.value })} />
                        </Field>
                        {product.hasSalePrice && (
                          <Field label={t('productsHub.salePrice')}>
                            <input type="number" inputMode="decimal" step="0.01" className={inputCls} value={f.salePrice} onChange={(e) => setVariant(v.id, { salePrice: e.target.value })} />
                          </Field>
                        )}
                        <Field label={t('productsHub.stock')}>
                          <input type="number" inputMode="numeric" className={inputCls} value={f.stock} onChange={(e) => setVariant(v.id, { stock: e.target.value })} />
                        </Field>
                      </div>
                      {v.salePrice != null && !product.hasSalePrice && (
                        <p className="mt-0.5 text-[10px] text-[#6B7280]">{t('productsHub.discountNow', { price: v.salePrice.toFixed(2) })}</p>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>

          {results && (
            <div className="space-y-1 rounded-xl border border-[#ECECEC] bg-white p-3 text-xs">
              {results.map((r) => (
                <p key={r.part} className={r.ok ? 'text-emerald-700' : 'text-red-700'}>
                  {t(`productsHub.parts.${r.part}`)}: {r.ok ? t('productsHub.partOk') : r.error}
                </p>
              ))}
            </div>
          )}
        </div>
      )}

      {product && (
        <div className="fixed inset-x-0 bottom-16 z-20 border-t border-[#ECECEC] bg-white px-4 py-3">
          <Button className="w-full gap-1.5 bg-[#2563EB] text-white hover:bg-[#2563EB]/90" disabled={!changeCount || saving} onClick={() => setConfirm(changes)}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            {changeCount ? t('productsHub.saveToShop', { name: store?.shop_name ?? '' }) : t('productsHub.noChanges')}
          </Button>
        </div>
      )}

      {confirm && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-4 sm:items-center" role="dialog">
          <div className="w-full max-w-sm rounded-xl bg-white p-4">
            <p className="font-semibold text-[#1F2937]">{t('productsHub.confirmSave', { name: store?.shop_name ?? '' })}</p>
            <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs text-[#374151]">
              {confirm.title !== undefined && <li>{t('productsHub.changeTitle')}</li>}
              {confirm.description !== undefined && <li>{t('productsHub.changeDescription')}</li>}
              {confirm.listed !== undefined && <li>{confirm.listed ? t('productsHub.changeShow') : t('productsHub.changeHide')}</li>}
              {confirm.variants && <li>{t('productsHub.changeVariants', { count: confirm.variants.length })}</li>}
            </ul>
            <p className="mt-2 text-[11px] text-[#6B7280]">{t('productsHub.confirmNote')}</p>
            <div className="mt-3 flex gap-2">
              <Button variant="outline" className="flex-1" onClick={() => setConfirm(null)}>
                {t('productsHub.cancel')}
              </Button>
              <Button className="flex-1" onClick={save}>
                {t('productsHub.saveNow')}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
