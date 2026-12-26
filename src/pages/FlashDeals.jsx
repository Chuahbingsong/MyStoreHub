import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Bell,
  Bookmark,
  BookmarkCheck,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  Copy as CopyIcon,
  Eye,
  Loader2,
  Package,
  RefreshCw,
  Repeat,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SHEET_CLOSE_SAFE_TOP,
} from '@/components/ui/sheet'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { supabase } from '@/lib/supabase'
import { selectAllPaged } from '@/lib/supabaseSelect'
import { cn } from '@/lib/utils'
import { apiUrl, describeRequestError } from '@/lib/apiBase'
import { useTranslation } from '@/lib/i18n/I18nContext'
import { formatDateTime, formatDuration, formatShortAgoFrom } from '@/lib/i18n/datetime'

// Dense row view of Shopee flash sale sessions.
//
// Sync is read-only — it pulls fresh data, it never writes to Shopee. Copy is
// the one write path (see COPY_ENABLED below).
//
// Deliberately NOT shown: "stock left" / "units sold". Shopee's
// get_shop_flash_sale_items exposes no such field — campaign_stock is the
// ALLOCATED quota and never decrements, and `stock` is the product's live stock
// rather than a campaign figure. Showing either as "left" would be a lie, so
// this page shows the quota, the prices, engagement, and the countdown only.

// Mirrors COPY_ENABLED in api/_lib/flashSaleCopy.js. The browser cannot import
// that module, so the flag exists twice on purpose — flip BOTH together. The
// server gate is the one that actually protects Shopee; this one only decides
// whether the UI looks interactive.
//
// Enabled 2026-07-28 after the 2 Aug slot-ownership test passed.
const COPY_ENABLED = true
const COPY_DISABLED_HINT_KEY = 'flashDeals.copyDisabledHint'

// ===================== MULTI-SLOT COPY: PACING =============================
// A copy targets ONE slot per request — api/shopee/copy-flash-sale.js runs
// maxDuration 30 against a 25s copy deadline, so two slots cannot share an
// invocation. Selecting N slots therefore means N sequential requests driven
// from this page, which is also what gives each slot its own sync_logs row and
// its own independent outcome.
//
// These three mirror the server's limiter. They exist here ONLY so the client
// spaces its own requests instead of discovering the ceiling by being 429'd —
// the server stays the enforcer, and a 429 is still handled below because
// another tab or device can spend budget this page cannot see.
const COPY_WINDOW_MS = 60_000
const COPY_MAX_PER_WINDOW = 3
// The window is rolling and counted server-side, so browser/server clock skew
// decides whether the 4th request lands just inside or just outside it. Slack
// is cheaper than a round-trip spent getting refused.
const COPY_WINDOW_MARGIN_MS = 2_000

// 12 slots = 4 windows ≈ 3 minutes. The batch runs in the page (there is no
// server-side queue), so this ceiling is really a ceiling on how long the user
// has to stay on this screen.
const COPY_MAX_SLOTS = 12

// A copy hard-killed by the platform never reaches logSyncComplete, so its
// 'started' row keeps holding acquireSyncLock for the full LOCK_TTL_MS (90s,
// api/_lib/shopeeSync.js). Every following slot then gets reason:'locked', and
// the server's retryAfterMs of 5s is a POLL interval, not a time-to-clear.
// Polling past the TTL is what stops one timed-out slot from failing the rest.
const LOCK_POLL_MS = 10_000
const LOCK_MAX_WAIT_MS = 100_000
const RATE_MAX_RETRIES = 3

// ===================== MULTI-SLOT COPY: RISK BUCKETS =======================
// BigSeller creates sessions in these same slots, and the ownership race is
// still UNOBSERVED — the 2 Aug test slot hasn't happened. Multi-select makes it
// easy to fill several near-term slots in one go, so the picker must not
// present every slot as equally safe.
//
// This is an explicit heuristic on lead time, not a measurement: the less
// notice a slot gives, the likelier BigSeller is already working it. The UI
// says so rather than implying the buckets are evidence.
const NEAR_TERM_MS = 48 * 3_600_000
const MID_TERM_MS = 7 * 24 * 3_600_000

// `key` is the stable identifier (slotRisk() returns it, and groups[] is keyed
// by it); the label and note are looked up from it at render.
const RISK_BUCKETS = [
  { key: 'near', dot: 'bg-yellow-500', text: 'text-yellow-800' },
  { key: 'mid', dot: 'bg-gray-400', text: 'text-[#6B7280]' },
  { key: 'far', dot: 'bg-green-500', text: 'text-green-800' },
]

function slotRisk(slot, nowMs) {
  const lead = new Date(slot.start_time).getTime() - nowMs
  if (lead < NEAR_TERM_MS) return 'near'
  if (lead < MID_TERM_MS) return 'mid'
  return 'far'
}

/** Rough wall-clock cost of a batch, so the picker can warn before confirming. */
function estimateBatchMs(n) {
  if (n <= 0) return 0
  const waits = Math.floor((n - 1) / COPY_MAX_PER_WINDOW)
  return waits * (COPY_WINDOW_MS + COPY_WINDOW_MARGIN_MS) + n * 8_000
}

/**
 * How long before the next request may be sent, from the timestamps of requests
 * that actually consumed rate budget. Derived from the wall clock on every call
 * rather than from a running counter — a backgrounded mobile tab throttles
 * timers, and a stale counter would send early and get refused.
 */
function rateWaitMs(submissions, now) {
  if (submissions.length < COPY_MAX_PER_WINDOW) return 0
  const oldest = submissions[submissions.length - COPY_MAX_PER_WINDOW]
  return Math.max(0, oldest + COPY_WINDOW_MS + COPY_WINDOW_MARGIN_MS - now)
}

/** Sleeps in slices so an abort lands promptly and the deadline is re-read from
 *  the wall clock instead of trusted to a single long timer. */
async function sleepUntil(target, stopRef) {
  while (Date.now() < target) {
    if (stopRef.current) return
    await new Promise((r) => setTimeout(r, Math.min(500, target - Date.now())))
  }
}

// Shopee model status. 2 (deleted) never appears in a fetched list in practice
// but is mapped rather than falling through to "unknown".
//
// Keyed by Shopee's NUMERIC enum, so these were never at risk from translation
// — but the labels themselves were English literals. They now hold a stable
// `key` resolved through t() at render, leaving the numeric lookup untouched.
const MODEL_STATUS = {
  0: { key: 'disabled', cls: 'bg-gray-100 text-gray-600' },
  1: { key: 'enabled', cls: 'bg-green-100 text-green-700' },
  2: { key: 'deleted', cls: 'bg-gray-100 text-gray-500' },
  4: { key: 'systemRejected', cls: 'bg-red-100 text-red-700' },
  5: { key: 'manualRejected', cls: 'bg-red-100 text-red-700' },
}

// Session-level status. Distinct enum from MODEL_STATUS above — a session can
// be system-rejected while its items still read as enabled.
const SESSION_STATUS = {
  0: { key: 'deleted', cls: 'bg-gray-100 text-gray-500' },
  1: { key: 'enabled', cls: 'bg-green-100 text-green-700' },
  2: { key: 'disabled', cls: 'bg-gray-100 text-gray-600' },
  3: { key: 'systemRejected', cls: 'bg-red-100 text-red-700' },
}

const UNKNOWN_STATUS_CLS = 'bg-gray-100 text-gray-600'

// Server enforces a 60s per-session cooldown (SESSION_SYNC_COOLDOWN_MS in
// api/_lib/flashSaleSync.js). Mirrored here only to grey the button out.
const SYNC_COOLDOWN_MS = 60_000

const ITEM_SELECT =
  'id, item_id, model_id, item_name, model_name, image, status, original_price, ' +
  'input_promotion_price, promotion_price_with_tax, purchase_limit, campaign_stock, ' +
  'item_stock, reject_reason, products(image_url)'

const SESSION_SELECT =
  'id, store_id, flash_sale_id, timeslot_id, status, type, start_time, end_time, ' +
  'item_count, enabled_item_count_reported, enabled_item_count_derived, enabled_model_count, ' +
  'click_count, remindme_count, observed_at, stores(shop_name)'

function pad(n) {
  return String(n).padStart(2, '0')
}

/**
 * "2026-07-27" + "20:00-00:00", with nextDay set when the window closes on the
 * following local date — the 20:00-00:00 slot ends at midnight, which reads as
 * a zero-length range without the +1 marker.
 */
function slotRange(sale) {
  const s = new Date(sale.start_time)
  const e = new Date(sale.end_time)
  const t = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const dayKey = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
  return {
    date: `${s.getFullYear()}-${pad(s.getMonth() + 1)}-${pad(s.getDate())}`,
    range: `${t(s)}-${t(e)}`,
    nextDay: dayKey(s) !== dayKey(e),
  }
}

function slotLabel(sale) {
  const { date, range, nextDay } = slotRange(sale)
  return `${date} ${range}${nextDay ? ' +1' : ''}`
}

function imageUrlFor(item) {
  // Prefer the synced product's real URL; the flash-sale endpoint only returns
  // a bare Shopee image id, which we turn into a CDN URL as a fallback.
  if (item.products?.image_url) return item.products.image_url
  if (item.image) return `https://down-my.img.susercontent.com/file/${item.image}`
  return null
}

// Live state derived from start/end times, NOT from the stored `type`. Shopee
// computes `type` at request time, so a row synced 2 minutes ago can already be
// stale — the clock is the only honest source between polls.
function liveState(sale, nowMs) {
  // Deleted or replaced on Shopee (status 0, set by the sync when Shopee stops
  // listing a session) — it will not run, so it is never Live or Upcoming.
  if (sale.status === 0) return 'expired'
  const start = new Date(sale.start_time).getTime()
  const end = new Date(sale.end_time).getTime()
  if (nowMs < start) return 'upcoming'
  if (nowMs >= end) return 'expired'
  return 'ongoing'
}

// formatDuration and formatRelative both moved to lib/i18n/datetime.js — the
// latter was a second, English-only copy of that module's formatShortAgo.

function Countdown({ sale, state, nowMs }) {
  const { t, locale } = useTranslation()
  if (state === 'ongoing') {
    const left = new Date(sale.end_time).getTime() - nowMs
    return (
      <span className="font-medium text-[#EE4D2D]">
        {t('flashDeals.endsIn', { duration: formatDuration(locale, left) })}
      </span>
    )
  }
  if (state === 'upcoming') {
    const until = new Date(sale.start_time).getTime() - nowMs
    return (
      <span className="font-medium text-[#2563EB]">
        {t('flashDeals.startsIn', { duration: formatDuration(locale, until) })}
      </span>
    )
  }
  return <span className="text-gray-400">{t('flashDeals.state.expired')}</span>
}

function Thumb({ url, className }) {
  if (url) {
    return <img src={url} alt="" className={cn('shrink-0 rounded-lg object-cover', className)} />
  }
  return (
    <div className={cn('flex shrink-0 items-center justify-center rounded-lg bg-[#EE4D2D]/10', className)}>
      <Package className="h-5 w-5 text-gray-400" />
    </div>
  )
}

/**
 * Status pill. A session that Shopee has rejected outranks its clock-derived
 * state — "Ended" on a rejected session hides the thing you actually need to
 * know, so the rejection wins the badge.
 */
function StatusBadge({ sale, state }) {
  const { t } = useTranslation()
  const rejected = sale.status === 3
  const deleted = sale.status === 0
  // `state` is a stable key from liveState(), never a display string.
  const label = rejected
    ? t('flashDeals.state.rejected')
    : deleted
      ? t('flashDeals.state.deleted')
      : t(`flashDeals.state.${state}`)

  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[10px] font-medium',
        rejected && 'bg-red-100 text-red-700',
        deleted && 'bg-gray-100 text-gray-500',
        !rejected && !deleted && state === 'ongoing' && 'bg-[#EE4D2D]/10 text-[#EE4D2D]',
        !rejected && !deleted && state === 'upcoming' && 'bg-blue-50 text-[#2563EB]',
        !rejected && !deleted && state === 'expired' && 'bg-gray-100 text-gray-500'
      )}
    >
      {label}
    </span>
  )
}

function Checkbox({ checked, onChange, label }) {
  return (
    <input
      type="checkbox"
      aria-label={label}
      checked={checked}
      onChange={(e) => onChange(e.target.checked)}
      onClick={(e) => e.stopPropagation()}
      className="h-4 w-4 shrink-0 cursor-pointer rounded border-[#E8E6E1] text-[#2563EB] accent-[#2563EB]"
    />
  )
}

/** Enabled / total items, with the expand affordance. */
function ItemCount({ sale, expanded, onToggle }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      className="flex shrink-0 items-center gap-0.5 rounded-md px-1 py-0.5 text-xs text-[#1F2937] transition-colors hover:bg-[#F3F4F6]"
    >
      <span className="tabular-nums">
        {sale.enabled_item_count_derived ?? 0} / {sale.item_count ?? 0}
      </span>
      <ChevronDown className={cn('h-3.5 w-3.5 text-gray-400 transition-transform', expanded && 'rotate-180')} />
    </button>
  )
}

function ActionIcons({ sale, nowMs, syncing, onSync, onCopy, onDetails, isTemplate, onSetTemplate, className }) {
  const { t } = useTranslation()
  // nowMs only ticks every 30s, so right after a sync it can still be BEHIND
  // observed_at — clamped at 0, otherwise the countdown briefly reads higher
  // than the cooldown itself (a 60s cooldown showing "63s").
  const since = Math.max(0, nowMs - new Date(sale.observed_at ?? 0).getTime())
  const cooling = since < SYNC_COOLDOWN_MS
  const secsLeft = Math.ceil((SYNC_COOLDOWN_MS - since) / 1000)

  const base =
    'flex h-8 w-8 items-center justify-center rounded-lg border transition-colors disabled:cursor-not-allowed'

  return (
    <div className={cn('flex shrink-0 items-center gap-1', className)}>
      <button
        type="button"
        onClick={() => onSync(sale)}
        disabled={syncing || cooling}
        title={
          cooling
            ? t('flashDeals.actions.coolingDown', { secs: secsLeft })
            : t('flashDeals.actions.refresh')
        }
        className={cn(
          base,
          syncing || cooling
            ? 'border-[#E8E6E1] bg-[#F3F4F6] text-gray-400'
            : 'border-[#E8E6E1] bg-white text-[#2563EB] hover:bg-[#2563EB]/5'
        )}
      >
        {cooling && !syncing ? (
          <span className="text-[10px] font-medium tabular-nums">{secsLeft}</span>
        ) : (
          <RefreshCw className={cn('h-4 w-4', syncing && 'animate-spin')} />
        )}
      </button>

      {/* Disabled until the 2 Aug slot-ownership test resolves. `title` carries
          the reason rather than a bare greyed-out control. */}
      <button
        type="button"
        onClick={() => onCopy(sale)}
        disabled={!COPY_ENABLED}
        title={COPY_ENABLED ? t('flashDeals.actions.copy') : t(COPY_DISABLED_HINT_KEY)}
        className={cn(
          base,
          COPY_ENABLED
            ? 'border-[#E8E6E1] bg-white text-[#2563EB] hover:bg-[#2563EB]/5'
            : 'border-[#E8E6E1] bg-[#F3F4F6] text-gray-300'
        )}
      >
        <CopyIcon className="h-4 w-4" />
      </button>

      {/* Auto-renew template: copied in full by every auto-renew. Opens a
          confirm dialog; filled when this session is the current template. */}
      <button
        type="button"
        onClick={() => onSetTemplate(sale)}
        title={
          isTemplate ? t('flashDeals.autoRenew.templateCurrent') : t('flashDeals.autoRenew.templateSet')
        }
        aria-label={t('flashDeals.autoRenew.templateSet')}
        className={cn(
          base,
          isTemplate
            ? 'border-green-200 bg-green-50 text-green-700 hover:bg-green-100'
            : 'border-[#E8E6E1] bg-white text-[#2563EB] hover:bg-[#2563EB]/5'
        )}
      >
        {isTemplate ? <BookmarkCheck className="h-4 w-4" /> : <Bookmark className="h-4 w-4" />}
      </button>

      <button
        type="button"
        onClick={() => onDetails(sale)}
        title={t('flashDeals.actions.details')}
        className={cn(base, 'border-[#E8E6E1] bg-white text-gray-500 hover:bg-[#F3F4F6]')}
      >
        <ChevronRight className="h-4 w-4" />
      </button>
    </div>
  )
}

/**
 * One session. Renders TWO layouts from one set of props rather than a single
 * layout that scrolls sideways:
 *   - md+  : a true table row on the shared grid template
 *   - <md  : a three-line stack, because nine columns cannot fit 390px without
 *            either truncating text or introducing horizontal scroll
 * Both are always in the DOM; only one is displayed at a time.
 */
const GRID_COLS =
  'md:grid-cols-[28px_minmax(0,1fr)_132px_88px_60px_60px_92px_52px_152px]'

function SessionRow({
  sale,
  state,
  nowMs,
  selected,
  onSelect,
  expanded,
  onToggleExpand,
  syncing,
  onSync,
  onCopy,
  onDetails,
  autoRenew,
  onAutoRenew,
  renewAttempt,
  isTemplate,
  onSetTemplate,
}) {
  const { t } = useTranslation()
  const { date, range, nextDay } = slotRange(sale)

  const timeBlock = (
    <span className="flex items-baseline gap-1.5">
      <span className="text-sm font-medium tabular-nums text-[#1F2937]">{date}</span>
      <span className="text-sm tabular-nums text-[#1F2937]">{range}</span>
      {nextDay && (
        <span
          title={t('flashDeals.endsNextDay')}
          className="rounded bg-[#F3F4F6] px-1 text-[10px] font-medium text-gray-500"
        >
          +1
        </span>
      )}
      <RenewedMark attempt={renewAttempt} />
    </span>
  )

  return (
    <div className="border-b border-[#E8E6E1] last:border-b-0">
      {/* ---------------------------- desktop ---------------------------- */}
      <div className={cn('hidden items-center gap-3 px-3 py-2.5 md:grid', GRID_COLS)}>
        <Checkbox
          checked={selected}
          onChange={onSelect}
          label={t('flashDeals.selectSlot', { slot: `${date} ${range}` })}
        />

        <div className="min-w-0">
          {timeBlock}
          <p className="truncate text-xs text-[#6B7280]">
            {sale.stores?.shop_name ?? t('flashDeals.unknownStore')}
          </p>
        </div>

        <span className="truncate font-mono text-[11px] text-gray-400">{sale.flash_sale_id}</span>

        <ItemCount sale={sale} expanded={expanded} onToggle={onToggleExpand} />

        <span className="flex items-center gap-1 text-xs tabular-nums text-[#6B7280]">
          <Eye className="h-3.5 w-3.5 shrink-0" /> {sale.click_count ?? 0}
        </span>
        <span className="flex items-center gap-1 text-xs tabular-nums text-[#6B7280]">
          <Bell className="h-3.5 w-3.5 shrink-0" /> {sale.remindme_count ?? 0}
        </span>

        <StatusBadge sale={sale} state={state} />

        <Switch checked={autoRenew} onCheckedChange={onAutoRenew} className="scale-90" />

        <ActionIcons
          sale={sale}
          nowMs={nowMs}
          syncing={syncing}
          onSync={onSync}
          onCopy={onCopy}
          onDetails={onDetails}
          isTemplate={isTemplate}
          onSetTemplate={onSetTemplate}
          className="justify-end"
        />
      </div>

      {/* ----------------------------- mobile ---------------------------- */}
      <div className="flex flex-col gap-1.5 px-3 py-2.5 md:hidden">
        <div className="flex items-center gap-2">
          <Checkbox
            checked={selected}
            onChange={onSelect}
            label={t('flashDeals.selectSlot', { slot: `${date} ${range}` })}
          />
          <div className="min-w-0 flex-1">{timeBlock}</div>
          <StatusBadge sale={sale} state={state} />
        </div>

        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 pl-6 text-xs text-[#6B7280]">
          <span className="max-w-[40%] truncate">
            {sale.stores?.shop_name ?? t('flashDeals.unknownStore')}
          </span>
          <ItemCount sale={sale} expanded={expanded} onToggle={onToggleExpand} />
          <span className="flex items-center gap-1 tabular-nums">
            <Eye className="h-3.5 w-3.5 shrink-0" /> {sale.click_count ?? 0}
          </span>
          <span className="flex items-center gap-1 tabular-nums">
            <Bell className="h-3.5 w-3.5 shrink-0" /> {sale.remindme_count ?? 0}
          </span>
        </div>

        <div className="flex items-center justify-between gap-2 pl-6">
          <label className="flex items-center gap-1.5 text-[11px] text-[#6B7280]">
            <Repeat className="h-3.5 w-3.5 shrink-0 text-gray-400" />
            {t('flashDeals.autoRenew.short')}
            <Switch checked={autoRenew} onCheckedChange={onAutoRenew} className="scale-90" />
          </label>
          <ActionIcons
            sale={sale}
            nowMs={nowMs}
            syncing={syncing}
            onSync={onSync}
            onCopy={onCopy}
            onDetails={onDetails}
            isTemplate={isTemplate}
            onSetTemplate={onSetTemplate}
          />
        </div>
      </div>
    </div>
  )
}

function ItemRow({ item }) {
  const { t } = useTranslation()
  const orig = Number(item.original_price)
  const promo = Number(item.input_promotion_price)
  const withTax = Number(item.promotion_price_with_tax)
  const pct = orig > 0 && promo > 0 ? Math.round(((orig - promo) / orig) * 100) : null
  const status = MODEL_STATUS[item.status]
  const statusLabel = status
    ? t(`flashDeals.modelStatus.${status.key}`)
    : t('flashDeals.unknownStatusCode', { code: item.status })
  // Shopee's criteria (get_item_criteria, criteria_id 12, category "All") require
  // min 10% off. Flagged rather than hidden: a variant sitting under the floor
  // is the reason a session gets rejected, and that should be visible here.
  const underDiscountFloor = pct != null && pct < 10

  return (
    <div className="flex items-start gap-3 border-b border-[#ECECEC] py-3 last:border-b-0">
      <Thumb url={imageUrlFor(item)} className="h-12 w-12" />
      <div className="min-w-0 flex-1">
        {/* item_name / model_name are Shopee DATA — untouched. */}
        <p className="truncate text-sm text-[#1F2937]">
          {item.item_name ?? t('flashDeals.untitledItem')}
        </p>
        <p className="truncate text-xs text-[#6B7280]">{item.model_name ?? '—'}</p>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
          {promo > 0 && (
            <span className="text-sm font-semibold text-[#EE4D2D]">RM {promo.toFixed(2)}</span>
          )}
          {orig > 0 && (
            <span className="text-xs text-gray-400 line-through">RM {orig.toFixed(2)}</span>
          )}
          {pct > 0 && (
            <span
              className={cn(
                'rounded px-1.5 py-0.5 text-[10px] font-medium',
                underDiscountFloor
                  ? 'bg-yellow-100 text-yellow-800'
                  : 'bg-[#EE4D2D]/10 text-[#EE4D2D]'
              )}
            >
              -{pct}%{underDiscountFloor && ` · ${t('flashDeals.underDiscountFloor')}`}
            </span>
          )}
        </div>
        {/* promotion_price_with_tax has been synced since day one but was never
            surfaced. Only shown when it actually differs from the input price. */}
        {withTax > 0 && Math.abs(withTax - promo) >= 0.01 && (
          <p className="mt-1 text-[11px] text-gray-500">
            {t('flashDeals.buyerPaysInclTax')}: RM {withTax.toFixed(2)}
          </p>
        )}
        {/* Quota, NOT "stock left" — Shopee does not expose units sold, and
            campaign_stock never decrements. See the note at the top of this file. */}
        <p className="mt-1 text-[11px] text-gray-500">
          {t('flashDeals.promoQuota')}: {item.campaign_stock ?? 0}
          {item.purchase_limit > 0 &&
            ` · ${t('flashDeals.maxPerBuyer', { limit: item.purchase_limit })}`}
        </p>
        {/* Live product stock at last poll — deliberately labelled as such, NOT
            as campaign stock remaining, which this is not. */}
        {item.item_stock != null && (
          <p className="mt-0.5 text-[11px] text-gray-400">
            {t('flashDeals.productStockNow')}: {item.item_stock}
            {item.item_stock === 0 && ` · ${t('flashDeals.outOfStock')}`}
          </p>
        )}
        {item.reject_reason && <p className="mt-1 text-[11px] text-red-600">{item.reject_reason}</p>}
      </div>
      <span
        className={cn(
          'shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium',
          status?.cls ?? UNKNOWN_STATUS_CLS
        )}
      >
        {statusLabel}
      </span>
    </div>
  )
}

function SessionDetails({ sale, nowMs }) {
  const { t, locale } = useTranslation()
  const status = SESSION_STATUS[sale.status]
  const statusLabel = status
    ? t(`flashDeals.sessionStatus.${status.key}`)
    : t('flashDeals.unknownStatusCode', { code: sale.status })
  // item_count is Shopee's own figure; the derived count comes from the items
  // endpoint. They disagree on expired sessions (Shopee reports
  // enabled_item_count=0 while the items endpoint still returns enabled models),
  // which is why both are shown rather than one being picked silently.
  const reported = sale.enabled_item_count_reported
  const derived = sale.enabled_item_count_derived
  const countsDisagree = reported != null && derived != null && reported !== derived

  return (
    <div className="border-b border-[#ECECEC] py-3">
      <div className="mb-2 flex items-center gap-2">
        <span
          className={cn(
            'rounded-full px-2 py-0.5 text-[10px] font-medium',
            status?.cls ?? UNKNOWN_STATUS_CLS
          )}
        >
          {statusLabel}
        </span>
        <span className="text-[11px] text-gray-400">
          {t('flashDeals.syncedAgo', {
            ago: formatShortAgoFrom(locale, sale.observed_at, nowMs),
          })}
        </span>
      </div>

      <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[11px]">
        <div className="flex justify-between gap-2">
          <dt className="text-gray-500">{t('flashDeals.details.itemsInSlot')}</dt>
          <dd className="text-[#1F2937]">{sale.item_count ?? 0}</dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-gray-500">{t('flashDeals.details.enabledItems')}</dt>
          <dd className="text-[#1F2937]">{derived ?? 0}</dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-gray-500">{t('flashDeals.details.variants')}</dt>
          <dd className="text-[#1F2937]">{sale.enabled_model_count ?? 0}</dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-gray-500">{t('flashDeals.details.shopeeReports')}</dt>
          <dd className={cn(countsDisagree ? 'text-yellow-700' : 'text-[#1F2937]')}>
            {reported ?? '—'}
          </dd>
        </div>
        <div className="col-span-2 flex justify-between gap-2">
          <dt className="text-gray-500">{t('flashDeals.details.flashSaleId')}</dt>
          <dd className="font-mono text-[10px] text-gray-500">{sale.flash_sale_id}</dd>
        </div>
        <div className="col-span-2 flex justify-between gap-2">
          <dt className="text-gray-500">{t('flashDeals.details.timeslotId')}</dt>
          <dd className="font-mono text-[10px] text-gray-500">{sale.timeslot_id ?? '—'}</dd>
        </div>
      </dl>

      {countsDisagree && (
        <p className="mt-2 text-[11px] text-yellow-700">
          {t('flashDeals.countsDisagree', { reported, derived })}
        </p>
      )}
    </div>
  )
}

// Mirrors MAX_CONSECUTIVE_FAILURES in api/_lib/flashAutoRenew.js.
const AUTO_RENEW_MAX_FAILURES = 3

const RENEW_STATUS_CLS = {
  success: 'text-green-700',
  partial: 'text-yellow-700',
  unverified: 'text-yellow-700',
  pending: 'text-gray-500',
  rejected: 'text-red-700',
  error: 'text-red-700',
}

// "Partial · 4/10 items" when the attempt recorded counts vs the template.
function renewStatusText(t, attempt) {
  const status = t(`flashDeals.autoRenew.status.${attempt.status}`)
  if (attempt.template_item_count == null || attempt.enabled_item_count == null) return status
  return `${status} · ${t('flashDeals.autoRenew.itemsOf', {
    got: attempt.enabled_item_count,
    total: attempt.template_item_count,
  })}`
}

// Top reasons first, e.g. "Price not lowest (3); Stock too low (1)".
function rejectionSummary(rejections, max = 3) {
  const counts = new Map()
  for (const r of rejections ?? []) counts.set(r.reason, (counts.get(r.reason) ?? 0) + 1)
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([reason, n]) => `${reason} (${n})`)
    .join('; ')
}

// Small marker on a session that auto-renew created. Its result is the copy's
// own read-back verdict, recorded in flash_sale_renew_attempts.
function RenewedMark({ attempt }) {
  const { t, locale } = useTranslation()
  if (!attempt) return null
  const label = t('flashDeals.autoRenew.badge', {
    when: formatDateTime(locale, attempt.created_at),
    status: renewStatusText(t, attempt),
  })
  return (
    <span title={label} aria-label={label} className={cn('shrink-0', RENEW_STATUS_CLS[attempt.status])}>
      <Repeat className="h-3 w-3" />
    </span>
  )
}

// The switch is PER STORE (flash_sale_auto_renew): sessions are deleted 7 days
// after they end, so a per-session flag would vanish with its session. Every
// row of the store shows and flips the same setting.
function AutoRenewRow({ sale, rule, attempt, template, onChange, onSetTemplate }) {
  const { t, locale } = useTranslation()
  const enabled = !!rule?.enabled
  const paused = enabled && (rule?.consecutive_failures ?? 0) >= AUTO_RENEW_MAX_FAILURES
  return (
    <div className="border-b border-[#ECECEC] py-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 text-sm text-[#1F2937]">
            <Repeat className="h-3.5 w-3.5 text-gray-400" />
            {t('flashDeals.autoRenew.title', { store: sale.stores?.shop_name ?? '' })}
          </p>
          <p className="mt-0.5 text-[11px] text-gray-500">{t('flashDeals.autoRenew.description')}</p>
        </div>
        <Switch checked={enabled} onCheckedChange={onChange} />
      </div>

      <p className="mt-1.5 text-[11px] text-gray-500">
        {rule?.last_run_at ? (
          <>
            {t('flashDeals.autoRenew.lastRun', { when: formatDateTime(locale, rule.last_run_at) })}{' '}
            <span className={RENEW_STATUS_CLS[rule.last_status]}>
              {t(`flashDeals.autoRenew.status.${rule.last_status}`)}
            </span>
          </>
        ) : (
          t('flashDeals.autoRenew.neverRun')
        )}
      </p>
      {rule?.last_message && rule.last_status !== 'success' && (
        <p className="mt-0.5 break-words font-mono text-[10px] text-gray-400">{rule.last_message}</p>
      )}
      {paused && (
        <p className="mt-1 text-[11px] text-red-700">
          {t('flashDeals.autoRenew.paused', { count: rule.consecutive_failures })}
        </p>
      )}
      {attempt && (
        <p className="mt-1 text-[11px] text-gray-500">
          {t('flashDeals.autoRenew.sessionRenewed', {
            when: formatDateTime(locale, attempt.created_at),
          })}{' '}
          <span className={RENEW_STATUS_CLS[attempt.status]}>{renewStatusText(t, attempt)}</span>
        </p>
      )}
      {attempt?.rejections?.length > 0 && (
        <p className="mt-0.5 break-words text-[11px] text-yellow-700">
          {t('flashDeals.autoRenew.skippedReasons', { reasons: rejectionSummary(attempt.rejections) })}
        </p>
      )}

      <div className="mt-2 flex items-center justify-between gap-3">
        <p className="min-w-0 text-[11px] text-gray-500">
          {template
            ? t('flashDeals.autoRenew.templateSummary', { count: template.item_count })
            : t('flashDeals.autoRenew.templateNoneShort')}
          {template && String(template.source_flash_sale_id) === String(sale.flash_sale_id) && (
            <span className="ml-1 text-green-700">· {t('flashDeals.autoRenew.templateThis')}</span>
          )}
        </p>
        <button
          type="button"
          onClick={() => onSetTemplate(sale)}
          className="flex shrink-0 items-center gap-1 rounded-lg border border-[#E8E6E1] bg-white px-2 py-1 text-[11px] text-[#2563EB] hover:bg-[#2563EB]/5"
        >
          <Bookmark className="h-3.5 w-3.5" />
          {t('flashDeals.autoRenew.templateSet')}
        </button>
      </div>
    </div>
  )
}

/** Confirm step for "Set as auto-renew template". */
function TemplateConfirmDialog({ sale, current, saving, onCancel, onConfirm }) {
  const { t } = useTranslation()
  return (
    <Dialog open={!!sale} onOpenChange={(open) => !open && !saving && onCancel()}>
      {/* bg-white: see SlotPickerDialog for why bg-popover is not used. */}
      <DialogContent className="border border-[#E8E6E1] bg-white p-4 shadow-xl sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-sm text-[#1F2937]">
            {t('flashDeals.autoRenew.templateConfirmTitle')}
          </DialogTitle>
          <DialogDescription className="text-xs text-[#6B7280]">
            {sale &&
              t('flashDeals.autoRenew.templateConfirmBody', {
                store: sale.stores?.shop_name ?? '',
                slot: slotLabel(sale),
                count: sale.item_count ?? '?',
              })}
          </DialogDescription>
        </DialogHeader>
        {current && (
          <p className="text-xs text-[#6B7280]">
            {t('flashDeals.autoRenew.templateConfirmReplace', { count: current.item_count })}
          </p>
        )}
        <div className="mt-2 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={saving}
            className="rounded-xl border border-[#E8E6E1] bg-white px-4 py-2 text-sm text-[#1F2937] disabled:opacity-50"
          >
            {t('flashDeals.autoRenew.templateCancel')}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={saving}
            className="flex items-center gap-1.5 rounded-xl bg-[#2563EB] px-4 py-2 text-sm font-medium text-white active:bg-[#2563EB]/90 disabled:opacity-60"
          >
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            {t('flashDeals.autoRenew.templateConfirm')}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

/**
 * One slot's outcome within a batch. Success is NEVER inferred from the write
 * call — add_shop_flash_sale_items returns an empty body — so everything here
 * comes from the server's read-back diff, and anything short of an exact match
 * is shown as PARTIAL with the offending models named.
 *
 * Deliberately renders ONE slot. Outcomes are never merged across slots: a
 * batch where 3 of 5 landed cleanly has no honest single-line summary, and the
 * two that didn't are the whole reason to look.
 */
function CopySlotResult({ entry, tickMs }) {
  const { t } = useTranslation()
  const result = entry.result
  // 'failed' means we hold no verdict at all — distinct from 'unverified',
  // which means the session exists but its contents could not be read back.
  const status = result?.status ?? (entry.error ? 'failed' : null)
  const ok = status === 'success'

  const tone = ok
    ? 'border-green-200 bg-green-50'
    : status === 'failed'
      ? 'border-red-200 bg-red-50'
      : status
        ? 'border-yellow-300 bg-yellow-50'
        : 'border-[#E8E6E1] bg-white'

  const secsLeft =
    entry.waitUntil != null ? Math.max(0, Math.ceil((entry.waitUntil - tickMs) / 1000)) : 0

  return (
    <div className={cn('rounded-xl border p-3 text-xs', tone)}>
      <div className="flex items-start justify-between gap-2">
        <span className="min-w-0 flex-1 truncate text-[11px] font-medium tabular-nums text-[#1F2937]">
          {entry.label}
        </span>
        {entry.state === 'running' && (
          <span className="flex shrink-0 items-center gap-1 text-[10px] text-[#2563EB]">
            <Loader2 className="h-3 w-3 animate-spin" /> {t('flashDeals.copy.copying')}
          </span>
        )}
        {entry.state === 'waiting' && (
          <span className="shrink-0 text-[10px] tabular-nums text-[#6B7280]">
            {/* waitReason is a stable internal key. */}
            {entry.waitReason === 'lock'
              ? t('flashDeals.copy.waitingForLock')
              : t('flashDeals.copy.rateLimit')}{' '}
            · {secsLeft}s
          </span>
        )}
        {entry.state === 'queued' && (
          <span className="shrink-0 text-[10px] text-gray-400">{t('flashDeals.copy.queued')}</span>
        )}
        {entry.state === 'skipped' && (
          <span className="shrink-0 text-[10px] text-gray-400">{t('flashDeals.copy.skipped')}</span>
        )}
      </div>

      {entry.state === 'waiting' && entry.waitReason === 'lock' && (
        <p className="mt-1 text-[11px] text-gray-600">{t('flashDeals.copy.lockHeldNote')}</p>
      )}

      {status && (
        <p
          className={cn(
            'mt-1 font-medium',
            ok ? 'text-green-800' : status === 'failed' ? 'text-red-800' : 'text-yellow-900'
          )}
        >
          {ok
            ? t('flashDeals.copy.verdictCopied', {
                persisted: result.persistedCount,
                sent: result.sentCount,
              })
            : status === 'failed'
              ? t('flashDeals.copy.verdictFailed')
              : t(
                  status === 'unverified'
                    ? 'flashDeals.copy.verdictUnverified'
                    : 'flashDeals.copy.verdictPartial',
                  { persisted: result.persistedCount ?? '?', sent: result.sentCount }
                )}
        </p>
      )}

      {entry.error && <p className="mt-1 text-[11px] text-red-700">{entry.error}</p>}

      {/* The request went out but no verdict came back, so a session may or may
          not exist on this slot. Saying "failed" here would invite a retry that
          silently creates a duplicate. */}
      {entry.uncertain && (
        <p className="mt-1.5 text-[11px] text-red-700">{t('flashDeals.copy.uncertainNote')}</p>
      )}

      {result && (
        <p className="mt-1 text-[11px] text-gray-600">
          {t('flashDeals.copy.newFlashSale')} <span className="font-mono">{result.flashSaleId}</span>{' '}
          {t('flashDeals.copy.onSlot')} <span className="font-mono">{result.timeslotId}</span>
        </p>
      )}

      {/* addError / readBackError are Shopee's own text — passed through. */}
      {result?.addError && (
        <p className="mt-1.5 text-[11px] text-red-700">
          {t('flashDeals.copy.addCallReported')}: {result.addError}
        </p>
      )}
      {result?.readBackError && (
        <p className="mt-1.5 text-[11px] text-red-700">
          {t('flashDeals.copy.readBackFailed', { error: result.readBackError })}
        </p>
      )}

      {result?.missing?.length > 0 && (
        <div className="mt-2">
          <p className="text-[11px] font-medium text-yellow-900">
            {t('flashDeals.copy.notPersisted', { count: result.missing.length })}
          </p>
          <ul className="mt-0.5 space-y-0.5">
            {result.missing.map((m) => (
              <li key={m.key} className="font-mono text-[10px] text-gray-600">
                {m.key} @ RM {Number(m.price).toFixed(2)}
              </li>
            ))}
          </ul>
        </div>
      )}

      {result?.priceMismatches?.length > 0 && (
        <div className="mt-2">
          <p className="text-[11px] font-medium text-yellow-900">
            {t('flashDeals.copy.priceDrift', { count: result.priceMismatches.length })}
          </p>
          <ul className="mt-0.5 space-y-0.5">
            {result.priceMismatches.map((m) => (
              <li key={m.key} className="font-mono text-[10px] text-gray-600">
                {m.key}: {t('flashDeals.copy.sentGot', {
                  sent: Number(m.sent).toFixed(2),
                  got: Number(m.persisted).toFixed(2),
                })}
              </li>
            ))}
          </ul>
        </div>
      )}

      {result?.stockMismatches?.length > 0 && (
        <div className="mt-2">
          <p className="text-[11px] font-medium text-yellow-900">
            {t('flashDeals.copy.quotaDrift', { count: result.stockMismatches.length })}
          </p>
          <ul className="mt-0.5 space-y-0.5">
            {result.stockMismatches.map((m) => (
              <li key={m.key} className="font-mono text-[10px] text-gray-600">
                {m.key}: {t('flashDeals.copy.sentGot', { sent: m.sent, got: m.persisted })}
              </li>
            ))}
          </ul>
        </div>
      )}

      {result?.rejected?.length > 0 && (
        <div className="mt-2">
          <p className="text-[11px] font-medium text-red-700">
            {t('flashDeals.copy.rejectedByShopee', { count: result.rejected.length })}
          </p>
          <ul className="mt-0.5 space-y-0.5">
            {result.rejected.map((m) => (
              <li key={m.key} className="text-[10px] text-red-700">
                <span className="font-mono">{m.key}</span>
                {m.modelName ? ` (${m.modelName})` : ''} —{' '}
                {m.reason ?? t('flashDeals.unknownStatusCode', { code: m.status })}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

/**
 * "Whole day" row shown above the first slot of each date in the picker.
 * Checked when every free slot on that date is picked, half-checked when some
 * are. Disabled at the cap unless the day is already fully picked (so it can
 * still be cleared), and when the date has no free slot left.
 */
function DayHeader({ date, ids, picked, atCap, onToggle }) {
  const { t } = useTranslation()
  const count = ids.reduce((n, id) => n + (picked.has(id) ? 1 : 0), 0)
  const all = ids.length > 0 && count === ids.length
  const some = count > 0 && !all
  const disabled = ids.length === 0 || (atCap && !all)

  return (
    <label
      className={cn(
        'flex items-center gap-2.5 border-b border-[#ECECEC] bg-[#F9FAFB] px-3 py-2 first:rounded-t-xl',
        disabled ? 'opacity-45' : 'cursor-pointer active:bg-[#F3F4F6]'
      )}
    >
      <input
        type="checkbox"
        checked={all}
        ref={(el) => {
          if (el) el.indeterminate = some
        }}
        disabled={disabled}
        onChange={() => onToggle(date)}
        aria-label={t('flashDeals.picker.selectDay', { date })}
        className="h-5 w-5 shrink-0 rounded border-[#E8E6E1] accent-[#2563EB] disabled:cursor-not-allowed"
      />
      <span className="text-xs font-medium tabular-nums text-[#1F2937]">{date}</span>
      <span className="ml-auto shrink-0 text-[11px] text-[#2563EB]">
        {t('flashDeals.picker.wholeDay', { count: ids.length })}
      </span>
    </label>
  )
}

/**
 * Multi-select slot picker, opened over the Copy sheet.
 *
 * Checkboxes rather than a native multi-select: at 390px a native multiple
 * <select> collapses to a control that can't be operated one-handed and gives
 * no room for the risk grouping, which is the whole point of this screen.
 *
 * Slots are grouped by lead time (see RISK_BUCKETS) but stay in chronological
 * order inside each group, so picking is still predictable.
 */
function SlotPickerDialog({ open, onOpenChange, slots, consumedSlotIds, selected, onConfirm, nowMs, slotNotes }) {
  const { t, locale } = useTranslation()
  // Seeded once per mount. The caller remounts this component each time it
  // opens (see pickerSeq), which is what makes reopening to adjust a choice
  // start from the current selection instead of from empty — and it does so
  // without an effect that would re-seed mid-edit.
  const [picked, setPicked] = useState(() => new Set(selected))

  const groups = useMemo(() => {
    const out = { near: [], mid: [], far: [] }
    for (const s of slots ?? []) out[slotRisk(s, nowMs)].push(s)
    return out
  }, [slots, nowMs])

  // Free slot ids per local date, chronological. A day can straddle two risk
  // buckets (the 48h / 7-day lines fall mid-day), so "whole day" is computed
  // across all buckets: picking a day means every free slot on that date.
  // Slots copied this session (consumedSlotIds) are excluded — they can't be
  // picked one by one either.
  const dayIds = useMemo(() => {
    const out = new Map()
    const sorted = [...(slots ?? [])].sort(
      (a, b) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime()
    )
    for (const s of sorted) {
      const id = String(s.timeslot_id)
      if (consumedSlotIds.has(id)) continue
      const { date } = slotRange(s)
      if (!out.has(date)) out.set(date, [])
      out.get(date).push(id)
    }
    return out
  }, [slots, consumedSlotIds])

  const atCap = picked.size >= COPY_MAX_SLOTS

  // Select every free slot on one date (up to the cap, earliest first), or
  // clear them all if the whole day is already picked.
  const toggleDay = useCallback(
    (date) => {
      const ids = dayIds.get(date) ?? []
      setPicked((prev) => {
        const out = new Set(prev)
        const all = ids.length > 0 && ids.every((id) => out.has(id))
        if (all) {
          for (const id of ids) out.delete(id)
        } else {
          for (const id of ids) {
            if (out.size >= COPY_MAX_SLOTS) break
            out.add(id)
          }
        }
        return out
      })
    },
    [dayIds]
  )

  const toggle = useCallback((id, next) => {
    setPicked((prev) => {
      const out = new Set(prev)
      if (next) {
        if (out.size >= COPY_MAX_SLOTS) return prev
        out.add(id)
      } else {
        out.delete(id)
      }
      return out
    })
  }, [])

  const estMs = estimateBatchMs(picked.size)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* bg-white, not the bg-popover DialogContent defaults to: `popover` is
          absent from tailwind.config.js's color map, so that class compiles to
          nothing and the popup renders transparent over the sheet behind it.
          Every SheetContent in this app hardcodes bg-white for the same reason. */}
      <DialogContent className="grid max-h-[85vh] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden border border-[#E8E6E1] bg-white p-0 shadow-xl sm:max-w-md">
        <DialogHeader className="border-b border-[#E8E6E1] px-4 py-3 pr-12">
          <DialogTitle className="text-sm text-[#1F2937]">
            {t('flashDeals.picker.title')}
          </DialogTitle>
          <DialogDescription className="text-[11px] text-[#6B7280]">
            {t('flashDeals.picker.description', { max: COPY_MAX_SLOTS })}
          </DialogDescription>
        </DialogHeader>

        <div className="overflow-y-auto px-4 py-3">
          {slots === null ? (
            <div className="space-y-1.5">
              {Array.from({ length: 6 }).map((_, i) => (
                <Skeleton key={i} className="h-10 w-full rounded-lg" />
              ))}
            </div>
          ) : slots.length === 0 ? (
            <p className="py-6 text-center text-xs text-gray-400">
              {t('flashDeals.picker.noFreeSlots')}
            </p>
          ) : (
            RISK_BUCKETS.map((bucket) => {
              const rows = groups[bucket.key]
              if (rows.length === 0) return null
              return (
                <div key={bucket.key} className="mb-4 last:mb-0">
                  <div className="mb-1.5 flex items-center gap-1.5">
                    <span className={cn('h-2 w-2 shrink-0 rounded-full', bucket.dot)} />
                    <span className={cn('text-[11px] font-medium', bucket.text)}>
                      {t(`flashDeals.risk.${bucket.key}.label`)}
                    </span>
                    <span className="text-[10px] text-gray-400">({rows.length})</span>
                  </div>
                  <p className="mb-1.5 text-[10px] leading-snug text-gray-500">
                    {t(`flashDeals.risk.${bucket.key}.note`)}
                  </p>

                  <div className="rounded-xl border border-[#E8E6E1] bg-white">
                    {rows.map((s, i) => {
                      const id = String(s.timeslot_id)
                      const { date, range, nextDay } = slotRange(s)
                      const firstOfDay = i === 0 || slotRange(rows[i - 1]).date !== date
                      // Copied this session but not yet re-synced, so the
                      // server's occupancy guard still reads it as free —
                      // see consumedSlotIds in FlashDeals.
                      const consumed = consumedSlotIds.has(id)
                      const checked = picked.has(id)
                      const blocked = consumed || (!checked && atCap)

                      const dayHeader = firstOfDay ? (
                        <DayHeader
                          key={`day-${date}`}
                          date={date}
                          ids={dayIds.get(date) ?? []}
                          picked={picked}
                          atCap={atCap}
                          onToggle={toggleDay}
                        />
                      ) : null

                      return [
                        dayHeader,
                        <label
                          key={id}
                          className={cn(
                            'flex items-center gap-2.5 border-b border-[#ECECEC] px-3 py-3 last:border-b-0',
                            blocked ? 'opacity-45' : 'cursor-pointer active:bg-[#F3F4F6]',
                            checked && 'bg-[#2563EB]/5'
                          )}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={blocked}
                            onChange={(e) => toggle(id, e.target.checked)}
                            className="h-5 w-5 shrink-0 rounded border-[#E8E6E1] accent-[#2563EB] disabled:cursor-not-allowed"
                          />
                          <span className={cn('h-2 w-2 shrink-0 rounded-full', bucket.dot)} />
                          <span className="text-xs tabular-nums text-[#1F2937]">{date}</span>
                          <span className="text-xs tabular-nums text-[#1F2937]">{range}</span>
                          {nextDay && (
                            <span className="rounded bg-[#F3F4F6] px-1 text-[10px] text-gray-500">
                              +1
                            </span>
                          )}
                          {consumed ? (
                            <span className="ml-auto shrink-0 text-[10px] text-gray-500">
                              {t('flashDeals.picker.justCopied')}
                            </span>
                          ) : (
                            slotNotes?.get(id) && (
                              <span className="ml-auto shrink-0 text-[10px] text-yellow-800">
                                {slotNotes.get(id)}
                              </span>
                            )
                          )}
                        </label>,
                      ]
                    })}
                  </div>
                </div>
              )
            })
          )}
        </div>

        <div className="border-t border-[#E8E6E1] bg-white px-4 py-3">
          <div className="mb-2 flex items-baseline justify-between gap-2">
            <span className="text-[11px] text-[#6B7280]">
              {t('flashDeals.picker.selectedCount', {
                picked: picked.size,
                max: COPY_MAX_SLOTS,
              })}
            </span>
            {picked.size > COPY_MAX_PER_WINDOW && (
              <span className="text-[10px] text-[#6B7280]">
                {t('flashDeals.picker.estimate', {
                  duration: formatDuration(locale, estMs),
                  perMin: COPY_MAX_PER_WINDOW,
                })}
              </span>
            )}
          </div>
          {atCap && (
            <p className="mb-2 text-[10px] text-gray-500">
              {t('flashDeals.picker.atCap', { max: COPY_MAX_SLOTS })}
            </p>
          )}
          <button
            type="button"
            onClick={() => onConfirm([...picked])}
            disabled={picked.size === 0}
            className={cn(
              'w-full rounded-xl px-4 py-2.5 text-sm font-medium transition-colors',
              picked.size === 0
                ? 'cursor-not-allowed bg-[#F3F4F6] text-gray-400'
                : 'bg-[#2563EB] text-white active:bg-[#2563EB]/90'
            )}
          >
            {picked.size > 0
              ? t('flashDeals.picker.confirmCount', { count: picked.size })
              : t('flashDeals.picker.confirmEmpty')}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

/**
 * One other store's copy plan: how many variants map onto its own listings,
 * and each one left out with the reason. Nothing here writes anything.
 */
function StorePlan({ store, plan, slotCount, chosenCount, onRetry }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)

  if (!plan || plan.loading) {
    return (
      <div className="mt-4 rounded-xl border border-[#E8E6E1] bg-white p-3">
        <p className="text-xs font-medium text-[#1F2937]">{store.shop_name}</p>
        <p className="mt-1 flex items-center gap-1.5 text-[11px] text-gray-500">
          <Loader2 className="h-3 w-3 animate-spin" /> {t('flashDeals.copy.planLoadingLong')}
        </p>
      </div>
    )
  }
  if (plan.error) {
    return (
      <div className="mt-4 rounded-xl border border-red-200 bg-red-50 p-3">
        <p className="text-xs font-medium text-red-700">
          {store.shop_name}: {t('flashDeals.copy.planError')}
        </p>
        <p className="mt-0.5 text-[11px] text-red-700">{plan.error}</p>
        <button
          type="button"
          onClick={onRetry}
          className="mt-2 text-[11px] font-medium text-red-700 underline underline-offset-2"
        >
          {t('flashDeals.copy.retry')}
        </button>
      </div>
    )
  }

  const { items, counts, notes } = plan.data
  const left = items.flatMap((item) =>
    item.models.filter((m) => m.skip).map((m) => ({ item, m }))
  )
  const nothing = counts.variantsReady === 0

  return (
    <div className={cn('mt-4 rounded-xl border p-3', nothing ? 'border-yellow-300 bg-yellow-50' : 'border-[#E8E6E1] bg-white')}>
      <p className="text-xs font-medium text-[#1F2937]">{store.shop_name}</p>
      <p className="mt-0.5 text-[11px] text-[#1F2937]">
        {nothing
          ? t('flashDeals.copy.planNothing')
          : t('flashDeals.copy.planSummary', {
              items: counts.itemsReady,
              totalItems: counts.items,
              variants: counts.variantsReady,
              totalVariants: counts.variants,
            })}
      </p>
      {chosenCount > 0 && !nothing && (
        <p className="mt-0.5 text-[11px] text-gray-500">
          {slotCount === chosenCount
            ? t('flashDeals.copy.planSlotsAll', { count: slotCount })
            : t('flashDeals.copy.planSlotsSome', { count: slotCount, total: chosenCount })}
        </p>
      )}
      {(notes ?? []).map((n) => (
        <p key={n} className="mt-0.5 text-[10px] text-yellow-800">{n}</p>
      ))}
      <p className="mt-0.5 text-[10px] text-gray-500">{t('flashDeals.copy.planPricesNote')}</p>
      {left.length > 0 && (
        <>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className="mt-2 flex items-center gap-1 text-[11px] font-medium text-[#2563EB]"
          >
            <ChevronRight className={cn('h-3.5 w-3.5 transition-transform', open && 'rotate-90')} />
            {t('flashDeals.copy.planLeftOut', { count: left.length })}
          </button>
          {open && (
            <ul className="mt-1.5 space-y-1">
              {left.map(({ item, m }) => (
                <li key={`${item.sourceItemId}:${m.sourceModelId}`} className="text-[10px] leading-snug text-gray-600">
                  <span className="text-[#1F2937]">{item.sourceTitle}</span>
                  {m.sourceModelName ? ` · ${m.sourceModelName}` : ''} —{' '}
                  {t(`flashDeals.copy.skip.${m.skip}`, { price: m.targetPrice != null ? Number(m.targetPrice).toFixed(2) : '?' })}
                  {m.skip === 'item_missing' && item.possible && (
                    <span className="text-gray-500"> ({t('flashDeals.copy.closest', { title: item.possible.title })})</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  )
}

/**
 * Copy screen. Order is: choose slots (via the popup above) → review the chosen
 * slots and the items that will be written → confirm for real.
 *
 * The free-slot list is every slot in the cached ~18-day horizon minus those
 * that already hold a session for THIS store, minus any consumed earlier in
 * this page's life.
 */
function CopySheet({
  open,
  sale,
  stores,
  items,
  itemsLoading,
  onClose,
  onConfirm,
  onStop,
  copying,
  entries,
  consumedSlotIds,
  nowMs,
  tickMs,
}) {
  const { t } = useTranslation()
  // Every upcoming slot (shop-independent), and per store the slots that
  // already hold a session there. A slot is offered when at least one ticked
  // store has it free; each store only gets the slots free for it.
  const [slots, setSlots] = useState(null)
  const [takenByStore, setTakenByStore] = useState(() => new Map())
  // Ticked stores. The session's own store is ticked to start with.
  const [targets, setTargets] = useState(() => new Set())
  // Per other store: { loading, error, data } from ?action=cross-plan.
  const [plans, setPlans] = useState({})
  // Distinct from `slots === []`: a query failure must never be indistinguishable
  // from a genuinely empty result, or a broken query silently looks like "no free
  // slots" with nothing telling the user their store isn't actually fully booked.
  const [slotsError, setSlotsError] = useState(null)
  const [chosen, setChosen] = useState([])
  const [pickerOpen, setPickerOpen] = useState(false)
  // Bumped on every open so the picker remounts and re-seeds its checkboxes.
  // Not bumped on close, so the close animation still plays.
  const [pickerSeq, setPickerSeq] = useState(0)

  // Keyed on the sale's ID, NOT the sale object: a batch ends with fetchAll(),
  // which rebuilds `sales` and hands this component a fresh object for the same
  // session. Depending on identity would re-run this effect at that moment and
  // silently clear the slots the user just picked, right as the results appear.
  const saleId = sale?.id ?? null
  const storeId = sale?.store_id ?? null
  const shopeeStores = useMemo(() => {
    const list = (stores ?? []).filter((s) => s.id !== storeId)
    const own = (stores ?? []).find((s) => s.id === storeId) ?? (storeId ? { id: storeId, shop_name: sale?.stores?.shop_name ?? '' } : null)
    return own ? [own, ...list] : list
  }, [stores, storeId, sale])
  const storeIdsKey = shopeeStores.map((s) => s.id).join(',')

  const loadSlots = useCallback(async () => {
    setSlots(null)
    setSlotsError(null)
    setChosen([])
    setPickerOpen(false)
    const nowIso = new Date().toISOString()
    const storeIds = storeIdsKey ? storeIdsKey.split(',') : [storeId]
    const [
      { data: allSlots, error: slotsErr },
      { data: taken, error: takenErr },
      { data: renewTaken, error: renewErr },
    ] = await Promise.all([
      selectAllPaged('flashDeals.slots', (from, to) =>
        supabase
          .from('flash_sale_slots')
          .select('timeslot_id, start_time, end_time')
          .gt('start_time', nowIso)
          .order('start_time')
          .range(from, to)
      ),
      supabase.from('flash_sales').select('store_id, timeslot_id').in('store_id', storeIds).gt('end_time', nowIso),
      // A session auto-renew just created only reaches flash_sales on the next
      // sync; until then its attempt row is what marks the slot as taken.
      supabase
        .from('flash_sale_renew_attempts')
        .select('store_id, timeslot_id')
        .in('store_id', storeIds)
        .in('status', ['pending', 'success', 'partial', 'unverified']),
    ])
    // A missing auto-renew table (migration not applied) means auto-renew has
    // claimed nothing — not a reason to block a manual Copy.
    const renewMissing = renewErr?.code === 'PGRST205' || renewErr?.code === '42P01'
    const err = slotsErr || takenErr || (renewMissing ? null : renewErr)
    if (err) {
      console.error('[flash-deals] failed to load free slots', err)
      return { error: err }
    }
    // Occupancy is per store: another shop holding this slot is irrelevant.
    const takenMap = new Map(storeIds.map((id) => [id, new Set()]))
    for (const t of [...(taken ?? []), ...(renewTaken ?? [])]) {
      takenMap.get(t.store_id)?.add(String(t.timeslot_id))
    }
    return { slots: allSlots ?? [], taken: takenMap }
  }, [storeId, storeIdsKey])

  useEffect(() => {
    if (!open || !saleId) return
    let cancelled = false

    ;(async () => {
      setTargets(new Set([storeId]))
      setPlans({})
      const result = await loadSlots()
      if (cancelled) return
      if (result.error) {
        setSlotsError(result.error.message || t('flashDeals.copy.loadSlotsError'))
      } else {
        setTakenByStore(result.taken)
        setSlots(result.slots)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [open, saleId, storeId, loadSlots, t])

  // Plan for every ticked OTHER store, fetched once per open.
  const loadPlan = useCallback(
    async (targetId) => {
      setPlans((prev) => ({ ...prev, [targetId]: { loading: true } }))
      try {
        const {
          data: { session },
        } = await supabase.auth.getSession()
        if (!session) throw new Error('not logged in')
        const res = await fetch(apiUrl('/api/shopee/copy-flash-sale?action=cross-plan'), {
          method: 'POST',
          headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ source_row_id: saleId, target_store_id: targetId }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || !data.success) throw new Error(data.error ?? `HTTP ${res.status}`)
        setPlans((prev) => ({ ...prev, [targetId]: { data } }))
      } catch (err) {
        setPlans((prev) => ({ ...prev, [targetId]: { error: describeRequestError(t, err, err.message) } }))
      }
    },
    [saleId, t]
  )

  const toggleTarget = useCallback(
    (id, next) => {
      setTargets((prev) => {
        const out = new Set(prev)
        if (next) out.add(id)
        else out.delete(id)
        return out
      })
      if (next && id !== storeId && !plans[id]) loadPlan(id)
    },
    [storeId, plans, loadPlan]
  )

  const tickedStores = useMemo(() => shopeeStores.filter((s) => targets.has(s.id)), [shopeeStores, targets])

  // Slots each ticked store can take: not booked there, not filled this visit.
  const freeFor = useCallback(
    (sid, slotId) => !(takenByStore.get(sid)?.has(slotId)) && !consumedSlotIds.has(`${sid}:${slotId}`),
    [takenByStore, consumedSlotIds]
  )
  const pickerSlots = useMemo(
    () =>
      (slots ?? []).filter((s) => {
        const id = String(s.timeslot_id)
        return tickedStores.some((st) => !takenByStore.get(st.id)?.has(id))
      }),
    [slots, tickedStores, takenByStore]
  )
  const consumedAll = useMemo(() => {
    const out = new Set()
    for (const s of pickerSlots) {
      const id = String(s.timeslot_id)
      if (!tickedStores.some((st) => freeFor(st.id, id))) out.add(id)
    }
    return out
  }, [pickerSlots, tickedStores, freeFor])
  const slotNotes = useMemo(() => {
    const out = new Map()
    if (tickedStores.length < 2) return out
    for (const s of pickerSlots) {
      const id = String(s.timeslot_id)
      const n = tickedStores.filter((st) => freeFor(st.id, id)).length
      if (n > 0 && n < tickedStores.length) {
        out.set(id, t('flashDeals.copy.freeInStores', { count: n, total: tickedStores.length }))
      }
    }
    return out
  }, [pickerSlots, tickedStores, freeFor, t])

  const enabled = useMemo(() => (items ?? []).filter((i) => i.status === 1), [items])
  const itemIds = useMemo(() => new Set(enabled.map((i) => i.item_id)), [enabled])

  const slotsById = useMemo(
    () => new Map(pickerSlots.map((s) => [String(s.timeslot_id), s])),
    [pickerSlots]
  )
  // Chronological regardless of the order they were ticked, so the batch runs
  // soonest-first — if it gets interrupted, the slots that mattered most are
  // the ones already done.
  const chosenSlots = useMemo(
    () =>
      chosen
        .map((id) => slotsById.get(id))
        .filter(Boolean)
        .sort((a, b) => new Date(a.start_time) - new Date(b.start_time)),
    [chosen, slotsById]
  )

  // One job per ticked store and slot free for it. Another store's job
  // carries its mapped pairs; a store whose plan isn't ready adds none.
  const jobs = useMemo(() => {
    const out = []
    for (const st of tickedStores) {
      let pairs = null
      if (st.id !== storeId) {
        const plan = plans[st.id]?.data
        if (!plan) continue
        pairs = plan.items.flatMap((item) =>
          item.models
            .filter((m) => !m.skip)
            .map((m) => ({
              source_item_id: item.sourceItemId,
              source_model_id: m.sourceModelId,
              target_item_id: m.targetItemId,
              target_model_id: m.targetModelId,
              quota: m.quota,
            }))
        )
        if (pairs.length === 0) continue
      } else if (enabled.length === 0) {
        continue
      }
      for (const slot of chosenSlots) {
        if (freeFor(st.id, String(slot.timeslot_id))) out.push({ storeId: st.id, storeName: st.shop_name, slot, pairs })
      }
    }
    return out
  }, [tickedStores, storeId, plans, enabled.length, chosenSlots, freeFor])
  const plansLoading = tickedStores.some((st) => st.id !== storeId && plans[st.id]?.loading)
  const jobStores = new Set(jobs.map((j) => j.storeId)).size

  const canConfirm = COPY_ENABLED && jobs.length > 0 && !copying && !plansLoading
  const done = entries.length > 0 && !copying

  return (
    <Sheet
      open={open}
      // Not dismissable mid-batch: the sequencing loop lives in this page, so
      // closing here would abandon whichever slots haven't been attempted yet.
      onOpenChange={(o) => !o && !copying && onClose()}
    >
      <SheetContent
        side="bottom"
        showCloseButton={!copying}
        closeButtonClassName={SHEET_CLOSE_SAFE_TOP}
        className="!h-screen w-full gap-0 rounded-t-2xl border-[#E8E6E1] bg-white p-0"
      >
        <SheetHeader className="border-b border-[#E8E6E1] px-4 pb-4 pt-safe-header pr-12">
          <SheetTitle className="text-[#1F2937]">{t('flashDeals.copy.sheetTitle')}</SheetTitle>
          {sale && (
            <p className="text-xs text-[#6B7280]">
              {t('flashDeals.copy.fromSlot', { slot: slotLabel(sale) })} · {sale.stores?.shop_name}
            </p>
          )}
        </SheetHeader>

        <div className="flex-1 overflow-y-auto px-4 pb-8">
          {!COPY_ENABLED && (
            <div className="mt-3 rounded-xl border border-yellow-300 bg-yellow-50 p-3">
              <p className="text-xs text-yellow-900">{t('flashDeals.copy.disabledBanner')}</p>
            </div>
          )}

          {/* ------------------- 0. choose the stores ------------------- */}
          {shopeeStores.length > 1 && (
            <div className="mt-3">
              <p className="mb-1.5 text-xs font-medium text-[#1F2937]">{t('flashDeals.copy.storesHeading')}</p>
              <div className="rounded-xl border border-[#E8E6E1] bg-white">
                {shopeeStores.map((st) => {
                  const own = st.id === storeId
                  const plan = plans[st.id]
                  return (
                    <label
                      key={st.id}
                      className={cn(
                        'flex items-center gap-2.5 border-b border-[#ECECEC] px-3 py-3 last:border-b-0',
                        copying ? 'opacity-60' : 'cursor-pointer active:bg-[#F3F4F6]'
                      )}
                    >
                      <input
                        type="checkbox"
                        checked={targets.has(st.id)}
                        disabled={copying}
                        onChange={(e) => toggleTarget(st.id, e.target.checked)}
                        className="h-5 w-5 shrink-0 rounded border-[#E8E6E1] accent-[#2563EB]"
                      />
                      <span className="min-w-0 flex-1 truncate text-xs text-[#1F2937]">{st.shop_name}</span>
                      <span className="shrink-0 text-[10px] text-gray-500">
                        {own
                          ? t('flashDeals.copy.thisStore')
                          : !targets.has(st.id)
                            ? ''
                            : plan?.loading
                              ? t('flashDeals.copy.planLoading')
                              : plan?.error
                                ? t('flashDeals.copy.planErrorShort')
                                : plan?.data
                                  ? t('flashDeals.copy.planShort', {
                                      ready: plan.data.counts.variantsReady,
                                      total: plan.data.counts.variants,
                                    })
                                  : ''}
                      </span>
                    </label>
                  )
                })}
              </div>
              <p className="mt-1 text-[10px] leading-snug text-gray-500">{t('flashDeals.copy.storesNote')}</p>
            </div>
          )}

          {/* ------------------- 1. choose the slots ------------------- */}
          <div className="mt-3">
            {slotsError ? (
              <div className="rounded-xl border border-red-200 bg-red-50 p-3">
                <p className="text-xs font-medium text-red-700">
                  {t('flashDeals.copy.loadSlotsError')}
                </p>
                <p className="mt-0.5 text-[11px] text-red-700">{slotsError}</p>
                <button
                  type="button"
                  onClick={() => {
                    loadSlots().then((result) => {
                      if (result.error) {
                        setSlotsError(result.error.message || t('flashDeals.copy.loadSlotsError'))
                      } else {
                        setTakenByStore(result.taken)
                        setSlots(result.slots)
                      }
                    })
                  }}
                  className="mt-2 text-[11px] font-medium text-red-700 underline underline-offset-2"
                >
                  {t('flashDeals.copy.retry')}
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setPickerSeq((n) => n + 1)
                  setPickerOpen(true)
                }}
                disabled={copying || slots === null}
                className={cn(
                  'flex w-full items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-medium transition-colors',
                  copying || slots === null
                    ? 'cursor-not-allowed bg-[#F3F4F6] text-gray-400'
                    : chosenSlots.length > 0
                      ? 'border border-[#2563EB]/30 bg-[#2563EB]/5 text-[#2563EB] active:bg-[#2563EB]/10'
                      : 'bg-[#2563EB] text-white active:bg-[#2563EB]/90'
                )}
              >
                <CalendarClock className="h-4 w-4 shrink-0" />
                {slots === null
                  ? t('flashDeals.copy.loadingSlots')
                  : chosenSlots.length === 0
                    ? t('flashDeals.copy.chooseSlot')
                    : t('flashDeals.copy.changeSlots', { count: chosenSlots.length })}
              </button>
            )}

            {chosenSlots.length > 0 && (
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {chosenSlots.map((s) => {
                  const id = String(s.timeslot_id)
                  const risk = slotRisk(s, nowMs)
                  const bucket = RISK_BUCKETS.find((b) => b.key === risk)
                  return (
                    <span
                      key={id}
                      className="flex items-center gap-1.5 rounded-full border border-[#E8E6E1] bg-white py-1 pl-2 pr-1 text-[11px] tabular-nums text-[#1F2937]"
                    >
                      <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', bucket.dot)} />
                      {slotLabel(s)}
                      <button
                        type="button"
                        onClick={() => setChosen((prev) => prev.filter((c) => c !== id))}
                        disabled={copying}
                        aria-label={t('flashDeals.copy.removeSlot', { slot: slotLabel(s) })}
                        className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-gray-400 active:bg-[#F3F4F6] disabled:opacity-40"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  )
                })}
              </div>
            )}

            {chosenSlots.some((s) => slotRisk(s, nowMs) === 'near') && (
              <p className="mt-2 text-[11px] leading-snug text-yellow-800">
                {t('flashDeals.copy.nearTermWarning')}
              </p>
            )}
          </div>

          {/* ------------------- per-slot outcomes ------------------- */}
          {entries.length > 0 && (
            <div className="mt-4">
              <p className="mb-1.5 text-xs font-medium text-[#1F2937]">
                {copying ? t('flashDeals.copy.copyingHeading') : t('flashDeals.copy.resultsHeading')}{' '}
                · {t('flashDeals.copy.slotCount', { count: entries.length })}
              </p>
              <div className="space-y-2">
                {entries.map((e) => (
                  <CopySlotResult key={e.key} entry={e} tickMs={tickMs} />
                ))}
              </div>
            </div>
          )}

          {/* ------------- other stores: what maps, what doesn't ------------- */}
          {tickedStores
            .filter((st) => st.id !== storeId)
            .map((st) => (
              <StorePlan
                key={st.id}
                store={st}
                plan={plans[st.id]}
                slotCount={chosenSlots.filter((sl) => freeFor(st.id, String(sl.timeslot_id))).length}
                chosenCount={chosenSlots.length}
                onRetry={() => loadPlan(st.id)}
              />
            ))}

          {/* -------------------- what would be copied -------------------- */}
          {targets.has(storeId) && (
          <div className="mt-4">
            <p className="mb-1.5 text-xs font-medium text-[#1F2937]">
              {t(done ? 'flashDeals.copy.copiedSummary' : 'flashDeals.copy.willCopySummary', {
                items: itemIds.size,
                variants: enabled.length,
              })}
              {chosenSlots.length > 1 &&
                t('flashDeals.copy.intoEachSlot', { count: chosenSlots.length })}
            </p>
            <p className="mb-2 text-[11px] text-gray-500">{t('flashDeals.copy.pricesNote')}</p>

            {itemsLoading ? (
              <div className="space-y-1.5">
                {Array.from({ length: 4 }).map((_, i) => (
                  <Skeleton key={i} className="h-8 w-full rounded-lg" />
                ))}
              </div>
            ) : enabled.length === 0 ? (
              <p className="py-4 text-center text-xs text-gray-400">
                {t('flashDeals.copy.noEnabledVariants')}
              </p>
            ) : (
              <div className="rounded-xl border border-[#E8E6E1] bg-white shadow-card">
                {enabled.map((i) => (
                  <div
                    key={i.id}
                    className="flex items-center gap-2 border-b border-[#ECECEC] px-3 py-2 last:border-b-0"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs text-[#1F2937]">
                        {i.item_name ?? t('flashDeals.untitledItem')}
                      </p>
                      <p className="truncate text-[10px] text-gray-500">{i.model_name ?? '—'}</p>
                    </div>
                    <span className="shrink-0 text-xs font-semibold tabular-nums text-[#EE4D2D]">
                      RM {Number(i.input_promotion_price).toFixed(2)}
                    </span>
                    <span className="shrink-0 text-[10px] tabular-nums text-gray-400">
                      ×{i.campaign_stock ?? 0}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
          )}

        </div>

        <div className="border-t border-[#E8E6E1] bg-white px-4 py-3">
          {copying ? (
            <button
              type="button"
              onClick={onStop}
              className="w-full rounded-xl border border-[#E8E6E1] px-4 py-2.5 text-sm font-medium text-[#6B7280] active:bg-[#F3F4F6]"
            >
              {t('flashDeals.copy.stopAfterCurrent')}
            </button>
          ) : done ? (
            <button
              type="button"
              onClick={onClose}
              className="w-full rounded-xl bg-[#2563EB] px-4 py-2.5 text-sm font-medium text-white active:bg-[#2563EB]/90"
            >
              {t('flashDeals.copy.done')}
            </button>
          ) : (
            <button
              type="button"
              disabled={!canConfirm}
              onClick={() => onConfirm(sale, jobs)}
              title={COPY_ENABLED ? undefined : t(COPY_DISABLED_HINT_KEY)}
              className={cn(
                'flex w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-medium transition-colors',
                !canConfirm
                  ? 'cursor-not-allowed bg-[#F3F4F6] text-gray-400'
                  : 'bg-[#2563EB] text-white active:bg-[#2563EB]/90'
              )}
            >
              <Check className="h-4 w-4 shrink-0" />
              {!COPY_ENABLED
                ? t('flashDeals.copy.copyDisabled')
                : targets.size === 0
                  ? t('flashDeals.copy.chooseStoreFirst')
                  : chosenSlots.length === 0
                    ? t('flashDeals.copy.chooseSlotFirst')
                    : plansLoading
                      ? t('flashDeals.copy.planLoading')
                      : jobStores > 1
                        ? t('flashDeals.copy.createDealsStores', { count: jobs.length, stores: jobStores })
                        : t('flashDeals.copy.createDeals', { count: jobs.length })}
            </button>
          )}
          {copying && (
            <p className="mt-1.5 text-center text-[10px] text-gray-500">
              {t('flashDeals.copy.keepOpen')}
            </p>
          )}
        </div>
      </SheetContent>

      <SlotPickerDialog
        key={pickerSeq}
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        slots={slots === null ? null : pickerSlots}
        consumedSlotIds={consumedAll}
        slotNotes={slotNotes}
        selected={chosen}
        nowMs={nowMs}
        onConfirm={(ids) => {
          setChosen(ids)
          setPickerOpen(false)
        }}
      />
    </Sheet>
  )
}

/**
 * Copy several ticked deals at once. Each deal goes into the chosen slots of
 * ITS OWN store (no cross-store mapping here); a store only gets the slots
 * that are free there. One deal per store: if two ticked deals share a store,
 * the first one is copied and the other is listed as skipped.
 */
function MultiCopySheet({ open, sales, onClose, onConfirm, onStop, copying, entries, consumedSlotIds, nowMs, tickMs }) {
  const { t } = useTranslation()
  const [slots, setSlots] = useState(null)
  const [takenByStore, setTakenByStore] = useState(() => new Map())
  const [slotsError, setSlotsError] = useState(null)
  const [chosen, setChosen] = useState([])
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerSeq, setPickerSeq] = useState(0)

  // First ticked deal per store, in list order; the rest are shown as skipped.
  const { picked: deals, sameStore } = useMemo(() => {
    const seen = new Set()
    const picked = []
    const sameStore = []
    for (const s of sales ?? []) {
      if (seen.has(s.store_id)) sameStore.push(s)
      else {
        seen.add(s.store_id)
        picked.push(s)
      }
    }
    return { picked, sameStore }
  }, [sales])
  const storeKey = deals.map((d) => d.store_id).join(',')

  const loadSlots = useCallback(async () => {
    setSlots(null)
    setSlotsError(null)
    const storeIds = storeKey ? storeKey.split(',') : []
    if (storeIds.length === 0) return { slots: [], taken: new Map() }
    const nowIso = new Date().toISOString()
    const [
      { data: allSlots, error: slotsErr },
      { data: taken, error: takenErr },
      { data: renewTaken, error: renewErr },
    ] = await Promise.all([
      selectAllPaged('flashDeals.slots', (from, to) =>
        supabase
          .from('flash_sale_slots')
          .select('timeslot_id, start_time, end_time')
          .gt('start_time', nowIso)
          .order('start_time')
          .range(from, to)
      ),
      supabase.from('flash_sales').select('store_id, timeslot_id').in('store_id', storeIds).gt('end_time', nowIso),
      supabase
        .from('flash_sale_renew_attempts')
        .select('store_id, timeslot_id')
        .in('store_id', storeIds)
        .in('status', ['pending', 'success', 'partial', 'unverified']),
    ])
    const renewMissing = renewErr?.code === 'PGRST205' || renewErr?.code === '42P01'
    const err = slotsErr || takenErr || (renewMissing ? null : renewErr)
    if (err) return { error: err }
    const takenMap = new Map(storeIds.map((id) => [id, new Set()]))
    for (const r of [...(taken ?? []), ...(renewTaken ?? [])]) takenMap.get(r.store_id)?.add(String(r.timeslot_id))
    return { slots: allSlots ?? [], taken: takenMap }
  }, [storeKey])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    ;(async () => {
      setChosen([])
      setPickerOpen(false)
      const result = await loadSlots()
      if (cancelled) return
      if (result.error) setSlotsError(result.error.message || t('flashDeals.copy.loadSlotsError'))
      else {
        setTakenByStore(result.taken)
        setSlots(result.slots)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [open, loadSlots, t])

  const freeFor = useCallback(
    (sid, slotId) => !takenByStore.get(sid)?.has(slotId) && !consumedSlotIds.has(`${sid}:${slotId}`),
    [takenByStore, consumedSlotIds]
  )
  const pickerSlots = useMemo(
    () =>
      (slots ?? []).filter((s) => deals.some((d) => !takenByStore.get(d.store_id)?.has(String(s.timeslot_id)))),
    [slots, deals, takenByStore]
  )
  const consumedAll = useMemo(() => {
    const out = new Set()
    for (const s of pickerSlots) {
      const id = String(s.timeslot_id)
      if (!deals.some((d) => freeFor(d.store_id, id))) out.add(id)
    }
    return out
  }, [pickerSlots, deals, freeFor])
  const slotNotes = useMemo(() => {
    const out = new Map()
    if (deals.length < 2) return out
    for (const s of pickerSlots) {
      const id = String(s.timeslot_id)
      const n = deals.filter((d) => freeFor(d.store_id, id)).length
      if (n > 0 && n < deals.length) out.set(id, t('flashDeals.copy.freeInStores', { count: n, total: deals.length }))
    }
    return out
  }, [pickerSlots, deals, freeFor, t])

  const slotsById = useMemo(() => new Map(pickerSlots.map((s) => [String(s.timeslot_id), s])), [pickerSlots])
  const chosenSlots = useMemo(
    () =>
      chosen
        .map((id) => slotsById.get(id))
        .filter(Boolean)
        .sort((a, b) => new Date(a.start_time) - new Date(b.start_time)),
    [chosen, slotsById]
  )

  const jobs = useMemo(() => {
    const out = []
    for (const d of deals) {
      if ((d.enabled_model_count ?? 1) === 0) continue
      for (const slot of chosenSlots) {
        if (freeFor(d.store_id, String(slot.timeslot_id))) {
          out.push({ sale: d, storeId: d.store_id, storeName: d.stores?.shop_name ?? '', slot, pairs: null })
        }
      }
    }
    return out
  }, [deals, chosenSlots, freeFor])
  const jobStores = new Set(jobs.map((j) => j.storeId)).size
  const canConfirm = COPY_ENABLED && jobs.length > 0 && !copying
  const done = entries.length > 0 && !copying

  return (
    <Sheet open={open} onOpenChange={(o) => !o && !copying && onClose()}>
      <SheetContent
        side="bottom"
        showCloseButton={!copying}
        closeButtonClassName={SHEET_CLOSE_SAFE_TOP}
        className="!h-screen w-full gap-0 rounded-t-2xl border-[#E8E6E1] bg-white p-0"
      >
        <SheetHeader className="border-b border-[#E8E6E1] px-4 pb-4 pt-safe-header pr-12">
          <SheetTitle className="text-[#1F2937]">{t('flashDeals.copy.multiTitle', { count: deals.length })}</SheetTitle>
          <p className="text-xs text-[#6B7280]">{t('flashDeals.copy.multiSubtitle')}</p>
        </SheetHeader>

        <div className="flex-1 overflow-y-auto px-4 pb-8">
          {/* ---- the ticked deals ---- */}
          <div className="mt-3 rounded-xl border border-[#E8E6E1] bg-white">
            {deals.map((d) => {
              const count = chosenSlots.filter((sl) => freeFor(d.store_id, String(sl.timeslot_id))).length
              return (
                <div key={d.id} className="flex items-center gap-2 border-b border-[#ECECEC] px-3 py-2.5 last:border-b-0">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium text-[#1F2937]">{d.stores?.shop_name}</p>
                    <p className="truncate text-[10px] text-gray-500">
                      {t('flashDeals.copy.fromSlot', { slot: slotLabel(d) })} ·{' '}
                      {t('flashDeals.copy.multiItems', {
                        items: d.enabled_item_count_derived ?? 0,
                        variants: d.enabled_model_count ?? 0,
                      })}
                    </p>
                  </div>
                  {chosenSlots.length > 0 && (
                    <span className="shrink-0 text-[10px] text-gray-500">
                      {count === chosenSlots.length
                        ? t('flashDeals.copy.planSlotsAll', { count })
                        : t('flashDeals.copy.planSlotsSome', { count, total: chosenSlots.length })}
                    </span>
                  )}
                </div>
              )
            })}
          </div>
          {sameStore.length > 0 && (
            <p className="mt-1.5 text-[11px] leading-snug text-yellow-800">
              {t('flashDeals.copy.sameStoreSkipped', {
                deals: sameStore.map((s) => `${s.stores?.shop_name} ${slotLabel(s)}`).join(', '),
              })}
            </p>
          )}
          <p className="mt-1.5 text-[10px] leading-snug text-gray-500">{t('flashDeals.copy.pricesNote')}</p>

          {/* ---- slots ---- */}
          <div className="mt-3">
            {slotsError ? (
              <div className="rounded-xl border border-red-200 bg-red-50 p-3">
                <p className="text-xs font-medium text-red-700">{t('flashDeals.copy.loadSlotsError')}</p>
                <p className="mt-0.5 text-[11px] text-red-700">{slotsError}</p>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setPickerSeq((n) => n + 1)
                  setPickerOpen(true)
                }}
                disabled={copying || slots === null}
                className={cn(
                  'flex w-full items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-medium transition-colors',
                  copying || slots === null
                    ? 'cursor-not-allowed bg-[#F3F4F6] text-gray-400'
                    : chosenSlots.length > 0
                      ? 'border border-[#2563EB]/30 bg-[#2563EB]/5 text-[#2563EB] active:bg-[#2563EB]/10'
                      : 'bg-[#2563EB] text-white active:bg-[#2563EB]/90'
                )}
              >
                <CalendarClock className="h-4 w-4 shrink-0" />
                {slots === null
                  ? t('flashDeals.copy.loadingSlots')
                  : chosenSlots.length === 0
                    ? t('flashDeals.copy.chooseSlot')
                    : t('flashDeals.copy.changeSlots', { count: chosenSlots.length })}
              </button>
            )}

            {chosenSlots.length > 0 && (
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {chosenSlots.map((s) => {
                  const id = String(s.timeslot_id)
                  const bucket = RISK_BUCKETS.find((b) => b.key === slotRisk(s, nowMs))
                  return (
                    <span
                      key={id}
                      className="flex items-center gap-1.5 rounded-full border border-[#E8E6E1] bg-white py-1 pl-2 pr-1 text-[11px] tabular-nums text-[#1F2937]"
                    >
                      <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', bucket.dot)} />
                      {slotLabel(s)}
                      <button
                        type="button"
                        onClick={() => setChosen((prev) => prev.filter((c) => c !== id))}
                        disabled={copying}
                        aria-label={t('flashDeals.copy.removeSlot', { slot: slotLabel(s) })}
                        className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-gray-400 active:bg-[#F3F4F6] disabled:opacity-40"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  )
                })}
              </div>
            )}
            {chosenSlots.some((s) => slotRisk(s, nowMs) === 'near') && (
              <p className="mt-2 text-[11px] leading-snug text-yellow-800">{t('flashDeals.copy.nearTermWarning')}</p>
            )}
          </div>

          {entries.length > 0 && (
            <div className="mt-4">
              <p className="mb-1.5 text-xs font-medium text-[#1F2937]">
                {copying ? t('flashDeals.copy.copyingHeading') : t('flashDeals.copy.resultsHeading')} ·{' '}
                {t('flashDeals.copy.slotCount', { count: entries.length })}
              </p>
              <div className="space-y-2">
                {entries.map((e) => (
                  <CopySlotResult key={e.key} entry={e} tickMs={tickMs} />
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="border-t border-[#E8E6E1] bg-white px-4 py-3">
          {copying ? (
            <button
              type="button"
              onClick={onStop}
              className="w-full rounded-xl border border-[#E8E6E1] px-4 py-2.5 text-sm font-medium text-[#6B7280] active:bg-[#F3F4F6]"
            >
              {t('flashDeals.copy.stopAfterCurrent')}
            </button>
          ) : done ? (
            <button
              type="button"
              onClick={onClose}
              className="w-full rounded-xl bg-[#2563EB] px-4 py-2.5 text-sm font-medium text-white active:bg-[#2563EB]/90"
            >
              {t('flashDeals.copy.done')}
            </button>
          ) : (
            <button
              type="button"
              disabled={!canConfirm}
              onClick={() => onConfirm(deals[0], jobs)}
              className={cn(
                'flex w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-medium transition-colors',
                !canConfirm ? 'cursor-not-allowed bg-[#F3F4F6] text-gray-400' : 'bg-[#2563EB] text-white active:bg-[#2563EB]/90'
              )}
            >
              <Check className="h-4 w-4 shrink-0" />
              {chosenSlots.length === 0
                ? t('flashDeals.copy.chooseSlotFirst')
                : jobStores > 1
                  ? t('flashDeals.copy.createDealsStores', { count: jobs.length, stores: jobStores })
                  : t('flashDeals.copy.createDeals', { count: jobs.length })}
            </button>
          )}
          {copying && <p className="mt-1.5 text-center text-[10px] text-gray-500">{t('flashDeals.copy.keepOpen')}</p>}
        </div>
      </SheetContent>

      <SlotPickerDialog
        key={pickerSeq}
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        slots={slots === null ? null : pickerSlots}
        consumedSlotIds={consumedAll}
        slotNotes={slotNotes}
        selected={chosen}
        nowMs={nowMs}
        onConfirm={(ids) => {
          setChosen(ids)
          setPickerOpen(false)
        }}
      />
    </Sheet>
  )
}

export default function FlashDeals() {
  const { t, locale } = useTranslation()
  const [sales, setSales] = useState([])
  const [loading, setLoading] = useState(true)
  const [tab, setTab] = useState('ongoing')
  const [openSaleId, setOpenSaleId] = useState(null)
  const [expandedId, setExpandedId] = useState(null)
  const [copySaleId, setCopySaleId] = useState(null)
  // Ticked deals being copied together (ids, in list order), or null.
  const [multiCopyIds, setMultiCopyIds] = useState(null)
  // One entry per slot in the running/finished batch. Never collapsed into a
  // single verdict — see CopySlotResult.
  const [copyEntries, setCopyEntries] = useState([])
  const [copying, setCopying] = useState(false)
  // Slots this page has already spent in a batch. The server's occupancy guard
  // reads flash_sales, which the copy path does NOT write — a new session only
  // lands there after the next sync. Without this, reopening the picker offers
  // a just-filled slot as free and a second copy would create a DUPLICATE
  // session on Shopee that nothing server-side can catch.
  // Keyed `${storeId}:${timeslotId}` — a slot filled in one store is still
  // free in the others.
  const [consumedSlotIds, setConsumedSlotIds] = useState(() => new Set())
  // Shopee stores, for "copy to these stores" on the copy screen.
  const [shopeeStores, setShopeeStores] = useState([])
  const copyStopRef = useRef(false)
  // 1s clock, live only during a batch, so per-slot wait countdowns tick
  // without making the whole page re-render every second the rest of the time.
  const [tickMs, setTickMs] = useState(() => Date.now())
  const [itemsBySale, setItemsBySale] = useState({})
  const [loadingItemsFor, setLoadingItemsFor] = useState(null)
  const [selectedIds, setSelectedIds] = useState(() => new Set())
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [syncingId, setSyncingId] = useState(null)
  // Auto-renew: one rule per store (keyed by store_id) and the sessions it
  // created (keyed by Shopee flash_sale_id). Read via RLS; results are written
  // only by the cron (api/_lib/flashAutoRenew.js).
  const [renewRules, setRenewRules] = useState({})
  const [renewAttempts, setRenewAttempts] = useState({})
  // Auto-renew template per store (flash_sale_renew_templates): what every
  // auto-renew copies. Summary only; the variant list stays server-side.
  const [renewTemplates, setRenewTemplates] = useState({})
  const [templateConfirmSale, setTemplateConfirmSale] = useState(null)
  const [savingTemplate, setSavingTemplate] = useState(false)

  const fetchRenewState = useCallback(async () => {
    // Sessions are kept 7 days after they end; 10 days of attempts covers them.
    const since = new Date(Date.now() - 10 * 24 * 3_600_000).toISOString()
    const attemptsQuery = (columns) =>
      selectAllPaged('flashDeals.renewAttempts', (from, to) =>
        supabase
          .from('flash_sale_renew_attempts')
          .select(columns)
          .not('flash_sale_id', 'is', null)
          .gte('created_at', since)
          .range(from, to)
      )
    const [rulesRes, attemptsFull, templatesRes] = await Promise.all([
      supabase
        .from('flash_sale_auto_renew')
        .select('store_id, enabled, consecutive_failures, last_run_at, last_status, last_message'),
      attemptsQuery(
        'flash_sale_id, status, created_at, template_item_count, enabled_item_count, rejections'
      ),
      supabase
        .from('flash_sale_renew_templates')
        .select('store_id, source_flash_sale_id, item_count, model_count, set_by, updated_at'),
    ])
    // Before supabase/flash_auto_renew_template_migration.sql the count
    // columns don't exist; fall back to the old columns so badges still show.
    const attemptsRes = attemptsFull.error
      ? await attemptsQuery('flash_sale_id, status, created_at')
      : attemptsFull
    if (rulesRes.error) console.error('[flash-deals] auto-renew rules load failed', rulesRes.error)
    else setRenewRules(Object.fromEntries((rulesRes.data ?? []).map((r) => [r.store_id, r])))
    if (attemptsRes.error) console.error('[flash-deals] auto-renew attempts load failed', attemptsRes.error)
    else
      setRenewAttempts(
        Object.fromEntries((attemptsRes.data ?? []).map((a) => [String(a.flash_sale_id), a]))
      )
    if (templatesRes.error) console.warn('[flash-deals] auto-renew templates load failed', templatesRes.error)
    else setRenewTemplates(Object.fromEntries((templatesRes.data ?? []).map((r) => [r.store_id, r])))
  }, [])

  const handleAutoRenew = useCallback(
    async (sale, next) => {
      const storeId = sale.store_id
      // Switching ON also clears a failure pause — that is the documented way
      // to resume after AUTO_RENEW_MAX_FAILURES.
      const patch = { enabled: next, ...(next ? { consecutive_failures: 0 } : {}) }
      setRenewRules((prev) => ({ ...prev, [storeId]: { ...(prev[storeId] ?? { store_id: storeId }), ...patch } }))
      // Saved by the server (service role, checks the store is ours): the
      // browser is read-only on flash_sale_auto_renew.
      let error = null
      let template = null
      try {
        const {
          data: { session },
        } = await supabase.auth.getSession()
        if (!session) throw new Error('not logged in')
        const res = await fetch(apiUrl('/api/shopee/copy-flash-sale?action=auto-renew'), {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          // Switching ON saves this session's full product list as the
          // store's auto-renew template.
          body: JSON.stringify({ store_id: storeId, enabled: next, ...(next ? { source_row_id: sale.id } : {}) }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || !data.success) throw new Error(data.error ?? `HTTP ${res.status}`)
        template = data.template ?? null
      } catch (err) {
        error = err
      }
      if (error) {
        console.error('[flash-deals] auto-renew save failed', error)
        toast.error(`${t('flashDeals.autoRenew.saveFailed')} ${error.message}`)
      } else {
        const store = sale.stores?.shop_name ?? ''
        toast.success(
          next && template
            ? t('flashDeals.autoRenew.onToastTemplate', { store, count: template.item_count })
            : t(next ? 'flashDeals.autoRenew.onToast' : 'flashDeals.autoRenew.offToast', { store })
        )
      }
      fetchRenewState()
    },
    [t, fetchRenewState]
  )

  // "Set as auto-renew template", after the confirm dialog.
  const handleSetTemplate = useCallback(async () => {
    const sale = templateConfirmSale
    if (!sale) return
    setSavingTemplate(true)
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession()
      if (!session) throw new Error('not logged in')
      const res = await fetch(apiUrl('/api/shopee/copy-flash-sale?action=renew-template'), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ source_row_id: sale.id }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data.success) throw new Error(data.error ?? `HTTP ${res.status}`)
      toast.success(t('flashDeals.autoRenew.templateSaved', { count: data.template?.item_count ?? 0 }))
      setTemplateConfirmSale(null)
    } catch (err) {
      console.error('[flash-deals] template save failed', err)
      toast.error(`${t('flashDeals.autoRenew.templateSaveFailed')} ${err.message}`)
    } finally {
      setSavingTemplate(false)
      fetchRenewState()
    }
  }, [templateConfirmSale, t, fetchRenewState])

  // Re-render every 30s so countdowns stay honest without refetching.
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 30_000)
    return () => clearInterval(id)
  }, [])

  useEffect(() => {
    if (!copying) return
    const id = setInterval(() => setTickMs(Date.now()), 1_000)
    return () => clearInterval(id)
  }, [copying])

  // The batch has no server-side queue behind it, so a reload mid-run simply
  // loses the slots that haven't been attempted yet.
  useEffect(() => {
    if (!copying) return
    const onBeforeUnload = (e) => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [copying])

  // Sessions only — no variant rows. Item detail is fetched per-session on
  // demand (see the effect below).
  // quiet: background refresh — keep the list on screen instead of the spinner.
  const fetchAll = useCallback(async ({ quiet = false } = {}) => {
    if (!quiet) setLoading(true)
    // Paged: ~44 sessions per store under the 7-day retention window, so this
    // scales with store count and would reach the cap at ~23 stores.
    const { data, error } = await selectAllPaged('flashDeals.sessions', (from, to) =>
      supabase.from('flash_sales').select(SESSION_SELECT).order('start_time', { ascending: false }).range(from, to)
    )

    if (error) {
      console.error('[flash-deals] load failed', error)
      setSales([])
    } else {
      setSales(data ?? [])
    }
    setLoading(false)
  }, [])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchAll()
    fetchRenewState()
  }, [fetchAll, fetchRenewState])

  useEffect(() => {
    let cancelled = false
    supabase
      .from('stores')
      .select('id, shop_name, is_active')
      .eq('platform', 'shopee')
      .order('shop_name', { ascending: true })
      .then(({ data, error }) => {
        if (cancelled) return
        if (error) return console.error('[flash-deals] stores load failed', error)
        setShopeeStores((data ?? []).filter((st) => st.is_active !== false))
      })
    return () => {
      cancelled = true
    }
  }, [])

  // The cron writes sessions created elsewhere (Seller Centre, BigSeller) every
  // ~10 min. Without this the page showed only what existed when it mounted —
  // and the installed app resumes from the background without remounting.
  // So reload quietly when the app comes back into view: sessions only (plus
  // the small auto-renew state), and variants only for an open detail sheet.
  useEffect(() => {
    const refresh = async () => {
      if (document.visibilityState !== 'visible') return
      fetchAll({ quiet: true })
      fetchRenewState()
      if (!openSaleId) return
      const { data, error } = await selectAllPaged('flashDeals.items', (from, to) =>
        supabase.from('flash_sale_items').select(ITEM_SELECT).eq('flash_sale_row_id', openSaleId).range(from, to)
      )
      // On failure keep the variants already on screen.
      if (error) return console.error('[flash-deals] item reload failed', error)
      setItemsBySale((prev) => ({ ...prev, [openSaleId]: data ?? [] }))
    }
    document.addEventListener('visibilitychange', refresh)
    return () => document.removeEventListener('visibilitychange', refresh)
  }, [fetchAll, fetchRenewState, openSaleId])

  // Lazy-load variants for whichever session needs them — the inline expander,
  // the detail sheet, or the copy preview all share one cache keyed on session
  // id, so switching between them never refetches.
  const wantItemsFor = expandedId ?? openSaleId ?? copySaleId

  useEffect(() => {
    if (!wantItemsFor || itemsBySale[wantItemsFor]) return
    let cancelled = false

    ;(async () => {
      setLoadingItemsFor(wantItemsFor)
      // Paged: one session held 239 variant rows in live data — comfortably
      // under the cap, but this is exactly the shape that grew past it server
      // side, so it is bounded explicitly rather than by assumption.
      const { data, error } = await selectAllPaged('flashDeals.items', (from, to) =>
        supabase.from('flash_sale_items').select(ITEM_SELECT).eq('flash_sale_row_id', wantItemsFor).range(from, to)
      )

      if (cancelled) return
      if (error) console.error('[flash-deals] item load failed', error)
      setItemsBySale((prev) => ({ ...prev, [wantItemsFor]: data ?? [] }))
      setLoadingItemsFor(null)
    })()

    return () => {
      cancelled = true
    }
  }, [wantItemsFor, itemsBySale])

  // Per-slot on-demand refresh. Hits the same fetch/persist path the cron uses
  // (syncOneFlashSale), then reloads this one session's rows.
  const handleSyncSession = useCallback(async (sale) => {
    setSyncingId(sale.id)
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession()
      if (!session) {
        toast.error('You must be logged in to sync.')
        return
      }

      const res = await fetch(apiUrl('/api/shopee/sync?type=flash-sale'), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ flash_sale_row_id: sale.id }),
      })
      const data = await res.json()

      if (!res.ok) {
        // 429 carries retryAfterMs from whichever throttle layer fired, so the
        // message can be specific instead of a generic failure.
        // data.error is the server's own message and is shown verbatim; only
        // the retry hint and the fallback are ours.
        if (res.status === 429 && data.retryAfterMs) {
          toast.error(
            `${data.error} ${t('flashDeals.tryAgainIn', {
              secs: Math.ceil(data.retryAfterMs / 1000),
            })}`
          )
        } else {
          toast.error(data.error ?? t('flashDeals.refreshFailed'))
        }
        return
      }

      const [{ data: freshSale }, { data: freshItems }] = await Promise.all([
        supabase.from('flash_sales').select(SESSION_SELECT).eq('id', sale.id).maybeSingle(),
        selectAllPaged('flashDeals.items.resync', (from, to) =>
          supabase.from('flash_sale_items').select(ITEM_SELECT).eq('flash_sale_row_id', sale.id).range(from, to)
        ),
      ])

      if (freshSale) setSales((prev) => prev.map((s) => (s.id === sale.id ? freshSale : s)))
      setItemsBySale((prev) => ({ ...prev, [sale.id]: freshItems ?? [] }))
      toast.success(
        t('flashDeals.refreshed', { items: data.enabledItemCount, variants: data.models })
      )
    } catch (err) {
      console.error('[flash-deals] session sync failed', err)
      toast.error(describeRequestError(t, err, t('flashDeals.refreshFailed')))
    } finally {
      setSyncingId(null)
    }
  }, [t])

  const patchEntry = useCallback((key, next) => {
    setCopyEntries((prev) => prev.map((e) => (e.key === key ? { ...e, ...next } : e)))
  }, [])

  /**
   * Runs one slot to a verdict, retrying only the two refusals that are
   * genuinely transient. Returns the entry patch describing how it ended.
   *
   * `submissions` is shared across the batch and mutated here: a timestamp is
   * pushed before each request and POPPED again when the server refused before
   * logSyncStart, because those refusals write no sync_logs row and so spend no
   * rate budget. Getting that wrong would make the client pace against attempts
   * that never counted.
   */
  const copyOneSlot = useCallback(
    async (sale, job, accessToken, submissions) => {
      const { slot } = job
      const id = `${job.storeId}:${slot.timeslot_id}`
      let rateRetries = 0
      let lockWaited = 0

      while (true) {
        if (copyStopRef.current) return { state: 'skipped' }

        const wait = rateWaitMs(submissions, Date.now())
        if (wait > 0) {
          patchEntry(id, { state: 'waiting', waitReason: 'rate', waitUntil: Date.now() + wait })
          await sleepUntil(Date.now() + wait, copyStopRef)
          continue
        }

        patchEntry(id, { state: 'running', waitReason: null, waitUntil: null })

        let res
        let data
        try {
          res = await fetch(apiUrl('/api/shopee/copy-flash-sale'), {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              source_row_id: (job.sale ?? sale).id,
              timeslot_id: slot.timeslot_id,
              ...(job.pairs ? { target_store_id: job.storeId, pairs: job.pairs } : {}),
            }),
          })
          submissions.push(Date.now())
          data = await res.json()
        } catch (err) {
          // Covers a dropped connection AND a platform hard-timeout, whose
          // non-JSON body fails the parse. Either way the create may have
          // reached Shopee, so this is never reported as a clean failure.
          console.error('[flash-deals] copy request failed', id, err)
          return {
            state: 'done',
            error: describeRequestError(t, err, t('flashDeals.networkError')),
            uncertain: true,
          }
        }

        // These three are refused ahead of logSyncStart, so no sync_logs row
        // exists and the budget was not spent — take the timestamp back.
        const refusal = data?.reason
        if (refusal === 'rate_limited' || refusal === 'locked' || refusal === 'rate_limiter_unavailable') {
          submissions.pop()
        }

        if (refusal === 'locked') {
          if (lockWaited >= LOCK_MAX_WAIT_MS) {
            return { state: 'done', error: t('flashDeals.copy.lockTimeoutError') }
          }
          const pause = Math.max(LOCK_POLL_MS, Number(data.retryAfterMs) || 0)
          lockWaited += pause
          patchEntry(id, { state: 'waiting', waitReason: 'lock', waitUntil: Date.now() + pause })
          await sleepUntil(Date.now() + pause, copyStopRef)
          continue
        }

        if (refusal === 'rate_limited' || refusal === 'rate_limiter_unavailable') {
          if (rateRetries >= RATE_MAX_RETRIES) {
            return { state: 'done', error: `${data.error} ${t('flashDeals.copy.neverAttempted')}` }
          }
          rateRetries += 1
          const pause = (Number(data.retryAfterMs) || COPY_WINDOW_MS) + COPY_WINDOW_MARGIN_MS
          patchEntry(id, { state: 'waiting', waitReason: 'rate', waitUntil: Date.now() + pause })
          await sleepUntil(Date.now() + pause, copyStopRef)
          continue
        }

        // A body carrying `status` is the read-back diff's verdict — partial
        // and unverified included. HTTP status is not the signal here, and
        // success is never inferred from the write call.
        if (data?.status) return { state: 'done', result: data }

        // copy-flash-sale only 502s when copyFlashSale threw, which happens at
        // or before create_shop_flash_sale — so no session exists to be unsure
        // about.
        return {
          state: 'done',
          error: data?.error ?? t('flashDeals.copy.httpError', { status: res.status }),
        }
      }
    },
    [patchEntry, t]
  )

  /**
   * Copies one session into N slots. Each slot gets its own request, its own
   * sync_logs row and its own verdict — a failure on one is recorded and the
   * batch moves on, never rolling back or blocking a slot that worked.
   *
   * Unreachable while COPY_ENABLED is false — the button and the confirm are
   * both disabled — but written so flipping the two flags is the only step.
   */
  const handleCopyBatch = useCallback(
    async (sale, jobs) => {
      if (!COPY_ENABLED || !sale || jobs.length === 0) return
      copyStopRef.current = false
      setTickMs(Date.now())
      const multi =
        new Set(jobs.map((j) => j.storeId)).size > 1 || jobs.some((j) => j.storeId !== sale.store_id || j.sale)
      setCopyEntries(
        jobs.map((j) => ({
          key: `${j.storeId}:${j.slot.timeslot_id}`,
          timeslotId: String(j.slot.timeslot_id),
          label: multi ? `${j.storeName} · ${slotLabel(j.slot)}` : slotLabel(j.slot),
          state: 'queued',
          waitReason: null,
          waitUntil: null,
          result: null,
          error: null,
          uncertain: false,
        }))
      )
      setCopying(true)

      try {
        const {
          data: { session },
        } = await supabase.auth.getSession()
        if (!session) {
          toast.error('You must be logged in to copy.')
          setCopyEntries([])
          return
        }

        const consumed = []
        const tally = { success: 0, partial: 0, unverified: 0, failed: 0, skipped: 0 }

        // Each store has its own rate window and lock on the server, so the
        // stores run side by side; within a store, slots go one at a time,
        // soonest first (jobs arrive in slot order per store).
        const byStore = new Map()
        for (const j of jobs) {
          if (!byStore.has(j.storeId)) byStore.set(j.storeId, [])
          byStore.get(j.storeId).push(j)
        }
        await Promise.all(
          [...byStore.values()].map(async (storeJobs) => {
            const submissions = []
            for (const job of storeJobs) {
              const key = `${job.storeId}:${job.slot.timeslot_id}`
              if (copyStopRef.current) {
                patchEntry(key, { state: 'skipped' })
                tally.skipped += 1
                continue
              }
              const patch = await copyOneSlot(sale, job, session.access_token, submissions)
              patchEntry(key, patch)
              if (patch.state === 'skipped') {
                tally.skipped += 1
                continue
              }
              const status = patch.result?.status
              if (status) tally[status] += 1
              else tally.failed += 1
              // A slot is spent if a session exists on it OR if we simply don't
              // know — offering an unknown slot again invites a duplicate.
              if (patch.result?.flashSaleId || patch.uncertain) consumed.push(key)
            }
          })
        )

        if (consumed.length > 0) {
          setConsumedSlotIds((prev) => new Set([...prev, ...consumed]))
        }

        // A summary line, never a verdict — the per-slot list is the answer and
        // stays on screen. Refetch once, not per slot.
        const parts = [
          tally.success && t('flashDeals.tally.copied', { count: tally.success }),
          tally.partial && t('flashDeals.tally.partial', { count: tally.partial }),
          tally.unverified && t('flashDeals.tally.unverified', { count: tally.unverified }),
          tally.failed && t('flashDeals.tally.failed', { count: tally.failed }),
          tally.skipped && t('flashDeals.tally.skipped', { count: tally.skipped }),
        ].filter(Boolean)
        if (tally.success === jobs.length) {
          toast.success(t('flashDeals.tally.allCopied', { count: tally.success }))
        } else {
          toast.error(t('flashDeals.tally.mixed', { parts: parts.join(t('flashDeals.tally.join')) }))
        }
        if (tally.success + tally.partial + tally.unverified > 0) fetchAll({ quiet: true })
      } catch (err) {
        console.error('[flash-deals] copy batch failed', err)
        toast.error(t('flashDeals.copy.batchFailed'))
      } finally {
        copyStopRef.current = false
        setCopying(false)
      }
    },
    [copyOneSlot, patchEntry, fetchAll, t]
  )

  const grouped = useMemo(() => {
    const out = { ongoing: [], upcoming: [], expired: [] }
    for (const sale of sales) out[liveState(sale, nowMs)].push(sale)
    // Upcoming reads best soonest-first; the query sorts newest-first, which is
    // right for ongoing and expired.
    out.upcoming.reverse()
    return out
  }, [sales, nowMs])

  const openSale = sales.find((s) => s.id === openSaleId) ?? null
  const copySale = sales.find((s) => s.id === copySaleId) ?? null

  const sortItems = useCallback(
    (rows) =>
      [...(rows ?? [])].sort(
        (a, b) =>
          (b.status === 1) - (a.status === 1) ||
          (a.item_name ?? '').localeCompare(b.item_name ?? '') ||
          (a.model_name ?? '').localeCompare(b.model_name ?? '')
      ),
    []
  )

  const openItems = useMemo(
    () => (openSale ? sortItems(itemsBySale[openSale.id]) : []),
    [openSale, itemsBySale, sortItems]
  )
  const rejectedCount = openItems.filter((i) => i.status === 4 || i.status === 5).length
  const visible = grouped[tab] ?? []

  // One line per store that has auto-renew on or a template saved.
  const templateStores = useMemo(() => {
    const names = new Map(sales.map((s) => [s.store_id, s.stores?.shop_name ?? t('flashDeals.unknownStore')]))
    const ids = new Set([
      ...Object.keys(renewTemplates),
      ...Object.values(renewRules).filter((r) => r.enabled).map((r) => r.store_id),
    ])
    return [...ids]
      .filter((id) => names.has(id))
      .map((id) => ({ storeId: id, name: names.get(id), template: renewTemplates[id] ?? null }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [sales, renewTemplates, renewRules, t])

  const toggleSelect = useCallback((id, next) => {
    setSelectedIds((prev) => {
      const out = new Set(prev)
      if (next) out.add(id)
      else out.delete(id)
      return out
    })
  }, [])

  return (
    <div className="pb-24">
      <header className="sticky top-0 z-10 bg-[#FAF9F6] px-4 pt-4 pb-2">
        <h1 className="text-xl font-bold text-[#1F2937]">⚡ {t('flashDeals.title')}</h1>
        <p className="text-sm text-[#6B7280]">{t('flashDeals.subtitle')}</p>
      </header>

      <div className="mx-4 my-3 rounded-2xl border border-[#2563EB]/30 bg-[#2563EB]/10 p-3">
        <p className="text-xs text-[#2563EB]">ℹ️ {t('flashDeals.monitoringNote')}</p>
      </div>

      {templateStores.length > 0 && (
        <div className="mx-4 mb-3 rounded-2xl border border-[#E8E6E1] bg-white p-3">
          <p className="mb-1 flex items-center gap-1.5 text-xs font-medium text-[#1F2937]">
            <Bookmark className="h-3.5 w-3.5 text-gray-400" />
            {t('flashDeals.autoRenew.templateStripTitle')}
          </p>
          {templateStores.map(({ storeId, name, template }) => (
            <p key={storeId} className="text-[11px] text-[#6B7280]">
              {template
                ? t('flashDeals.autoRenew.templateStrip', {
                    store: name,
                    count: template.item_count,
                    id: template.source_flash_sale_id ?? '—',
                    when: formatDateTime(locale, template.updated_at),
                  })
                : t('flashDeals.autoRenew.templateNone', { store: name })}
            </p>
          ))}
        </div>
      )}

      <div className="px-4">
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList className="grid w-full grid-cols-3 bg-[#F3F4F6]">
            {/* value= is the stable tab key that `grouped` is keyed by; only
                the visible label goes through t(). */}
            <TabsTrigger value="ongoing">
              {t('flashDeals.tabs.ongoing')} ({grouped.ongoing.length})
            </TabsTrigger>
            <TabsTrigger value="upcoming">
              {t('flashDeals.tabs.upcoming')} ({grouped.upcoming.length})
            </TabsTrigger>
            <TabsTrigger value="expired">
              {t('flashDeals.tabs.expired')} ({grouped.expired.length})
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {selectedIds.size > 0 && (
        <div className="mx-4 mt-3 flex items-center justify-between rounded-xl border border-[#2563EB]/30 bg-[#2563EB]/5 px-3 py-2">
          <span className="text-xs text-[#2563EB]">
            {t('flashDeals.selectedCount', { count: selectedIds.size })}
          </span>
          <div className="flex items-center gap-3">
            {COPY_ENABLED && (
              <button
                type="button"
                onClick={() => {
                  setCopyEntries([])
                  setMultiCopyIds(sales.filter((s) => selectedIds.has(s.id)).map((s) => s.id))
                }}
                className="flex items-center gap-1 rounded-lg bg-[#2563EB] px-2.5 py-1 text-xs font-medium text-white active:bg-[#2563EB]/90"
              >
                <CopyIcon className="h-3.5 w-3.5" />
                {t('flashDeals.copySelected', { count: selectedIds.size })}
              </button>
            )}
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              className="text-xs text-[#2563EB] underline"
            >
              {t('flashDeals.clear')}
            </button>
          </div>
        </div>
      )}

      <div className="mt-3 px-4">
        {loading ? (
          <div className="flex flex-col gap-2">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-16 w-full rounded-xl" />
            ))}
          </div>
        ) : visible.length === 0 ? (
          <p className="mt-8 text-center text-sm text-gray-500">
            {/* The old form interpolated the TAB KEY straight into English
                prose (`No ${tab} sessions.`), so zh-CN would have rendered the
                raw key 'upcoming'/'expired' mid-sentence. One key per tab. */}
            {sales.length === 0
              ? t('flashDeals.noDataYet')
              : t(`flashDeals.emptyTab.${tab}`)}
          </p>
        ) : (
          <div className="overflow-hidden rounded-2xl border border-[#E8E6E1] bg-white shadow-card">
            {/* Column headers exist only where the table layout does. */}
            <div
              className={cn(
                'hidden items-center gap-3 border-b border-[#E8E6E1] bg-[#FAF9F6] px-3 py-2 text-[10px] font-medium uppercase tracking-wide text-gray-500 md:grid',
                GRID_COLS
              )}
            >
              <span />
              <span>{t('flashDeals.columns.timeSlot')}</span>
              <span>{t('flashDeals.columns.flashSaleId')}</span>
              <span>{t('flashDeals.columns.items')}</span>
              <span>{t('flashDeals.columns.clicks')}</span>
              <span>{t('flashDeals.columns.remind')}</span>
              <span>{t('flashDeals.columns.status')}</span>
              <span>{t('flashDeals.columns.renew')}</span>
              <span className="text-right">{t('flashDeals.columns.actions')}</span>
            </div>

            {visible.map((sale) => (
              <div key={sale.id}>
                <SessionRow
                  sale={sale}
                  state={liveState(sale, nowMs)}
                  nowMs={nowMs}
                  selected={selectedIds.has(sale.id)}
                  onSelect={(next) => toggleSelect(sale.id, next)}
                  expanded={expandedId === sale.id}
                  onToggleExpand={() => setExpandedId((prev) => (prev === sale.id ? null : sale.id))}
                  syncing={syncingId === sale.id}
                  onSync={handleSyncSession}
                  onCopy={(s) => {
                    setCopyEntries([])
                    setCopySaleId(s.id)
                  }}
                  onDetails={(s) => setOpenSaleId(s.id)}
                  autoRenew={!!renewRules[sale.store_id]?.enabled}
                  onAutoRenew={(next) => handleAutoRenew(sale, next)}
                  renewAttempt={renewAttempts[String(sale.flash_sale_id)]}
                  isTemplate={
                    String(renewTemplates[sale.store_id]?.source_flash_sale_id ?? '') ===
                    String(sale.flash_sale_id)
                  }
                  onSetTemplate={setTemplateConfirmSale}
                />

                {expandedId === sale.id && (
                  <div className="border-b border-[#E8E6E1] bg-[#FAF9F6] px-3 py-2">
                    {loadingItemsFor === sale.id ? (
                      <div className="space-y-2">
                        {Array.from({ length: 3 }).map((_, i) => (
                          <Skeleton key={i} className="h-14 w-full rounded-lg" />
                        ))}
                      </div>
                    ) : (itemsBySale[sale.id] ?? []).length === 0 ? (
                      <p className="py-3 text-center text-xs text-gray-400">
                        {t('flashDeals.noItemData')}
                      </p>
                    ) : (
                      sortItems(itemsBySale[sale.id]).map((item) => (
                        <ItemRow key={item.id} item={item} />
                      ))
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Existing detail sheet, unchanged in structure. */}
      <Sheet open={!!openSale} onOpenChange={(open) => !open && setOpenSaleId(null)}>
        <SheetContent
          side="bottom"
          closeButtonClassName={SHEET_CLOSE_SAFE_TOP}
          className="!h-screen w-full gap-0 rounded-t-2xl border-[#E8E6E1] bg-white p-0"
        >
          {/* pr-12 keeps the header clear of the sheet's own close X, which is
              absolutely positioned at top-3 right-3 (see ui/sheet.jsx). */}
          <SheetHeader className="border-b border-[#E8E6E1] px-4 pb-4 pt-safe-header pr-12">
            <SheetTitle className="text-[#1F2937]">
              {openSale ? slotLabel(openSale) : t('flashDeals.session')}
            </SheetTitle>
            {openSale && (
              <p className="text-xs text-[#6B7280]">
                {openSale.stores?.shop_name} ·{' '}
                <Countdown sale={openSale} state={liveState(openSale, nowMs)} nowMs={nowMs} />
              </p>
            )}
          </SheetHeader>

          <div className="flex-1 overflow-y-auto px-4 pb-8">
            {openSale && (
              <div className="flex gap-4 border-b border-[#ECECEC] py-3 text-xs text-[#6B7280]">
                <span className="flex items-center gap-1">
                  <Eye className="h-3.5 w-3.5" />{' '}
                  {t('flashDeals.clicksCount', { count: openSale.click_count ?? 0 })}
                </span>
                <span className="flex items-center gap-1">
                  <Bell className="h-3.5 w-3.5" />{' '}
                  {t('flashDeals.remindersCount', { count: openSale.remindme_count ?? 0 })}
                </span>
                <span>{t('flashDeals.variantsCount', { count: openItems.length })}</span>
              </div>
            )}
            {openSale && <SessionDetails sale={openSale} nowMs={nowMs} />}
            {openSale && (
              <AutoRenewRow
                sale={openSale}
                rule={renewRules[openSale.store_id]}
                attempt={renewAttempts[String(openSale.flash_sale_id)]}
                template={renewTemplates[openSale.store_id]}
                onChange={(next) => handleAutoRenew(openSale, next)}
                onSetTemplate={setTemplateConfirmSale}
              />
            )}
            {loadingItemsFor === openSaleId ? (
              <div className="space-y-2 py-3">
                {Array.from({ length: 5 }).map((_, i) => (
                  <Skeleton key={i} className="h-16 w-full rounded-lg" />
                ))}
              </div>
            ) : openItems.length === 0 ? (
              <p className="py-8 text-center text-xs text-gray-400">{t('flashDeals.noItemData')}</p>
            ) : (
              <>
                {rejectedCount > 0 && (
                  <div className="mt-3 flex items-center gap-1.5 rounded-lg border border-yellow-300 bg-yellow-50 px-2 py-1.5">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-yellow-600" />
                    <span className="text-[11px] text-yellow-800">
                      {t('flashDeals.rejectedVariants', { count: rejectedCount })}
                    </span>
                  </div>
                )}
                {openItems.map((item) => (
                  <ItemRow key={item.id} item={item} />
                ))}
              </>
            )}
          </div>
        </SheetContent>
      </Sheet>

      <TemplateConfirmDialog
        sale={templateConfirmSale}
        current={templateConfirmSale ? renewTemplates[templateConfirmSale.store_id] : null}
        saving={savingTemplate}
        onCancel={() => setTemplateConfirmSale(null)}
        onConfirm={handleSetTemplate}
      />

      <MultiCopySheet
        open={!!multiCopyIds}
        sales={(multiCopyIds ?? []).map((id) => sales.find((s) => s.id === id)).filter(Boolean)}
        onClose={() => setMultiCopyIds(null)}
        onConfirm={handleCopyBatch}
        onStop={() => {
          copyStopRef.current = true
        }}
        copying={copying}
        entries={copyEntries}
        consumedSlotIds={consumedSlotIds}
        nowMs={nowMs}
        tickMs={tickMs}
      />

      <CopySheet
        open={!!copySale}
        sale={copySale}
        stores={shopeeStores}
        items={copySale ? itemsBySale[copySale.id] : []}
        itemsLoading={loadingItemsFor === copySaleId}
        onClose={() => setCopySaleId(null)}
        onConfirm={handleCopyBatch}
        onStop={() => {
          copyStopRef.current = true
        }}
        copying={copying}
        entries={copyEntries}
        consumedSlotIds={consumedSlotIds}
        nowMs={nowMs}
        tickMs={tickMs}
      />
    </div>
  )
}
