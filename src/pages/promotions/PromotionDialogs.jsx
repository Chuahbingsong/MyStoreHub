import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Loader2, Package } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useTranslation } from '@/lib/i18n/I18nContext'
import { useDateTime } from '@/lib/i18n/datetime'
import { describeRequestError } from '@/lib/apiBase'
import { postPromotions } from './api'
import { DIALOG_CLASS, duplicateTimes, fromLocalInput, toLocalInput } from './formUtils'

// Dialogs behind the Edit / Duplicate / Delete / Orders buttons on the
// Discounts and Vouchers pages. Edit, Duplicate and Delete are Shopee only;
// the server refuses them for other platforms too.

export function Field({ label, children, hint }) {
  return (
    <div className="space-y-1">
      <Label className="text-xs text-[#374151]">{label}</Label>
      {children}
      {hint && <p className="text-[11px] text-[#9CA3AF]">{hint}</p>}
    </div>
  )
}

export function Loading() {
  const { t } = useTranslation()
  return (
    <div className="flex items-center justify-center gap-2 py-10 text-sm text-[#6B7280]">
      <Loader2 className="h-4 w-4 animate-spin" />
      {t('promotions.loading')}
    </div>
  )
}

export function ErrorBox({ message }) {
  if (!message) return null
  return <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700">{message}</div>
}

/* ------------------------------ Discount form ------------------------------ */

export function DiscountFormDialog({ target, onClose, onSaved }) {
  const { t } = useTranslation()
  const open = !!target
  const mode = target?.mode
  const promo = target?.promo
  const store = target?.store

  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)
  const [name, setName] = useState('')
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const [items, setItems] = useState([])
  const [dirty, setDirty] = useState(() => new Set())

  useEffect(() => {
    if (!target) return undefined
    let cancelled = false
    ;(async () => {
      const times = target.mode === 'duplicate' ? duplicateTimes(target.promo) : target.promo
      setName(target.mode === 'duplicate' ? `${target.promo.name} ${t('promotions.form.copySuffix')}` : target.promo.name)
      setStart(toLocalInput(times.start))
      setEnd(toLocalInput(times.end))
      setDirty(new Set())
      setError(null)
      setItems([])
      setLoading(true)
      try {
        const data = await postPromotions({ store_id: target.store.storeId, discount_id: target.promo.id })
        if (!cancelled) setItems(data.items ?? [])
      } catch (err) {
        console.error('[promotions] discount items load failed', err)
        if (!cancelled) setError(describeRequestError(t, err, t('promotions.productsError')))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [target, t])

  const updateItem = (itemId, patch) => {
    setItems((prev) => prev.map((it) => (it.itemId === itemId ? { ...it, ...patch } : it)))
    setDirty((prev) => new Set(prev).add(itemId))
  }
  const updateModel = (itemId, modelId, value) => {
    setItems((prev) =>
      prev.map((it) =>
        it.itemId === itemId
          ? { ...it, models: it.models.map((m) => (m.modelId === modelId ? { ...m, promoPrice: value } : m)) }
          : it
      )
    )
    setDirty((prev) => new Set(prev).add(itemId))
  }

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      const startIso = fromLocalInput(start)
      const endIso = fromLocalInput(end)
      if (!name.trim()) throw new Error(t('promotions.form.nameRequired'))
      if (!endIso || (startIso && new Date(endIso) <= new Date(startIso))) throw new Error(t('promotions.form.endAfterStart'))
      const sendItems = mode === 'duplicate' ? items : items.filter((it) => dirty.has(it.itemId))
      const form = {
        discountId: promo.id,
        status: promo.status,
        name: name.trim(),
        start: startIso,
        end: endIso,
        items: sendItems.map((it) => ({
          itemId: it.itemId,
          name: it.name,
          purchaseLimit: it.purchaseLimit ?? 0,
          promoPrice: it.itemPromoPrice,
          models: (it.models ?? []).map((m) => ({ modelId: m.modelId, promoPrice: m.promoPrice })),
        })),
      }
      const data = await postPromotions({
        op: mode === 'duplicate' ? 'duplicate_discount' : 'edit_discount',
        store_id: store.storeId,
        form,
      })
      const failed = data.itemErrors ?? []
      if (failed.length) {
        toast.warning(t('promotions.form.someItemsFailed', { count: failed.length, message: failed[0].message }))
      } else {
        toast.success(mode === 'duplicate' ? t('promotions.form.duplicated') : t('promotions.form.saved'))
      }
      onSaved()
    } catch (err) {
      console.error('[promotions] discount save failed', err)
      setError(describeRequestError(t, err, t('promotions.form.saveFailed')))
    } finally {
      setSaving(false)
    }
  }

  const startLocked = mode === 'edit' && promo?.status === 'ongoing'

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !saving && onClose()}>
      <DialogContent className={DIALOG_CLASS}>
        <DialogHeader>
          <DialogTitle className="text-sm text-[#1F2937]">
            {mode === 'duplicate' ? t('promotions.form.duplicateDiscount') : t('promotions.form.editDiscount')}
          </DialogTitle>
          <DialogDescription className="text-[12px] text-[#6B7280]">{store?.shopName}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <Field label={t('promotions.form.name')}>
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
          </Field>
          <div className="grid grid-cols-2 gap-2">
            <Field label={t('promotions.form.start')} hint={startLocked ? t('promotions.form.startLocked') : null}>
              <Input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} disabled={startLocked} />
            </Field>
            <Field label={t('promotions.form.end')}>
              <Input type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} />
            </Field>
          </div>

          <div>
            <p className="text-xs font-semibold text-[#374151]">{t('promotions.form.products', { count: items.length })}</p>
            {loading ? (
              <Loading />
            ) : (
              <ul className="mt-1 divide-y divide-[#F3F4F6]">
                {items.map((it) => (
                  <li key={it.itemId} className="py-2">
                    <div className="flex items-center gap-2">
                      {it.imageUrl ? (
                        <img src={it.imageUrl} alt="" className="h-8 w-8 shrink-0 rounded object-cover" />
                      ) : (
                        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded bg-[#F3F4F6]">
                          <Package className="h-4 w-4 text-gray-400" />
                        </span>
                      )}
                      <span className="min-w-0 flex-1 truncate text-xs text-[#1F2937]">{it.name}</span>
                      <label className="flex shrink-0 items-center gap-1 text-[11px] text-[#6B7280]">
                        {t('promotions.form.limit')}
                        <Input
                          type="number"
                          min={0}
                          className="h-7 w-14 px-1 text-xs"
                          value={it.purchaseLimit ?? ''}
                          onChange={(e) => updateItem(it.itemId, { purchaseLimit: e.target.value === '' ? null : Number(e.target.value) })}
                        />
                      </label>
                    </div>
                    {(it.models ?? []).length > 0 ? (
                      <div className="mt-1 space-y-1 pl-10">
                        {it.models.map((m) => (
                          <div key={m.modelId} className="flex items-center gap-2 text-[11px]">
                            <span className="min-w-0 flex-1 truncate text-[#6B7280]">{m.name}</span>
                            {m.originalPrice != null && <span className="text-[#9CA3AF] line-through">RM{m.originalPrice}</span>}
                            <Input
                              type="number"
                              step="0.01"
                              min={0}
                              className="h-7 w-20 px-1 text-xs"
                              value={m.promoPrice ?? ''}
                              onChange={(e) => updateModel(it.itemId, m.modelId, e.target.value)}
                              aria-label={t('promotions.form.promoPrice')}
                            />
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="mt-1 flex items-center gap-2 pl-10 text-[11px]">
                        <span className="flex-1 text-[#6B7280]">{t('promotions.form.promoPrice')}</span>
                        {it.itemOriginalPrice != null && <span className="text-[#9CA3AF] line-through">RM{it.itemOriginalPrice}</span>}
                        <Input
                          type="number"
                          step="0.01"
                          min={0}
                          className="h-7 w-20 px-1 text-xs"
                          value={it.itemPromoPrice ?? ''}
                          onChange={(e) => updateItem(it.itemId, { itemPromoPrice: e.target.value })}
                        />
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <ErrorBox message={error} />
        </div>

        <DialogFooter className="mt-3 gap-2">
          <Button variant="outline" size="sm" onClick={onClose} disabled={saving}>
            {t('promotions.form.cancel')}
          </Button>
          <Button size="sm" onClick={save} disabled={saving || loading}>
            {saving && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
            {mode === 'duplicate' ? t('promotions.form.createCopy') : t('promotions.form.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/* ------------------------------ Voucher form ------------------------------- */

export function VoucherFormDialog({ target, onClose, onSaved }) {
  const { t } = useTranslation()
  const open = !!target
  const mode = target?.mode
  const promo = target?.promo
  const store = target?.store

  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)
  const [form, setForm] = useState(null)

  useEffect(() => {
    if (!target) return undefined
    let cancelled = false
    ;(async () => {
      setForm(null)
      setError(null)
      setLoading(true)
      try {
        const data = await postPromotions({ op: 'voucher_detail', store_id: target.store.storeId, voucher_id: target.promo.id })
        if (cancelled) return
        const times = target.mode === 'duplicate' ? duplicateTimes(data) : data
        setForm({
          ...data,
          name: target.mode === 'duplicate' ? `${data.name} ${t('promotions.form.copySuffix')}`.slice(0, 100) : data.name,
          code: '',
          start: toLocalInput(times.start),
          end: toLocalInput(times.end),
        })
      } catch (err) {
        console.error('[promotions] voucher load failed', err)
        if (!cancelled) setError(describeRequestError(t, err, t('promotions.form.loadFailed')))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [target, t])

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }))

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      const startIso = fromLocalInput(form.start)
      const endIso = fromLocalInput(form.end)
      if (!form.name.trim()) throw new Error(t('promotions.form.nameRequired'))
      if (!endIso || (startIso && new Date(endIso) <= new Date(startIso))) throw new Error(t('promotions.form.endAfterStart'))
      const payload = { ...form, status: promo.status, name: form.name.trim(), start: startIso, end: endIso }
      await postPromotions({
        op: mode === 'duplicate' ? 'duplicate_voucher' : 'edit_voucher',
        store_id: store.storeId,
        form: payload,
      })
      toast.success(mode === 'duplicate' ? t('promotions.form.duplicated') : t('promotions.form.saved'))
      onSaved()
    } catch (err) {
      console.error('[promotions] voucher save failed', err)
      setError(describeRequestError(t, err, t('promotions.form.saveFailed')))
    } finally {
      setSaving(false)
    }
  }

  const startLocked = mode === 'edit' && promo?.status === 'ongoing'
  const isPercent = form && (form.rewardType === 2 || form.rewardType === 3)

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !saving && onClose()}>
      <DialogContent className={DIALOG_CLASS}>
        <DialogHeader>
          <DialogTitle className="text-sm text-[#1F2937]">
            {mode === 'duplicate' ? t('promotions.form.duplicateVoucher') : t('promotions.form.editVoucher')}
          </DialogTitle>
          <DialogDescription className="text-[12px] text-[#6B7280]">
            {store?.shopName}
            {form && ` · ${t(`promotions.types.${form.voucherType === 2 ? 'product_voucher' : 'shop_voucher'}`)}`}
          </DialogDescription>
        </DialogHeader>

        {loading || !form ? (
          loading ? <Loading /> : <ErrorBox message={error} />
        ) : (
          <div className="space-y-3">
            <Field label={t('promotions.form.name')}>
              <Input value={form.name} onChange={set('name')} maxLength={100} />
            </Field>
            {mode === 'duplicate' ? (
              <Field label={t('promotions.form.code')} hint={t('promotions.form.codeHint', { code: form.code || promo.code || '' })}>
                <Input
                  value={form.code}
                  onChange={(e) => setForm((f) => ({ ...f, code: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5) }))}
                  placeholder="ABC12"
                />
              </Field>
            ) : (
              <p className="text-[11px] text-[#6B7280]">
                {t('promotions.form.codeFixed', { code: promo.code ?? '' })}
              </p>
            )}
            <div className="grid grid-cols-2 gap-2">
              <Field label={t('promotions.form.start')} hint={startLocked ? t('promotions.form.startLocked') : null}>
                <Input type="datetime-local" value={form.start} onChange={set('start')} disabled={startLocked} />
              </Field>
              <Field label={t('promotions.form.end')}>
                <Input type="datetime-local" value={form.end} onChange={set('end')} />
              </Field>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {isPercent ? (
                <>
                  <Field label={form.rewardType === 3 ? t('promotions.form.coinsPercent') : t('promotions.form.percentOff')}>
                    <Input type="number" min={1} max={100} value={form.percentage ?? ''} onChange={set('percentage')} />
                  </Field>
                  <Field label={t('promotions.form.maxDiscount')}>
                    <Input type="number" step="0.01" min={0} value={form.maxPrice ?? ''} onChange={set('maxPrice')} />
                  </Field>
                </>
              ) : (
                <Field label={t('promotions.form.amountOff')}>
                  <Input type="number" step="0.01" min={0} value={form.discountAmount ?? ''} onChange={set('discountAmount')} />
                </Field>
              )}
              <Field label={t('promotions.form.minSpend')}>
                <Input type="number" step="0.01" min={0} value={form.minBasketPrice ?? ''} onChange={set('minBasketPrice')} />
              </Field>
              <Field
                label={t('promotions.form.usageQuantity')}
                hint={mode === 'edit' && form.currentUsage != null ? t('promotions.form.usedSoFar', { count: form.currentUsage }) : null}
              >
                <Input type="number" min={1} value={form.usageQuantity ?? ''} onChange={set('usageQuantity')} />
              </Field>
            </div>
            {form.voucherType === 2 && (
              <p className="text-[11px] text-[#6B7280]">{t('promotions.form.productsKept', { count: form.itemIdList.length })}</p>
            )}
            <ErrorBox message={error} />
          </div>
        )}

        <DialogFooter className="mt-3 gap-2">
          <Button variant="outline" size="sm" onClick={onClose} disabled={saving}>
            {t('promotions.form.cancel')}
          </Button>
          <Button size="sm" onClick={save} disabled={saving || loading || !form}>
            {saving && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
            {mode === 'duplicate' ? t('promotions.form.createCopy') : t('promotions.form.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/* ------------------------------ Delete / end ------------------------------- */

export function RemoveDialog({ target, onClose, onDone }) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const promo = target?.promo
  const ending = promo?.status === 'ongoing'

  const run = async () => {
    setBusy(true)
    setError(null)
    try {
      const isDeal = promo.kind === 'addon' || promo.kind === 'bundle'
      const data = await postPromotions({
        op: isDeal ? 'delete_deal' : promo.kind === 'discount' ? 'delete_discount' : 'delete_voucher',
        store_id: target.store.storeId,
        form: { discountId: promo.id, voucherId: promo.id, dealId: promo.id, dealKind: promo.kind, status: promo.status },
      })
      toast.success(data.ended ? t('promotions.remove.endedToast') : t('promotions.remove.deletedToast'))
      onDone()
    } catch (err) {
      console.error('[promotions] remove failed', err)
      setError(describeRequestError(t, err, t('promotions.remove.failed')))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={!!target} onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="border border-[#E8E6E1] bg-white p-4 shadow-xl sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-sm text-[#1F2937]">
            {ending ? t('promotions.remove.endTitle', { name: promo?.name }) : t('promotions.remove.deleteTitle', { name: promo?.name })}
          </DialogTitle>
          <DialogDescription className="text-[12px] text-[#6B7280]">
            {ending ? t('promotions.remove.endBody') : t('promotions.remove.deleteBody')}
          </DialogDescription>
        </DialogHeader>
        <ErrorBox message={error} />
        <DialogFooter className="mt-3 gap-2">
          <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>
            {t('promotions.form.cancel')}
          </Button>
          <Button size="sm" variant="destructive" onClick={run} disabled={busy}>
            {busy && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
            {ending ? t('promotions.actions.end') : t('promotions.actions.delete')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/* ------------------------------ Orders used it ----------------------------- */

export function OrdersDialog({ target, onClose }) {
  const { t } = useTranslation()
  const { formatDateTime } = useDateTime()
  const [state, setState] = useState({ loading: false, data: null, error: null })
  const promo = target?.promo

  useEffect(() => {
    if (!target) return undefined
    let cancelled = false
    ;(async () => {
      setState({ loading: true, data: null, error: null })
      try {
        const data = await postPromotions({
          op: 'orders',
          store_id: target.store.storeId,
          promo: {
            kind: target.promo.kind,
            id: target.promo.id,
            code: target.promo.code,
            start: target.promo.start,
            end: target.promo.end,
          },
        })
        if (!cancelled) setState({ loading: false, data, error: null })
      } catch (err) {
        console.error('[promotions] orders load failed', err)
        if (!cancelled) setState({ loading: false, data: null, error: describeRequestError(t, err, t('promotions.orders.failed')) })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [target, t])

  const total = useMemo(
    () => (state.data?.orders ?? []).reduce((sum, o) => sum + (o.total ?? 0), 0),
    [state.data]
  )

  return (
    <Dialog open={!!target} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className={DIALOG_CLASS}>
        <DialogHeader>
          <DialogTitle className="text-sm text-[#1F2937]">{t('promotions.orders.title', { name: promo?.name })}</DialogTitle>
          <DialogDescription className="text-[12px] text-[#6B7280]">{target?.store.shopName}</DialogDescription>
        </DialogHeader>
        {state.loading ? (
          <Loading />
        ) : state.error ? (
          <ErrorBox message={state.error} />
        ) : state.data?.unsupported ? (
          <p className="py-4 text-[12px] text-[#6B7280]">{t('promotions.orders.unsupported')}</p>
        ) : state.data ? (
          <div>
            <p className="text-[12px] text-[#374151]">
              {t('promotions.orders.summary', { count: state.data.orders.length, total: total.toFixed(2) })}
            </p>
            <p className="text-[11px] text-[#9CA3AF]">
              {state.data.capped || state.data.timedOut
                ? t('promotions.orders.scannedCapped', { count: state.data.scanned })
                : t('promotions.orders.scanned', { count: state.data.scanned })}
            </p>
            {state.data.orders.some((o) => o.matchedBy === 'product') && (
              <p className="mt-1 text-[11px] text-[#9CA3AF]">
                {t('promotions.orders.byProduct', {
                  count: state.data.orders.filter((o) => o.matchedBy === 'product').length,
                })}
              </p>
            )}
            {state.data.orders.length === 0 && state.data.seen?.ordersRead > 0 && (
              <p className="mt-1 text-[11px] text-[#9CA3AF]">
                {t('promotions.orders.seen', {
                  count: state.data.seen.ordersRead,
                  types: Object.entries(state.data.seen.types ?? {})
                    .sort((a, b) => b[1] - a[1])
                    .map(([type, n]) => `${t(`promotions.orders.promoTypes.${type}`, { defaultValue: type })} ${n}`)
                    .join(', '),
                })}
              </p>
            )}
            <ul className="mt-2 divide-y divide-[#F3F4F6]">
              {state.data.orders.map((o) => (
                <li key={o.orderId} className="py-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] text-[#1F2937]">{o.orderId}</span>
                    <span className="text-xs font-semibold tabular-nums text-[#1F2937]">
                      {o.total != null ? `RM${o.total.toFixed(2)}` : '–'}
                    </span>
                  </div>
                  <p className="text-[11px] text-[#6B7280]">
                    {o.createdAt ? formatDateTime(o.createdAt) : ''}
                    {o.status ? ` · ${o.status}` : ''}
                  </p>
                  {o.items?.length > 0 && (
                    <p className="truncate text-[11px] text-[#6B7280]">
                      {o.items.map((it) => `${it.quantity ?? 1}× ${it.name}${it.variant ? ` (${it.variant})` : ''}`).join(', ')}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <DialogFooter className="mt-3">
          <Button variant="outline" size="sm" onClick={onClose}>
            {t('promotions.orders.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
