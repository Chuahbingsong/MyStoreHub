// Shared by the promotion dialogs (PromotionDialogs.jsx, DealDialogs.jsx).

export const DIALOG_CLASS = 'max-h-[90vh] overflow-y-auto border border-[#E8E6E1] bg-white p-4 shadow-xl sm:max-w-lg'

// <input type="datetime-local"> works in the device's local time.
export function toLocalInput(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function fromLocalInput(value) {
  if (!value) return null
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

// A copy starts a little in the future (Shopee refuses start times in the
// past) and keeps the original's end if that is still ahead, else runs 30 days.
export function duplicateTimes(promo) {
  const start = new Date(Date.now() + 15 * 60_000)
  start.setSeconds(0, 0)
  const origEnd = promo.end ? new Date(promo.end) : null
  const end = origEnd && origEnd.getTime() > start.getTime() + 3600_000 ? origEnd : new Date(start.getTime() + 30 * 86400_000)
  return { start: start.toISOString(), end: end.toISOString() }
}
