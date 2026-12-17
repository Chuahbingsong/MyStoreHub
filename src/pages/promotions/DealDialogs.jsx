import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Package, Plus, X, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useTranslation } from '@/lib/i18n/I18nContext'
import { describeRequestError } from '@/lib/apiBase'
import { postPromotions } from './api'
import { DIALOG_CLASS, duplicateTimes, fromLocalInput, toLocalInput } from './formUtils'
import { ErrorBox, Field, Loading } from './PromotionDialogs'

// Edit and Duplicate for Shopee Bundle Deals and Add-on Deals. Both load the
// deal with op "deal_detail" (rule, dates and products), let the seller
// change it, and save with edit_* / duplicate_*. A copy keeps the same
// products; changing which products are in a deal stays in Seller Centre.

const RULE_KINDS = ['fixPrice', 'percent', 'amount']

function Thumb({ url }) {
  return url ? (
    <img src={url} alt="" className="h-8 w-8 shrink-0 rounded object-cover" />
  ) : (
    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded bg-[#F3F4F6]">
      <Package className="h-4 w-4 text-gray-400" />
    </span>
  )
}

function useDeal(target, dealKind) {
  const { t } = useTranslation()
  const [state, setState] = useState({ loading: true, form: null, error: null })

  useEffect(() => {
    if (!target) return undefined
    let cancelled = false
    postPromotions({ op: 'deal_detail', store_id: target.store.storeId, deal_kind: dealKind, deal_id: target.promo.id })
      .then((data) => {
        if (cancelled) return
        const dup = target.mode === 'duplicate'
        const times = dup ? duplicateTimes(data) : data
        setState({
          loading: false,
          error: null,
          form: {
            ...data,
            name: dup ? `${data.name} ${t('promotions.form.copySuffix')}`.slice(0, 25) : data.name,
            start: toLocalInput(times.start),
            end: toLocalInput(times.end),
          },
        })
      })
      .catch((err) => {
        console.error('[promotions] deal load failed', err)
        if (!cancelled) setState({ loading: false, form: null, error: describeRequestError(t, err, t('promotions.deals.loadFailed')) })
      })
    return () => {
      cancelled = true
    }
  }, [target, dealKind, t])

  const setForm = (patch) => setState((s) => ({ ...s, form: { ...s.form, ...(typeof patch === 'function' ? patch(s.form) : patch) } }))
  return [state, setForm]
}

async function saveDeal({ t, op, store, form }) {
  const startIso = fromLocalInput(form.start)
  const endIso = fromLocalInput(form.end)
  if (!form.name?.trim()) throw new Error(t('promotions.form.nameRequired'))
  if (!endIso || (startIso && new Date(endIso) <= new Date(startIso))) throw new Error(t('promotions.form.endAfterStart'))
  const data = await postPromotions({ op, store_id: store.storeId, form: { ...form, name: form.name.trim(), start: startIso, end: endIso } })
  const failed = data.itemErrors ?? []
  if (failed.length) {
    toast.warning(t('promotions.form.someItemsFailed', { count: failed.length, message: failed[0].message }))
  } else {
    toast.success(op.startsWith('duplicate') ? t('promotions.form.duplicated') : t('promotions.form.saved'))
  }
}

function DealShell({ title, store, loading, saving, error, mode, onClose, onSave, children }) {
  const { t } = useTranslation()
  return (
    <Dialog open onOpenChange={(o) => !o && !saving && onClose()}>
      <DialogContent className={DIALOG_CLASS}>
        <DialogHeader>
          <DialogTitle className="text-sm text-[#1F2937]">{title}</DialogTitle>
          <DialogDescription className="text-[12px] text-[#6B7280]">{store?.shopName}</DialogDescription>
        </DialogHeader>
        {loading ? <Loading /> : children}
        <ErrorBox message={error} />
        <DialogFooter className="mt-3 gap-2">
          <Button variant="outline" size="sm" onClick={onClose} disabled={saving}>
            {t('promotions.form.cancel')}
          </Button>
          <Button size="sm" onClick={onSave} disabled={saving || loading}>
            {saving && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
            {mode === 'duplicate' ? t('promotions.form.createCopy') : t('promotions.form.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function NameAndDates({ form, setForm, startLocked }) {
  const { t } = useTranslation()
  return (
    <>
      <Field label={t('promotions.form.name')} hint={t('promotions.deals.nameHint')}>
        <Input value={form.name} onChange={(e) => setForm({ name: e.target.value })} maxLength={25} />
      </Field>
      <div className="grid grid-cols-2 gap-2">
        <Field label={t('promotions.form.start')} hint={startLocked ? t('promotions.form.startLocked') : null}>
          <Input type="datetime-local" value={form.start} onChange={(e) => setForm({ start: e.target.value })} disabled={startLocked} />
        </Field>
        <Field label={t('promotions.form.end')}>
          <Input type="datetime-local" value={form.end} onChange={(e) => setForm({ end: e.target.value })} />
        </Field>
      </div>
    </>
  )
}

/* ------------------------------- Bundle deal ------------------------------- */

function BundleForm({ target, onClose, onSaved }) {
  const { t } = useTranslation()
  const { mode, promo, store } = target
  const [{ loading, form, error: loadError }, setForm] = useDeal(target, 'bundle')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)

  const setTier = (i, patch) => setForm((f) => ({ tiers: f.tiers.map((tier, j) => (j === i ? { ...tier, ...patch } : tier)) }))
  const addTier = () =>
    setForm((f) => ({ tiers: [...f.tiers, { minAmount: (Number(f.tiers.at(-1)?.minAmount) || 1) + 1, value: '' }] }))
  const removeTier = (i) => setForm((f) => ({ tiers: f.tiers.filter((_, j) => j !== i) }))

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      await saveDeal({
        t,
        op: mode === 'duplicate' ? 'duplicate_bundle' : 'edit_bundle',
        store,
        form: {
          dealId: promo.id,
          status: promo.status,
          name: form.name,
          start: form.start,
          end: form.end,
          purchaseLimit: form.purchaseLimit,
          ruleKind: form.ruleKind,
          tiers: form.tiers,
          itemIds: (form.items ?? []).map((it) => it.itemId),
        },
      })
      onSaved()
    } catch (err) {
      console.error('[promotions] bundle save failed', err)
      setError(describeRequestError(t, err, t('promotions.form.saveFailed')))
    } finally {
      setSaving(false)
    }
  }

  const valueLabel = form ? t(`promotions.deals.tierValue.${form.ruleKind}`) : ''

  return (
    <DealShell
      title={mode === 'duplicate' ? t('promotions.deals.duplicateBundle') : t('promotions.deals.editBundle')}
      store={store}
      loading={loading}
      saving={saving}
      error={loadError ?? error}
      mode={mode}
      onClose={onClose}
      onSave={save}
    >
      {form && (
        <div className="space-y-3">
          <NameAndDates form={form} setForm={setForm} startLocked={mode === 'edit' && promo.status === 'ongoing'} />
          <Field label={t('promotions.deals.ruleKind')}>
            <div className="flex rounded-lg bg-[#F3F4F6] p-1">
              {RULE_KINDS.map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setForm({ ruleKind: k })}
                  aria-pressed={form.ruleKind === k}
                  className={`flex-1 rounded-md py-1 text-[11px] font-medium ${form.ruleKind === k ? 'bg-white text-[#1F2937] shadow-sm' : 'text-[#6B7280]'}`}
                >
                  {t(`promotions.deals.rule.${k}`)}
                </button>
              ))}
            </div>
          </Field>
          <div className="space-y-1.5">
            {form.tiers.map((tier, i) => (
              <div key={i} className="flex items-end gap-2">
                <Field label={t('promotions.deals.buyQty')}>
                  <Input
                    type="number"
                    min={2}
                    className="h-8 w-20 text-xs"
                    value={tier.minAmount ?? ''}
                    onChange={(e) => setTier(i, { minAmount: e.target.value })}
                  />
                </Field>
                <div className="flex-1">
                  <Field label={valueLabel}>
                    <Input
                      type="number"
                      step="0.01"
                      min={0}
                      className="h-8 text-xs"
                      value={tier.value ?? ''}
                      onChange={(e) => setTier(i, { value: e.target.value })}
                    />
                  </Field>
                </div>
                {form.tiers.length > 1 && (
                  <button
                    type="button"
                    onClick={() => removeTier(i)}
                    className="mb-1.5 text-[#9CA3AF]"
                    aria-label={t('promotions.deals.removeTier')}
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>
            ))}
            {form.tiers.length < 3 && (
              <button type="button" onClick={addTier} className="flex items-center gap-1 text-[11px] font-medium text-[#2563EB]">
                <Plus className="h-3 w-3" />
                {t('promotions.deals.addTier')}
              </button>
            )}
          </div>
          <Field label={t('promotions.deals.bundleLimit')} hint={t('promotions.deals.zeroNoLimit')}>
            <Input
              type="number"
              min={0}
              className="h-8 w-24 text-xs"
              value={form.purchaseLimit ?? ''}
              onChange={(e) => setForm({ purchaseLimit: e.target.value })}
            />
          </Field>
          <div>
            <p className="text-xs font-semibold text-[#374151]">{t('promotions.form.products', { count: form.items.length })}</p>
            <p className="text-[11px] text-[#9CA3AF]">{t('promotions.deals.productsFixed')}</p>
            <ul className="mt-1 divide-y divide-[#F3F4F6]">
              {form.items.map((it) => (
                <li key={it.itemId} className="flex items-center gap-2 py-1.5">
                  <Thumb url={it.imageUrl} />
                  <span className="min-w-0 flex-1 truncate text-xs text-[#1F2937]">{it.name}</span>
                  {it.originalPrice && <span className="text-[11px] text-[#6B7280]">RM{it.originalPrice}</span>}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </DealShell>
  )
}

/* -------------------------------- Add-on deal ------------------------------ */

function AddOnForm({ target, onClose, onSaved }) {
  const { t } = useTranslation()
  const { mode, promo, store } = target
  const [{ loading, form, error: loadError }, setForm] = useDeal(target, 'addon')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)
  const [dirty, setDirty] = useState(false)

  const isGift = form?.promotionType === 1
  const setSub = (i, patch) => {
    setForm((f) => ({ subItems: f.subItems.map((s, j) => (j === i ? { ...s, ...patch } : s)) }))
    setDirty(true)
  }

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      await saveDeal({
        t,
        op: mode === 'duplicate' ? 'duplicate_addon' : 'edit_addon',
        store,
        form: {
          dealId: promo.id,
          status: promo.status,
          promotionType: form.promotionType,
          name: form.name,
          start: form.start,
          end: form.end,
          purchaseLimit: form.purchaseLimit,
          minSpend: form.minSpend,
          giftNum: form.giftNum,
          mainItemIds: (form.mainItems ?? []).map((it) => it.itemId),
          // An edit only resends the add-on products when one was changed.
          subItems: mode === 'duplicate' || dirty ? form.subItems : [],
        },
      })
      onSaved()
    } catch (err) {
      console.error('[promotions] add-on save failed', err)
      setError(describeRequestError(t, err, t('promotions.form.saveFailed')))
    } finally {
      setSaving(false)
    }
  }

  return (
    <DealShell
      title={mode === 'duplicate' ? t('promotions.deals.duplicateAddOn') : t('promotions.deals.editAddOn')}
      store={store}
      loading={loading}
      saving={saving}
      error={loadError ?? error}
      mode={mode}
      onClose={onClose}
      onSave={save}
    >
      {form && (
        <div className="space-y-3">
          <p className="text-[11px] text-[#6B7280]">
            {isGift ? t('promotions.types.gift_with_min_spend') : t('promotions.types.add_on_deal')}
          </p>
          <NameAndDates form={form} setForm={setForm} startLocked={mode === 'edit' && promo.status === 'ongoing'} />
          {isGift ? (
            <div className="grid grid-cols-2 gap-2">
              <Field label={t('promotions.form.minSpend')}>
                <Input
                  type="number"
                  step="0.01"
                  min={0}
                  className="h-8 text-xs"
                  value={form.minSpend ?? ''}
                  onChange={(e) => setForm({ minSpend: e.target.value })}
                />
              </Field>
              <Field label={t('promotions.deals.giftNum')}>
                <Input
                  type="number"
                  min={1}
                  className="h-8 text-xs"
                  value={form.giftNum ?? ''}
                  onChange={(e) => setForm({ giftNum: e.target.value })}
                />
              </Field>
            </div>
          ) : (
            <Field label={t('promotions.deals.addOnLimit')} hint={t('promotions.deals.zeroNoLimit')}>
              <Input
                type="number"
                min={0}
                className="h-8 w-24 text-xs"
                value={form.purchaseLimit ?? ''}
                onChange={(e) => setForm({ purchaseLimit: e.target.value })}
              />
            </Field>
          )}

          <div>
            <p className="text-xs font-semibold text-[#374151]">{t('promotions.deals.mainItems', { count: form.mainItems.length })}</p>
            <ul className="mt-1 divide-y divide-[#F3F4F6]">
              {form.mainItems.map((it) => (
                <li key={it.itemId} className="flex items-center gap-2 py-1.5">
                  <Thumb url={it.imageUrl} />
                  <span className="min-w-0 flex-1 truncate text-xs text-[#1F2937]">{it.name}</span>
                </li>
              ))}
            </ul>
          </div>

          <div>
            <p className="text-xs font-semibold text-[#374151]">
              {isGift ? t('promotions.deals.giftItems', { count: form.subItems.length }) : t('promotions.deals.subItems', { count: form.subItems.length })}
            </p>
            <ul className="mt-1 divide-y divide-[#F3F4F6]">
              {form.subItems.map((s, i) => (
                <li key={`${s.itemId}:${s.modelId}`} className="py-1.5">
                  <div className="flex items-center gap-2">
                    <Thumb url={s.imageUrl} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs text-[#1F2937]">{s.name}</span>
                      {s.variant && <span className="block truncate text-[11px] text-[#6B7280]">{s.variant}</span>}
                    </span>
                  </div>
                  <div className="mt-1 flex items-center gap-2 pl-10 text-[11px] text-[#6B7280]">
                    {!isGift && (
                      <>
                        {s.originalPrice && <span className="text-[#9CA3AF] line-through">RM{s.originalPrice}</span>}
                        <Input
                          type="number"
                          step="0.01"
                          min={0}
                          className="h-7 w-20 px-1 text-xs"
                          value={s.addOnPrice ?? ''}
                          onChange={(e) => setSub(i, { addOnPrice: e.target.value })}
                          aria-label={t('promotions.deals.addOnPrice')}
                        />
                      </>
                    )}
                    <span className="ml-auto">{t('promotions.form.limit')}</span>
                    <Input
                      type="number"
                      min={1}
                      className="h-7 w-14 px-1 text-xs"
                      value={s.limit ?? ''}
                      onChange={(e) => setSub(i, { limit: e.target.value })}
                    />
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </DealShell>
  )
}

/** Renders the right form for the row's deal kind, or nothing. */
export function DealFormDialog({ target, onClose, onSaved }) {
  if (!target) return null
  const key = `${target.store.storeId}:${target.promo.id}:${target.mode}`
  if (target.promo.kind === 'bundle') return <BundleForm key={key} target={target} onClose={onClose} onSaved={onSaved} />
  if (target.promo.kind === 'addon') return <AddOnForm key={key} target={target} onClose={onClose} onSaved={onSaved} />
  return null
}

/** A deal's products, for the expand-on-tap view on the list. */
export function DealProducts({ storeId, promo }) {
  const { t } = useTranslation()
  const [state, setState] = useState({ loading: true, data: null, error: null })

  useEffect(() => {
    let cancelled = false
    postPromotions({ op: 'deal_detail', store_id: storeId, deal_kind: promo.kind, deal_id: promo.id })
      .then((data) => !cancelled && setState({ loading: false, data, error: null }))
      .catch((err) => {
        console.error('[promotions] deal products failed', err)
        if (!cancelled) setState({ loading: false, data: null, error: describeRequestError(t, err, t('promotions.productsError')) })
      })
    return () => {
      cancelled = true
    }
  }, [storeId, promo.kind, promo.id, t])

  if (state.loading) {
    return (
      <div className="flex items-center gap-2 py-2 text-xs text-[#6B7280]">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        {t('promotions.loadingProducts')}
      </div>
    )
  }
  if (state.error) return <p className="py-2 text-xs text-red-600">{state.error}</p>

  const d = state.data
  const groups =
    promo.kind === 'bundle'
      ? [{ title: null, items: d.items ?? [] }]
      : [
          { title: t('promotions.deals.mainItems', { count: d.mainItems?.length ?? 0 }), items: d.mainItems ?? [] },
          {
            title:
              d.promotionType === 1
                ? t('promotions.deals.giftItems', { count: d.subItems?.length ?? 0 })
                : t('promotions.deals.subItems', { count: d.subItems?.length ?? 0 }),
            items: d.subItems ?? [],
          },
        ]
  if (groups.every((g) => g.items.length === 0)) return <p className="py-2 text-xs text-[#6B7280]">{t('promotions.noProducts')}</p>

  return (
    <div className="mt-2 space-y-2">
      {groups.map((g, gi) => (
        <div key={gi}>
          {g.title && <p className="text-[11px] font-semibold text-[#6B7280]">{g.title}</p>}
          <ul className="space-y-1.5">
            {g.items.map((it) => (
              <li key={`${it.itemId}:${it.modelId ?? ''}`} className="flex items-center gap-2">
                <Thumb url={it.imageUrl} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs text-[#1F2937]">{it.name}</span>
                  {it.variant && <span className="block truncate text-[11px] text-[#6B7280]">{it.variant}</span>}
                </span>
                <span className="shrink-0 text-right tabular-nums">
                  {it.addOnPrice != null && d.promotionType !== 1 ? (
                    <>
                      <span className="block text-xs font-semibold text-[#EE4D2D]">RM{it.addOnPrice}</span>
                      {it.originalPrice && <span className="block text-[11px] text-[#9CA3AF] line-through">RM{it.originalPrice}</span>}
                    </>
                  ) : (
                    it.originalPrice && <span className="block text-[11px] text-[#6B7280]">RM{it.originalPrice}</span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  )
}
