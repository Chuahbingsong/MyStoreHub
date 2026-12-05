import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { supabase } from '@/lib/supabase'
import { apiUrl } from '@/lib/apiBase'
import { useDateTime } from '@/lib/i18n/datetime'
import { useTranslation } from '@/lib/i18n/I18nContext'

/**
 * Reject-a-TikTok-cancellation picker. TikTok requires a reject_reason from
 * the list it offers for THIS request right now (Get Decision Eligibility —
 * SEA sellers must pick from it since 2025-09-24, and the list changes), so
 * the reasons are fetched live from api/tiktok.js?action=cancel-options each
 * time the dialog opens, never hard-coded. The reasons' text is TikTok's own
 * wording and is shown as-is.
 *
 * Mount it only while open (the parent renders it conditionally), so each
 * opening starts from a fresh fetch.
 *
 * onConfirm({ rejectReason, comment }) — the dialog IS the confirmation, so
 * the caller doesn't ask again.
 */
export default function TikTokRejectCancelDialog({ order, onCancel, onConfirm }) {
  const { t } = useTranslation()
  const { formatDateTime } = useDateTime()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [options, setOptions] = useState(null)
  const [selected, setSelected] = useState('')
  const [comment, setComment] = useState('')

  useEffect(() => {
    let cancelled = false
    async function load() {
      try {
        const {
          data: { session },
        } = await supabase.auth.getSession()
        if (!session) throw new Error(t('orders.loginRequired'))

        const res = await fetch(apiUrl('/api/tiktok?action=cancel-options'), {
          method: 'POST',
          headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ store_id: order.store_id, order_sn: order.platform_order_id }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || !data.success) {
          console.log('[tiktok-cancel-options] failed', JSON.stringify(data, null, 2))
          throw new Error(data.error || t('orders.buyerCancel.rejectPicker.loadError'))
        }
        if (!cancelled) setOptions(data)
      } catch (err) {
        if (!cancelled) setError(err.message || t('orders.buyerCancel.rejectPicker.loadError'))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [order.store_id, order.platform_order_id, t])

  const reasons = options?.reject?.reasons ?? []
  const rejectAllowed = options?.reject?.eligible === true
  const buyerReason = options?.buyerReason || order.buyerCancelReason || t('orders.buyerCancel.noReason')

  return (
    <Dialog open onOpenChange={(next) => !next && onCancel?.()}>
      <DialogContent className="border border-[#E8E6E1] bg-white sm:max-w-sm">
        <DialogHeader>
          <DialogTitle className="text-base text-[#1F2937]">
            {t('orders.buyerCancel.rejectPicker.title', { id: order.id })}
          </DialogTitle>
          <DialogDescription className="text-[12px] text-[#6B7280]">
            {t('orders.buyerCancel.rejectPicker.buyerReason', { reason: buyerReason })}
            {options?.deadline
              ? ` ${t('orders.buyerCancel.rejectPicker.deadline', { date: formatDateTime(options.deadline) })}`
              : ''}
          </DialogDescription>
        </DialogHeader>

        {loading && (
          <div className="flex items-center gap-2 text-[12px] text-[#6B7280]">
            <Loader2 className="size-4 animate-spin" /> {t('orders.buyerCancel.rejectPicker.loading')}
          </div>
        )}

        {!loading && error && <p className="text-[12px] text-red-600">{error}</p>}

        {!loading && !error && !rejectAllowed && (
          <p className="text-[12px] text-red-600">
            {t('orders.buyerCancel.rejectPicker.notAllowed', { reason: options?.reject?.reason ?? '—' })}
          </p>
        )}

        {!loading && !error && rejectAllowed && (
          <fieldset className="space-y-2">
            <legend className="mb-1 text-[12px] font-medium text-[#374151]">
              {t('orders.buyerCancel.rejectPicker.reasonLabel')}
            </legend>
            {reasons.length === 0 && (
              <p className="text-[12px] text-red-600">{t('orders.buyerCancel.rejectPicker.noReasons')}</p>
            )}
            {reasons.map((r) => (
              <label key={r.name} className="flex cursor-pointer items-start gap-2 text-[13px] text-[#1F2937]">
                <input
                  type="radio"
                  name="tiktok-reject-reason"
                  value={r.name}
                  checked={selected === r.name}
                  onChange={() => setSelected(r.name)}
                  className="mt-0.5"
                />
                <span>{r.text}</span>
              </label>
            ))}
            <label className="block pt-1 text-[12px] text-[#374151]">
              {t('orders.buyerCancel.rejectPicker.commentLabel')}
              <textarea
                value={comment}
                maxLength={500}
                onChange={(e) => setComment(e.target.value)}
                rows={2}
                className="mt-1 w-full rounded-md border border-[#E8E6E1] px-2 py-1 text-[13px]"
              />
            </label>
            <p className="text-[11px] text-[#6B7280]">{t('orders.buyerCancel.rejectPicker.warning')}</p>
          </fieldset>
        )}

        <div className="mt-2 flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={() => onCancel?.()}>
            {t('orders.buyerCancel.rejectPicker.cancel')}
          </Button>
          <Button
            size="sm"
            disabled={!rejectAllowed || !selected}
            onClick={() => onConfirm?.({ rejectReason: selected, comment: comment.trim() || undefined })}
            className="bg-[#2563EB] text-white hover:bg-[#2563EB]/90"
          >
            {t('orders.buyerCancel.rejectPicker.confirm')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
