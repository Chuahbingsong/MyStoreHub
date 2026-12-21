import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Check, Copy, Loader2, MessageCircle, Package, Printer, RefreshCw, ScanLine, Search, Truck, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Separator } from '@/components/ui/separator'
import { Skeleton } from '@/components/ui/skeleton'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import {
  Sheet,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SHEET_CLOSE_SAFE_TOP,
} from '@/components/ui/sheet'
import PrintAwbConfirmDialog from '@/components/PrintAwbConfirmDialog'
import TikTokRejectCancelDialog from '@/components/TikTokRejectCancelDialog'
import PrintAwbMarkPrintedDialog from '@/components/PrintAwbMarkPrintedDialog'
import PullToRefresh from '@/components/PullToRefresh'
import { QtyMark } from '@/components/MultiQty'
import { useQtyLabels } from '@/hooks/useQtyLabels'
import { supabase } from '@/lib/supabase'
import { selectAllPaged } from '@/lib/supabaseSelect'
import { fetchOrderRows } from '@/lib/ordersFetch'
import { queryClient as appQueryClient } from '@/lib/queryClient'
import { cn } from '@/lib/utils'
import {
  isMultiQty,
  MULTI_QTY_LINE_CLS,
  MULTI_QTY_ROW_BLEED_CLS,
  MULTI_QTY_THUMB_BADGE_CLS,
  VARIANT_CLS,
} from '@/lib/multiQty'
import { getAutoSyncOrdersEnabled } from '@/lib/preferences'
import { apiUrl, describeRequestError } from '@/lib/apiBase'
import { excludeHiddenStores, hiddenStoreIds } from '@/lib/storeVisibility'
import { useForegroundRefresh } from '@/hooks/useForegroundRefresh'
import {
  deliverPdf,
  describeFailedOrders,
  downloadAwbResponse,
  logPrintAwbFailure,
  PRINTABLE_PLATFORMS,
  printAwbErrorMessage,
  printAwbPath,
} from '@/lib/awb'
import {
  confirmPendingAwbPrint,
  dismissPendingAwbPrint,
  finalizeAwbDelivery,
  usePendingAwbPrint,
} from '@/lib/awbPrintPrompt'
import { useTranslation } from '@/lib/i18n/I18nContext'
import { useDateTime } from '@/lib/i18n/datetime'
import { BUYER_MASKED_PLATFORMS, PLATFORM_LABELS, platformDisplayName } from '@/lib/orderDisplay'
import { STATUS, statusKeyFor, isNewOrderStatusKey } from '@/lib/orderStatus'

const AUTO_SYNC_INTERVAL_MS = 60_000

// sync-orders.js reports per-store failures as `errors: [{ storeId, error }]`
// (not a single `error` string) whenever at least one store fails. Surfacing
// `data.error` alone — what most other endpoints use — would silently miss
// this shape and fall through to a generic message.
function describeSyncError(data) {
  if (data?.error) return data.error
  if (Array.isArray(data?.errors) && data.errors.length > 0) {
    return data.errors.map((e) => e.error).filter(Boolean).join('; ') || null
  }
  return null
}

const PLATFORM_META = {
  Shopee: {
    badge: 'bg-orange-500/15 text-orange-600',
    chipActive: 'bg-orange-500/15 text-orange-600',
    tint: 'bg-orange-500/10',
  },
  Lazada: {
    badge: 'bg-blue-500/15 text-blue-600',
    chipActive: 'bg-blue-500/15 text-blue-600',
    tint: 'bg-blue-500/10',
  },
  TikTok: {
    badge: 'bg-gray-500/15 text-gray-600',
    chipActive: 'bg-gray-500/15 text-gray-600',
    tint: 'bg-gray-400/15',
  },
  Shopify: {
    badge: 'bg-green-500/15 text-green-600',
    chipActive: 'bg-green-500/15 text-green-600',
    tint: 'bg-green-500/10',
  },
  // Violet: the one hue not already taken by a marketplace, so a website
  // order is distinguishable at a glance in a mixed list.
  Website: {
    badge: 'bg-violet-500/15 text-violet-600',
    chipActive: 'bg-violet-500/15 text-violet-600',
    tint: 'bg-violet-500/10',
  },
}

// Shared pill style for the small informational flags on an order card
// (Waiting for payment / Printed / Auto-pack failed / Auto-packed) — one
// consistent size/weight regardless of which flag is showing.
const BADGE_CLS = 'inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] font-medium leading-none'

// Shared tap-target size for card/sheet action buttons (Pack, Cancel, Print
// AWB, Track) — bigger than the base shadcn "sm" size for comfortable mobile
// tapping, kept consistent across every action so none feel like an outlier.
const ACTION_BTN_CLS = 'h-9 rounded-lg px-3 text-[13px] font-medium'

// Filter values are STABLE KEYS, never display labels — the same fix Products
// needed. `printedFilter === 'Printed'` and `platformFilter !== 'All'` were
// comparisons against on-screen English: the first translated label would have
// made the platform chips filter nothing and the printed chips invert.
//
// Brand names double as their own keys: Shopee / Lazada / TikTok / Shopify
// are also the values in order.platform and read the same in both locales,
// so using them as keys AND as on-screen text is safe.
//
// Two entries are NOT safe that way and are translated at render instead:
// ALL_FILTER (pure chrome) via t('orders.filters.all'), and 'Website' —
// a common noun rather than a brand, which a zh-CN user should read as 官网.
// Both still compare as these stable keys; only the label is swapped, by
// platformDisplayName() in src/lib/orderDisplay.js.
const ALL_FILTER = 'all'

const PLATFORM_FILTERS = [ALL_FILTER, 'Shopee', 'Lazada', 'TikTok', 'Shopify', 'Website']

const PRINTED_FILTERS = [ALL_FILTER, 'notPrinted', 'printed']

// The tab holding "Packed" orders — the ones already shipped-out via
// ship_order and now waiting on an AWB label (plus RETRY_SHIP: a shipment
// was arranged but the attempt failed and needs another try). READY_TO_SHIP
// ("To Pack") lives in the "new" tab instead — it needs Pack, not a label.
const TO_PACK_TAB = 'inprocess'

// Catch-all tab for any Shopee order_status we don't have a mapping for yet.
// An order must never silently disappear from every tab just because Shopee
// added/returned a status this app doesn't know about — see getOrderTab().
const OTHER_TAB = 'other'

// 'To Pack' (READY_TO_SHIP) buckets into the "New Orders" tab — that's the
// point where the seller actually needs to act (call ship_order).
// 'Unpaid' (UNPAID) gets its own tab: it can never be packed until Shopee
// itself flips the order to READY_TO_SHIP once the buyer pays. EXCEPT Cash
// on Delivery: there's no payment gateway to wait on, so a COD order sitting
// at UNPAID is just Shopee's normal brief pre-confirmation window, not a
// buyer who hasn't paid — see isCodPayment() and getOrderTab() below. It's
// bucketed into "New Orders" alongside READY_TO_SHIP so the seller sees it
// where they're already looking, rather than in a tab whose whole point is
// "nothing to do yet, still waiting on the buyer." This is purely a tab
// placement — Pack button (STATUS.TO_PACK guard below) and auto-pack
// (api/_lib/autoPack.js) both key off order_status === 'READY_TO_SHIP', not
// tab, so a COD order still at UNPAID simply shows no Pack button yet,
// exactly like INVOICE_PENDING already does in this same tab.
// 'To Confirm Receipt' (courier has it, buyer hasn't confirmed) buckets into
// Shipped — from the seller's point of view there's nothing left to do.
// 'Cancel Requested' (IN_CANCEL, a BUYER-initiated cancellation awaiting the
// seller) gets its OWN tab — NOT Cancelled. It's a live, refund-bearing,
// time-sensitive decision (Shopee auto-accepts after ~2 days of no response),
// exactly the same reasoning as 'Return Requested' below. Folding it into
// Cancelled (implicitly "done, nothing to do") is precisely how these requests
// went unanswered before.
// 'Return Requested' (TO_RETURN) gets its own tab, not Cancelled: unlike a
// cancellation, a return is often time-sensitive and requires the seller to
// accept/dispute it — folding it into Cancelled (a tab whose implicit
// meaning is "done, nothing to do") risks a seller missing the deadline.
// 'Returned' shares that tab but is the OPPOSITE end of the same lifecycle:
// the return is finished and the goods are physically back. It exists as a
// separate label rather than reusing 'Return Requested' because the two must
// stay tellable apart inside the Returns tab — one still needs a decision, the
// other is a stock/refund reconciliation. Only Lazada reaches it today (Shopee
// exposes no post-return status; see LAZADA_STATUS_MAP in lib/orderStatus.js).
//
// STATUS (the canonical keys) and the three raw->key platform maps now live in
// src/lib/orderStatus.js — Scan and Dashboard need the same vocabulary, and
// keeping a second copy here is what the note above warns against. The tab
// bucketing below is Orders' own concern and stays here.

// STATUS_LABEL is gone: all twelve labels now live in the shared `status:`
// dictionary namespace and are resolved HERE, at render, never stored.
//
// Resolving late is the same discipline the date fields already follow (see
// the note on orderedAt in mapSupabaseOrder): a label baked into the mapper
// would be pinned to whichever locale was active during the fetch, so
// switching language would leave stale English statuses on screen until the
// next refetch.
//
// An unmapped status has no key, so its raw platform string is shown verbatim
// — data passthrough, the same treatment it gets in getOrderTab's OTHER_TAB.
function statusLabel(t, order) {
  return order.statusKey ? t(`status.${order.statusKey}`) : order.rawStatus
}

const STATUS_TO_TAB = {
  [STATUS.UNPAID]: 'unpaid',
  [STATUS.INVOICE_PENDING]: 'new',
  [STATUS.TO_PACK]: 'new',
  [STATUS.PACKED]: 'inprocess',
  [STATUS.RETRY_SHIPMENT]: 'inprocess',
  [STATUS.SHIPPED]: 'shipped',
  [STATUS.TO_CONFIRM_RECEIPT]: 'shipped',
  [STATUS.COMPLETED]: 'completed',
  [STATUS.CANCEL_REQUESTED]: 'cancelRequests',
  [STATUS.RETURN_REQUESTED]: 'returns',
  [STATUS.RETURNED]: 'returns',
  [STATUS.CANCELLED]: 'cancelled',
}

// isCodPayment/isNewOrderStatusKey now live in src/lib/orderStatus.js — the
// push notifier (api/_lib/pushNotify.js) needs the exact same "is this a New
// Order" rule so a COD order notifies as soon as it appears here instead of
// waiting for Shopee to flip it to READY_TO_SHIP, and keeping a second copy
// of the COD match here is exactly the drift that file's header warns about.

// Defensive lookup — always resolves to a real, visible tab, even for a
// status this app has never seen before (statusKey null, see mapSupabaseOrder).
function getOrderTab(order) {
  if (order.statusKey && isNewOrderStatusKey(order.statusKey, order.payment)) return 'new'
  return (order.statusKey ? STATUS_TO_TAB[order.statusKey] : undefined) ?? OTHER_TAB
}

const STATUS_BADGE = {
  [STATUS.UNPAID]: 'bg-gray-200 text-gray-600',
  [STATUS.INVOICE_PENDING]: 'bg-orange-500/15 text-orange-600',
  [STATUS.TO_PACK]: 'bg-yellow-600/15 text-yellow-700',
  [STATUS.PACKED]: 'bg-yellow-600/15 text-yellow-700',
  [STATUS.RETRY_SHIPMENT]: 'bg-orange-600/15 text-orange-700',
  [STATUS.SHIPPED]: 'bg-green-500/15 text-green-600',
  [STATUS.TO_CONFIRM_RECEIPT]: 'bg-green-500/15 text-green-600',
  [STATUS.COMPLETED]: 'bg-teal-500/15 text-teal-600',
  [STATUS.CANCEL_REQUESTED]: 'bg-amber-500/15 text-amber-700',
  [STATUS.RETURN_REQUESTED]: 'bg-amber-500/15 text-amber-700',
  // Same amber family as 'Return Requested' (they share the Returns tab), one
  // step deeper because this one is terminal — nothing is pending on it.
  [STATUS.RETURNED]: 'bg-amber-600/15 text-amber-800',
  [STATUS.CANCELLED]: 'bg-red-500/15 text-red-600',
}

const DEFAULT_STATUS_BADGE = 'bg-gray-200 text-gray-600'

// This column shows each MARKETPLACE's own wording for a status, not the
// app's — that is its whole purpose, so it is mostly platform DATA rather than
// chrome and is NOT uniformly translated.
//
// Shopee is the exception: the seller works in Shopee Seller Centre, which has
// its own zh-CN vocabulary, so Shopee's row goes through t() and reads in
// Seller Centre's Chinese. Its values below are dictionary KEYS, not text.
//
// Lazada, TikTok and Shopify stay as literal English: that is the wording
// those consoles actually show, and there is no verified Chinese for them.
// Inventing one would misreport what the seller will see on that platform.
const MARKETPLACE_STATUS_SHOPEE_KEYS = {
  [STATUS.UNPAID]: 'unpaid',
  [STATUS.INVOICE_PENDING]: 'invoicePending',
  [STATUS.TO_PACK]: 'processed',
  [STATUS.PACKED]: 'processed',
  [STATUS.RETRY_SHIPMENT]: 'retryShipment',
  [STATUS.SHIPPED]: 'shipped',
  [STATUS.TO_CONFIRM_RECEIPT]: 'toConfirmReceive',
  [STATUS.CANCEL_REQUESTED]: 'cancellationRequested',
  [STATUS.RETURN_REQUESTED]: 'toReturnRefund',
  [STATUS.CANCELLED]: 'cancelled',
}

const MARKETPLACE_STATUS = {
  // Corrected against LAZADA_STATUS_MAP below and live Lazada data. The old
  // values here were a placeholder written before Lazada was connected and were
  // simply wrong — they claimed Lazada's word for canonical Unpaid was
  // "Pending", when Lazada's `pending` actually means paid-and-awaiting-pack
  // (canonical 'To Pack'), and its `unpaid` is the awaiting-payment state.
  //
  // Keyed on the canonical label, so where LAZADA_STATUS_MAP is many-to-one
  // this names only one of the collapsed statuses — the same lossiness Shopee
  // has ('To Pack' and 'Packed' both showing "Processed"). Here that means a
  // `ready_to_ship` order reads "Ready to Ship", and a `returned`/`failed` one
  // reads "Canceled".
  //
  // A `confirmed` order now reads "Delivered" (it maps to canonical 'Completed'
  // — see LAZADA_STATUS_MAP below for why). That is the least-bad wording: the
  // order IS settled, and Seller Centre's own word for the state is not exposed
  // in any list this app can see.
  //
  // "Canceled" is spelled with one 'l' on purpose: that is Lazada's own
  // spelling, and this table shows the marketplace's wording, not the app's.
  Lazada: {
    [STATUS.UNPAID]: 'Unpaid',
    [STATUS.TO_PACK]: 'Pending',
    [STATUS.PACKED]: 'Ready to Ship',
    [STATUS.SHIPPED]: 'Shipped',
    [STATUS.COMPLETED]: 'Delivered',
    // Collapses returned / shipped_back / shipped_back_success /
    // package_returned, so this names only the representative — the same
    // lossiness 'To Pack' and 'Packed' already have here.
    [STATUS.RETURNED]: 'Returned',
    [STATUS.CANCELLED]: 'Canceled',
  },
  // Audited against TIKTOK_STATUS_MAP / TikTok Shop's documented order_status
  // enum and Seller Center's own status vocabulary — replaces the earlier
  // placeholder guess (the previous values here were never checked against
  // TikTok's real vocabulary at all). Still not verified against a live
  // sandbox order — confirm before relying on it for real decisions.
  //
  // Keyed on the canonical label, so where TIKTOK_STATUS_MAP is many-to-one
  // this can only name one of the collapsed statuses — the same lossiness
  // Shopee already has ('To Pack' and 'Packed' both showing "Processed").
  // Here that means an ON_HOLD order reads "Unpaid" and an AWAITING_COLLECTION
  // one reads "Awaiting Collection" even if it was PARTIALLY_SHIPPING. There
  // is deliberately no 'Invoice Pending' entry: no TikTok status maps to that
  // label any more, so one here would be dead.
  TikTok: {
    [STATUS.UNPAID]: 'Unpaid',
    [STATUS.TO_PACK]: 'Awaiting Shipment',
    [STATUS.PACKED]: 'Awaiting Collection',
    [STATUS.SHIPPED]: 'In Transit',
    [STATUS.TO_CONFIRM_RECEIPT]: 'Delivered',
    [STATUS.COMPLETED]: 'Completed',
    [STATUS.CANCELLED]: 'Cancelled',
  },
  // Shopify isn't connected yet — this is still an unverified placeholder, and
  // there is no shopify entry in RAW_STATUS_MAP_BY_PLATFORM to feed it. It is
  // the last remaining table in this file of the kind Lazada and TikTok have
  // both now been corrected out of.
  Shopify: {
    [STATUS.UNPAID]: 'Unfulfilled',
    [STATUS.TO_PACK]: 'Unfulfilled',
    [STATUS.PACKED]: 'Unfulfilled',
    [STATUS.SHIPPED]: 'Fulfilled',
    [STATUS.CANCELLED]: 'Cancelled',
  },
}

// Falls back to the app's own label (or, for an unmapped status, the raw
// platform string) when this marketplace has no wording of its own for the
// state — unchanged behaviour, just keyed off statusKey now.
function getMarketplaceStatus(t, order) {
  if (!order.statusKey) return statusLabel(t, order)

  if (order.platform === 'Shopee') {
    const key = MARKETPLACE_STATUS_SHOPEE_KEYS[order.statusKey]
    return key ? t(`orders.marketplaceStatus.shopee.${key}`) : statusLabel(t, order)
  }

  // Every other platform's own English wording, verbatim.
  return MARKETPLACE_STATUS[order.platform]?.[order.statusKey] ?? statusLabel(t, order)
}

// `key` is the stable tab id — it is the URL's ?tab= value, the key of
// STATUS_TO_TAB and of tabCounts, and what getInitialTab validates. The label
// is looked up from it at render, so tab wording can change freely.
const TABS = [
  { key: 'unpaid', badgeClass: 'bg-gray-200 text-gray-600' },
  { key: 'new', badgeClass: 'bg-red-500 text-white' },
  { key: 'inprocess', badgeClass: 'bg-yellow-500 text-gray-900' },
  { key: 'shipped', badgeClass: 'bg-[#2563EB] text-white' },
  { key: 'completed' },
  // Buyer-initiated cancellations awaiting the seller's approve/reject. Red
  // badge (like New Orders) because it's time-sensitive: Shopee auto-accepts
  // after ~2 days of no response.
  { key: 'cancelRequests', badgeClass: 'bg-red-500 text-white' },
  { key: 'returns', badgeClass: 'bg-amber-500 text-white' },
  { key: 'cancelled' },
  // Safety net only — should stay at 0 in normal operation. A non-zero count
  // here means Shopee returned a status SHOPEE_STATUS_MAP doesn't know about
  // yet (check the console for a "[orders] unmapped Shopee order_status" warning).
  { key: 'other', badgeClass: 'bg-gray-400 text-white' },
]

const TAB_KEYS = new Set(TABS.map((tab) => tab.key))

// Hard ceiling on the paged order fetch. Generous enough that it should never
// trip in practice (~20 pages), but it exists so "too many orders to load" is a
// LOUD, visible state rather than a silent short list — the failure mode that
// PostgREST's 1000-row cap produced for free.
const ORDERS_CEILING = 20_000
const DEFAULT_TAB = 'new'

// A mobile pull-to-refresh is a full page reload, which wipes React state —
// reading the tab from the URL on mount (rather than always defaulting to
// DEFAULT_TAB) is what makes the active tab survive that reload. Falls back
// to the default for a missing/stale/hand-edited ?tab= value instead of
// trusting it blindly.
function getInitialTab(searchParams) {
  const fromUrl = searchParams.get('tab')
  return TAB_KEYS.has(fromUrl) ? fromUrl : DEFAULT_TAB
}


// shipping_method is whichever of pickup/dropoff/non_integrated Shopee's
// info_needed selected when ship_order fired (see api/_lib/shopeeShip.js).
// The raw values are the stable keys; an unrecognised one falls through to
// Shopee's own string rather than being mislabelled.
const SHIPPING_METHODS = ['pickup', 'dropoff', 'non_integrated']

function shippingMethodLabel(t, method) {
  return SHIPPING_METHODS.includes(method) ? t(`orders.shippingMethod.${method}`) : method
}

function awbFilename(orderSnList) {
  return orderSnList.length === 1
    ? `AWB-${orderSnList[0]}.pdf`
    : `AWB-${orderSnList.length}-orders.pdf`
}

// Lazada's fulfilment actions all live on api/lazada.js (?action=...), the
// project being at the serverless-function cap. 'ship' is the Pack button's
// action name on Shopee and means the same thing here: pack the order.
// Seller-initiated cancel is deliberately absent — Lazada counts it against
// the shop's rating, so this app only handles buyer cancellations there.
const LAZADA_ACTIONS = {
  ship: 'pack',
  rts: 'rts',
  accept_buyer_cancel: 'buyer-cancel',
  reject_buyer_cancel: 'buyer-cancel',
}

// TikTok's live on api/tiktok.js the same way. 'ship' is Ship Package
// (arrange shipment) — on TikTok that single call is the whole of Pack; there
// is no separate ready-to-ship step. No seller-initiated cancel here either.
const TIKTOK_ACTIONS = {
  ship: 'pack',
  accept_buyer_cancel: 'buyer-cancel',
  reject_buyer_cancel: 'buyer-cancel',
}

// Display label (order.platform) -> the api/<slug>.js function and its
// ?action= names.
const ACTION_ENDPOINTS = {
  Lazada: { slug: 'lazada', actions: LAZADA_ACTIONS },
  TikTok: { slug: 'tiktok', actions: TIKTOK_ACTIONS },
}

// extra: { rejectReason, comment } — TikTok's reject needs a reason from its
// current list (see TikTokRejectCancelDialog); Lazada ignores both.
async function postPlatformAction(session, order, action, extra = {}) {
  const { slug, actions } = ACTION_ENDPOINTS[order.platform]
  const platformAction = actions[action]
  if (!platformAction) {
    return { ok: false, error: `“${action}” is not available for ${order.platform} orders in this app.`, data: {} }
  }

  const res = await fetch(apiUrl(`/api/${slug}?action=${platformAction}`), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      store_id: order.store_id,
      order_sn: order.platform_order_id,
      // Only read by ?action=buyer-cancel.
      ...(platformAction === 'buyer-cancel'
        ? {
            decision: action === 'accept_buyer_cancel' ? 'accept' : 'reject',
            ...(extra.rejectReason ? { reject_reason: extra.rejectReason } : {}),
            ...(extra.comment ? { comment: extra.comment } : {}),
          }
        : {}),
    }),
  })
  const data = await res.json().catch(() => ({}))

  if (!res.ok || !data.success) {
    console.log(
      `[${slug}-action] ${platformAction} ${order.platform_order_id} failed at step "${data.step ?? 'unknown'}"`,
      '\nerror:',
      data.error,
      '\nfull response:',
      JSON.stringify(data, null, 2)
    )
  }

  return { ok: res.ok && data.success, error: data.error, data }
}

async function postOrderAction(session, order, action, extra = {}) {
  // order.platform is the display label (PLATFORM_LABELS), not the raw slug.
  if (ACTION_ENDPOINTS[order.platform]) return postPlatformAction(session, order, action, extra)

  const res = await fetch(apiUrl('/api/shopee/order-action'), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      store_id: order.store_id,
      order_sn: order.platform_order_id,
      action,
    }),
  })
  const data = await res.json().catch(() => ({}))

  if (!res.ok || !data.success) {
    // Shopee's real reason lives in the full body; keep it in the console.
    console.log(
      `[order-action] ${action} ${order.platform_order_id} failed at step "${data.step ?? 'unknown'}"`,
      '\nerror:',
      data.error,
      '\nfull response:',
      JSON.stringify(data, null, 2)
    )
  }

  return { ok: res.ok && data.success, error: data.error, data }
}


// Buyer line on the card and the detail sheet. For Lazada and TikTok, whose
// APIs mask the buyer, it folds the city in ("A**b · Banting") because the
// phone and address lines below are replaced by the hidden-by-platform note.
function buyerHeadline(t, order) {
  const name = order.buyer ?? t('orders.unknownBuyer')
  if (!order.buyerHidden || !order.region || order.region === '-') return name
  return `${name} · ${order.region}`
}

// Buyerdesk "Chat" link for Shopee / TikTok orders. Null (button hidden) when
// VITE_BUYERDESK_URL isn't set or the order has no shop to point at. Opened
// with window.open(_blank): the project has no Capacitor Browser plugin, so
// there is no existing external-open approach to reuse.
function buyerdeskChatUrl(order) {
  const base = (import.meta.env.VITE_BUYERDESK_URL ?? '').trim().replace(/\/+$/, '')
  if (!base) return null
  if (order.rawPlatform !== 'shopee' && order.rawPlatform !== 'tiktok') return null
  if (!order.shopPlatformId) return null
  const q = new URLSearchParams({
    platform: order.rawPlatform,
    shop_id: String(order.shopPlatformId),
    buyer_id: order.buyerUserId ?? '',
    buyer_name: order.buyer ?? '',
  })
  // Lets Buyerdesk look up the Shopee buyer ID when this order has none
  // (orders synced before buyer_user_id was stored).
  if (order.platform_order_id) q.set('order_sn', String(order.platform_order_id))
  return `${base}/c?${q.toString()}`
}

function mapSupabaseOrder(row, storeNames, bigsellerStoreIds, storeShopIds) {
  const platform = PLATFORM_LABELS[row.platform] ?? row.platform
  // shippedAt is passed for the website 'refunded' split (Returns vs
  // Cancelled) — see websiteRefundStatusKey in src/lib/orderStatus.js. It is
  // ignored for every other platform and status.
  const mappedStatusKey = statusKeyFor(row.platform, row.order_status, {
    shippedAt: row.shipped_at,
    lazadaCancelState: row.lazada_cancel_state,
    tiktokCancelState: row.tiktok_cancel_state,
  })

  // Never let an unrecognized status make the order vanish: fall back to the
  // raw value (still routed somewhere visible via getOrderTab's OTHER_TAB
  // fallback) and flag it loudly so the relevant map gets updated.
  if (row.order_status && !mappedStatusKey) {
    console.warn(
      `[orders] unmapped ${platform} order_status "${row.order_status}" for order ${row.platform_order_id} — showing under "Other" until the status map for this platform is updated.`
    )
  }

  // Three cases, preserved exactly from when `status` was the only field:
  //   mapped              -> statusKey set, label resolved by statusLabel()
  //   unmapped but present-> statusKey null, raw platform string shown verbatim
  //                          (Other tab, default badge) — data passthrough, the
  //                          same treatment an unknown status gets everywhere
  //   null/undefined      -> treated as Unpaid, where a row with no status has
  //                          always bucketed
  //
  // The null check is deliberately nullish, not truthy: this replaced
  // `mappedStatus ?? row.order_status ?? 'Unpaid'`, and under `??` an empty-string
  // order_status passed through as an empty string rather than becoming Unpaid.
  // Treating '' as absent here would move such a row from the Other tab into
  // Unpaid and give it a badge it never had.
  const statusKey = mappedStatusKey ?? (row.order_status == null ? STATUS.UNPAID : null)
  const storeName = storeNames?.[row.store_id] ?? ''

  // Item names are Shopee DATA. A missing one stays null so the placeholder
  // can be resolved at render, where the locale is known.
  const items = (row.order_items ?? []).map((item) => ({
    name: item.product_name || null,
    qty: item.quantity ?? 1,
    price: Number(item.price) || 0,
    variant: item.variant_name || undefined,
    image: item.image_url || null,
  }))

  return {
    id: `#${row.platform_order_id}`,
    store_id: row.store_id,
    storeName,
    // Orders of a BigSeller-fed store: Print AWB only, no Pack / cancel (the
    // API refuses them with 403 as well — this just keeps the buttons honest).
    viaBigSeller: bigsellerStoreIds?.has(row.store_id) ?? false,
    platform_order_id: row.platform_order_id,
    platform,
    buyer: row.buyer_name || null,
    // Platform buyer ID + the shop's platform ID, for the Buyerdesk Chat link.
    // (The orders query is select('*'), so buyer_user_id is already fetched.)
    buyerUserId: row.buyer_user_id || null,
    rawPlatform: row.platform,
    shopPlatformId: storeShopIds?.[row.store_id] ?? null,
    // Lazada and TikTok mask every buyer field their APIs return (see
    // BUYER_MASKED_PLATFORMS); the AWB label is the only place the full
    // details exist.
    buyerHidden: BUYER_MASKED_PLATFORMS.has(row.platform),
    phone: row.buyer_phone || '-',
    address: row.shipping_address || '-',
    region: row.region || '-',
    items:
      items.length > 0
        ? items
        : [{ name: null, qty: 1, price: Number(row.total_amount) || 0, image: null }],
    total: Number(row.total_amount) || 0,
    payment: row.payment_method || '-',
    // statusKey drives every decision (tab, badge, button guards). No display
    // label is stored at all any more — statusLabel(t, order) resolves it at
    // render, so a language switch updates every status on screen immediately.
    // rawStatus is kept only as the fallback for a status with no key.
    statusKey,
    rawStatus: row.order_status ?? null,
    // Raw timestamps, formatted at render by useDateTime() rather than here.
    // Pre-formatting them in this mapper would have pinned every date to
    // whichever locale was active during the fetch, so switching language
    // would have left stale dates on screen until the next refetch.
    orderedAt: row.order_created_at || null,
    paidAt: row.paid_at || null,
    packedAt: row.packed_at || null,
    packedBy: row.packed_by || undefined,
    // A 'failed'/'skipped' auto-pack never retries (see api/_lib/autoPack.js)
    // — the order just sits at READY_TO_SHIP forever unless a human notices,
    // so this has to be visible in the list, not just queryable in the DB.
    autoPackStatus: row.auto_pack_status || undefined,
    autoPackError: row.auto_pack_error || undefined,
    courier: row.courier_name || undefined,
    shippingMethod: row.shipping_method || undefined,
    trackingNumber: row.tracking_number || undefined,
    // Buyer-cancellation decision context (populated on IN_CANCEL orders).
    // buyerCancelReason is the free-text/enum reason the seller reads before
    // approving or rejecting; cancelBy confirms it was buyer-initiated.
    buyerCancelReason: row.buyer_cancel_reason || undefined,
    cancelReason: row.cancel_reason || undefined,
    cancelBy: row.cancel_by || undefined,
    // Lazada and TikTok: 'awaiting_seller' (Approve/Reject due) or
    // 'accepted_pending' (approved, the platform finishing it), and when the
    // platform decides on the seller's behalf. Each column is only ever set
    // for its own platform.
    cancelState: row.lazada_cancel_state || row.tiktok_cancel_state || undefined,
    cancelDeadline: row.lazada_cancel_deadline || row.tiktok_cancel_deadline || null,
    // Buyer's own checkout note. Auto-pack skips any order with one (see
    // api/_lib/autoPack.js) — surfaced prominently here since it's the reason
    // a human needs to pack the order instead.
    buyerMessage: row.buyer_message || undefined,
    // Website instant delivery. Anything other than 'instant' (missing,
    // 'standard', unknown) is a normal order with no tag.
    isInstant: row.delivery_method === 'instant',
    instantDelivery: row.instant_delivery || undefined,
    awbPrinted: row.awb_printed === true,
    awbPrintedAt: row.awb_printed_at || null,
  }
}

// Item thumbnail: real image when available, otherwise a neutral placeholder.
// A photo whose URL fails to load (expired/removed marketplace image, network
// hiccup) falls back to the same placeholder as an item with no photo, in the
// same size slot — instead of a blank gap. The failure is remembered per URL,
// so a new photo for the same slot gets a fresh attempt.
//
// `onPreview`: when given, a photo that loaded is tappable (detail sheet). The
// placeholder never is — there's nothing to enlarge.
function ItemThumb({ image, alt, tint, className, onPreview, previewLabel }) {
  const [failedSrc, setFailedSrc] = useState(null)
  if (image && failedSrc !== image) {
    const img = (
      <img
        src={image}
        alt={alt}
        onError={() => setFailedSrc(image)}
        className={cn('shrink-0 rounded-lg object-cover', className)}
      />
    )
    if (!onPreview) return img
    return (
      <button
        type="button"
        onClick={onPreview}
        aria-label={previewLabel}
        className="shrink-0 rounded-lg transition-transform active:scale-95"
      >
        {img}
      </button>
    )
  }
  return (
    <div
      className={cn(
        'flex shrink-0 items-center justify-center rounded-lg',
        tint,
        className
      )}
    >
      <Package className="h-4 w-4 text-gray-400" />
    </div>
  )
}

// `t` is threaded in rather than read from a hook: this is a plain function,
// not a component, and it is also called in a boolean position (`renderActions(...) &&`)
// where a hook would be illegal.
// Lazada's buttons. Kept apart from the Shopee branches below because the
// sets differ: no seller-initiated Cancel at all (Lazada counts it against the
// shop's rating), and Pack is gated on the raw Lazada status the pack API
// accepts rather than on the tab.
function renderLazadaActions(t, order, { grow, acting, onPack, onPrintAWB, printing, onReadyToShip, onBuyerCancel }) {
  const tab = getOrderTab(order)

  // Same neutral, identical styling as Shopee's Approve/Reject (see
  // renderActions) so neither reads as the default. Only while Lazada is
  // waiting on the seller: once approved ('accepted_pending') there is
  // nothing left to decide, so the card shows no buttons.
  if (tab === 'cancelRequests') {
    if (order.cancelState !== 'awaiting_seller') return null
    const decisionButton = (decision, labelText) => (
      <Button
        size="sm"
        variant="outline"
        disabled={acting}
        onClick={(e) => {
          e.stopPropagation()
          onBuyerCancel?.(order, decision)
        }}
        className={cn(ACTION_BTN_CLS, grow, 'border-[#E8E6E1] text-[#374151] hover:bg-[#F3F4F6] hover:text-[#1F2937]')}
      >
        {acting ? <Loader2 className="animate-spin" /> : null} {labelText}
      </Button>
    )
    return (
      <>
        {decisionButton('accept', t('orders.actions.approve'))}
        {decisionButton('reject', t('orders.actions.reject'))}
      </>
    )
  }

  // Same endpoint shape as Shopee's (printAwbPath picks api/lazada.js), so the
  // Orders page's print handlers are shared. A label exists from `packed` on.
  const printAwbButton = (className) => (
    <Button
      size="sm"
      disabled={printing}
      onClick={(e) => {
        e.stopPropagation()
        onPrintAWB?.(order)
      }}
      className={cn(ACTION_BTN_CLS, grow, className)}
    >
      {printing ? <Loader2 className="animate-spin" /> : <Printer />} {t('orders.actions.printAwb')}
    </Button>
  )

  if (tab === 'inprocess') {
    // Ready to Ship is its own step on Lazada (/order/package/rts), separate
    // from Pack, and only valid while the order is still `packed` — once it
    // is ready_to_ship the button goes away. rawStatus, not statusKey: both
    // packed and ready_to_ship map to the same canonical Packed.
    if (order.rawStatus === 'packed') {
      return (
        <>
          {printAwbButton('bg-[#2563EB] text-white hover:bg-[#2563EB]/90')}
          <Button
            size="sm"
            variant="outline"
            disabled={acting}
            onClick={(e) => {
              e.stopPropagation()
              onReadyToShip?.(order)
            }}
            className={cn(ACTION_BTN_CLS, grow, 'border-[#E8E6E1] text-[#374151] hover:bg-[#F3F4F6] hover:text-[#1F2937]')}
          >
            {acting ? <Loader2 className="animate-spin" /> : <Truck />} {t('orders.actions.readyToShip')}
          </Button>
        </>
      )
    }
    return printAwbButton('bg-[#2563EB] text-white hover:bg-[#2563EB]/90')
  }

  // Reprint, as on Shopee — confirmed live for shipped/delivered packages.
  if (tab === 'shipped') {
    return printAwbButton('bg-gray-200 text-[#1F2937] hover:bg-gray-300')
  }

  if (tab === 'new' && order.statusKey === STATUS.TO_PACK) {
    return (
      <Button
        size="sm"
        disabled={acting}
        onClick={(e) => {
          e.stopPropagation()
          onPack?.(order)
        }}
        className={cn(ACTION_BTN_CLS, grow, 'bg-[#2563EB] text-white hover:bg-[#2563EB]/90')}
      >
        {acting ? <Loader2 className="animate-spin" /> : <Package />} {t('orders.actions.pack')}
      </Button>
    )
  }

  return null
}

// TikTok's buttons. Pack = Ship Package (arrange shipment); there is no
// Ready to Ship step on TikTok, and no seller-initiated Cancel. Gated on the
// raw TikTok status each API accepts, like Lazada's.
function renderTikTokActions(t, order, { grow, acting, onPack, onPrintAWB, printing, onBuyerCancel }) {
  const tab = getOrderTab(order)

  // BigSeller-fed store: Pack and buyer-cancel decisions are made in BigSeller.
  // Only Print AWB (served from the label the extension stored) is offered.
  if (order.viaBigSeller && !(tab === 'inprocess' && order.rawStatus === 'AWAITING_COLLECTION')) return null

  // Same neutral, identical Approve/Reject styling as Shopee and Lazada, only
  // while TikTok is waiting on the seller. Reject opens the reason picker
  // (handleBuyerCancel routes it) because TikTok requires a reason.
  if (tab === 'cancelRequests') {
    if (order.cancelState !== 'awaiting_seller') return null
    const decisionButton = (decision, labelText) => (
      <Button
        size="sm"
        variant="outline"
        disabled={acting}
        onClick={(e) => {
          e.stopPropagation()
          onBuyerCancel?.(order, decision)
        }}
        className={cn(ACTION_BTN_CLS, grow, 'border-[#E8E6E1] text-[#374151] hover:bg-[#F3F4F6] hover:text-[#1F2937]')}
      >
        {acting ? <Loader2 className="animate-spin" /> : null} {labelText}
      </Button>
    )
    return (
      <>
        {decisionButton('accept', t('orders.actions.approve'))}
        {decisionButton('reject', t('orders.actions.reject'))}
      </>
    )
  }

  // A TikTok label exists only between Pack and courier pickup — TikTok
  // refuses it once collected — so Print AWB shows for AWAITING_COLLECTION
  // only, and there is no reprint from the Shipped tab (unlike Shopee/Lazada).
  if (tab === 'inprocess' && order.rawStatus === 'AWAITING_COLLECTION') {
    return (
      <Button
        size="sm"
        disabled={printing}
        onClick={(e) => {
          e.stopPropagation()
          onPrintAWB?.(order)
        }}
        className={cn(ACTION_BTN_CLS, grow, 'bg-[#2563EB] text-white hover:bg-[#2563EB]/90')}
      >
        {printing ? <Loader2 className="animate-spin" /> : <Printer />} {t('orders.actions.printAwb')}
      </Button>
    )
  }

  if (tab === 'new' && order.rawStatus === 'AWAITING_SHIPMENT') {
    return (
      <Button
        size="sm"
        disabled={acting}
        onClick={(e) => {
          e.stopPropagation()
          onPack?.(order)
        }}
        className={cn(ACTION_BTN_CLS, grow, 'bg-[#2563EB] text-white hover:bg-[#2563EB]/90')}
      >
        {acting ? <Loader2 className="animate-spin" /> : <Package />} {t('orders.actions.pack')}
      </Button>
    )
  }

  return null
}

function renderActions(t, order, { fullWidth = false, onPrintAWB, printingId, onPack, onCancel, onBuyerCancel, onReadyToShip, actingId } = {}) {
  if (order.platform === 'Lazada') {
    return renderLazadaActions(t, order, {
      grow: fullWidth ? 'flex-1' : '',
      acting: actingId === order.id,
      onPack,
      onPrintAWB,
      printing: printingId === order.id,
      onReadyToShip,
      onBuyerCancel,
    })
  }

  if (order.platform === 'TikTok') {
    return renderTikTokActions(t, order, {
      grow: fullWidth ? 'flex-1' : '',
      acting: actingId === order.id,
      onPack,
      onPrintAWB,
      printing: printingId === order.id,
      onBuyerCancel,
    })
  }

  // Website orders have no actions, and it is not a missing integration: catsplaytoy.com parcels are packed and labelled by
  // hand on purpose. There is no AWB to print (website is not in
  // PRINTABLE_PLATFORMS in src/lib/awb.js) and nothing to ship_order against, so the
  // card deliberately shows no buttons rather than buttons that would fail.
  // Status changes arrive from the site's own webhook instead.
  //
  // order.platform is the display label set in mapSupabaseOrder
  // (PLATFORM_LABELS), so this compares against 'Website', not the raw
  // 'website' platform column value.
  if (order.platform === 'Website') {
    return null
  }

  const tab = getOrderTab(order)
  const grow = fullWidth ? 'flex-1' : ''
  const printing = printingId === order.id
  const acting = actingId === order.id

  const printAwbButton = (className) => (
    <Button
      size="sm"
      disabled={printing}
      onClick={(e) => {
        e.stopPropagation()
        onPrintAWB?.(order)
      }}
      className={cn(ACTION_BTN_CLS, grow, className)}
    >
      {printing ? <Loader2 className="animate-spin" /> : <Printer />} {t('orders.actions.printAwb')}
    </Button>
  )

  const cancelButton = (
    <Button
      size="sm"
      variant="ghost"
      disabled={acting}
      onClick={(e) => {
        e.stopPropagation()
        onCancel?.(order)
      }}
      className={cn(ACTION_BTN_CLS, grow, 'text-red-600 hover:bg-red-500/10 hover:text-red-600')}
    >
      {acting ? <Loader2 className="animate-spin" /> : null} {t('orders.actions.cancel')}
    </Button>
  )

  // Approve / Reject a buyer's cancellation request. Deliberately styled
  // IDENTICALLY — same neutral outline, same weight, no primary/coloured
  // "recommended" affordance on either — so neither reads as the safe default.
  // The seller must read the buyer's reason and choose each time.
  if (tab === 'cancelRequests') {
    const buyerCancelButton = (decision, labelText) => (
      <Button
        size="sm"
        variant="outline"
        disabled={acting}
        onClick={(e) => {
          e.stopPropagation()
          onBuyerCancel?.(order, decision)
        }}
        className={cn(ACTION_BTN_CLS, grow, 'border-[#E8E6E1] text-[#374151] hover:bg-[#F3F4F6] hover:text-[#1F2937]')}
      >
        {acting ? <Loader2 className="animate-spin" /> : null} {labelText}
      </Button>
    )
    return (
      <>
        {buyerCancelButton('accept', t('orders.actions.approve'))}
        {buyerCancelButton('reject', t('orders.actions.reject'))}
      </>
    )
  }

  if (tab === 'unpaid') {
    return <>{cancelButton}</>
  }

  if (tab === 'new') {
    return (
      <>
        {/* Pack calls ship_order, which Shopee only accepts for READY_TO_SHIP
            ("To Pack"). Every order in this tab should already be that status,
            but this guard keeps the button honest if that ever changes. */}
        {order.statusKey === STATUS.TO_PACK && (
          <Button
            size="sm"
            disabled={acting}
            onClick={(e) => {
              e.stopPropagation()
              onPack?.(order)
            }}
            className={cn(ACTION_BTN_CLS, grow, 'bg-[#2563EB] text-white hover:bg-[#2563EB]/90')}
          >
            {acting ? <Loader2 className="animate-spin" /> : <Package />} {t('orders.actions.pack')}
          </Button>
        )}
        {cancelButton}
      </>
    )
  }

  if (tab === 'inprocess') {
    return (
      <>
        {printAwbButton('bg-[#2563EB] text-white hover:bg-[#2563EB]/90')}
        {cancelButton}
      </>
    )
  }

  if (tab === 'shipped') {
    return (
      <>
        {printAwbButton('bg-gray-200 text-[#1F2937] hover:bg-gray-300')}
        <Button size="sm" variant="ghost" className={cn(ACTION_BTN_CLS, grow, 'text-[#374151]')}>
          {t('orders.actions.track')}
        </Button>
      </>
    )
  }

  return null
}

// How far along the Ordered -> Packed -> Shipped rail each status sits.
// Keyed by status key, so the rail can't silently collapse to stage 0 for
// every order the moment a status label is reworded.
const TIMELINE_STAGE = {
  [STATUS.UNPAID]: 0,
  [STATUS.INVOICE_PENDING]: 0,
  [STATUS.TO_PACK]: 1,
  [STATUS.PACKED]: 1,
  [STATUS.RETRY_SHIPMENT]: 1,
  [STATUS.SHIPPED]: 2,
  [STATUS.TO_CONFIRM_RECEIPT]: 2,
  [STATUS.COMPLETED]: 2,
  [STATUS.RETURN_REQUESTED]: 2,
}

// Stable stage keys — also used as the React key below, so a translated label
// can never change list identity.
const TIMELINE_STAGES = ['ordered', 'packed', 'shipped']

function OrderTimeline({ statusKey, statusLabel }) {
  const { t } = useTranslation()

  if (statusKey === STATUS.CANCELLED) {
    return (
      <div className="flex items-center">
        <div className="flex flex-col items-center gap-1">
          <span className="h-3 w-3 rounded-full bg-[#2563EB]" />
          <span className="text-xs text-[#1F2937]">{t('orders.timeline.ordered')}</span>
        </div>
        <span className="mx-1 h-0.5 flex-1 bg-red-500/50" />
        <div className="flex flex-col items-center gap-1">
          <span className="h-3 w-3 rounded-full bg-red-500" />
          <span className="text-xs text-red-600">{statusLabel}</span>
        </div>
      </div>
    )
  }

  const stageIndex = (statusKey ? TIMELINE_STAGE[statusKey] : undefined) ?? 0

  return (
    <div className="flex items-center">
      {TIMELINE_STAGES.map((stage, i) => (
        <Fragment key={stage}>
          <div className="flex flex-col items-center gap-1">
            <span
              className={cn(
                'h-3 w-3 rounded-full',
                i <= stageIndex ? 'bg-[#2563EB]' : 'bg-gray-300'
              )}
            />
            <span className={cn('text-xs', i <= stageIndex ? 'text-[#1F2937]' : 'text-gray-400')}>
              {t(`orders.timeline.${stage}`)}
            </span>
          </div>
          {i < TIMELINE_STAGES.length - 1 && (
            <span
              className={cn('mx-1 h-0.5 flex-1', i < stageIndex ? 'bg-[#2563EB]' : 'bg-gray-300')}
            />
          )}
        </Fragment>
      ))}
    </div>
  )
}

function CopyButton({ text, size = 'h-3.5 w-3.5' }) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation()
        navigator.clipboard?.writeText(text)
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      }}
      aria-label={t('orders.copyTracking')}
      className="text-gray-400 hover:text-gray-600"
    >
      {copied ? <Check className={cn(size, 'text-green-600')} /> : <Copy className={size} />}
    </button>
  )
}

// Item and variant names are Shopee DATA and are rendered verbatim; only the
// placeholder for a nameless item comes from the dictionary. Same text as the
// old joined string ("Name (Variant) x2, …") — inline spans only, so the line
// still truncates exactly as before; the variant is emphasised and a 2+
// quantity gets the pink badge.
function itemsSummary(t, items, store) {
  return items.map((item, i) => (
    <Fragment key={i}>
      {i > 0 && ', '}
      {item.name ?? t('orders.unnamedItem')}
      {item.variant && (
        <>
          {' ('}
          <span className={cn('text-[13px] leading-none', VARIANT_CLS)}>{item.variant}</span>
          {')'}
        </>
      )}{' '}
      <QtyMark qty={item.qty} variant={item.variant} store={store} />
    </Fragment>
  ))
}

function OrderCard({
  order,
  onClick,
  selectionMode,
  selected,
  onPrintAWB,
  printingId,
  onPack,
  onCancel,
  onBuyerCancel,
  onReadyToShip,
  actingId,
}) {
  const { t } = useTranslation()
  const { formatDateTime, formatRelativeToNow } = useDateTime()
  const qtyLabels = useQtyLabels()
  const meta = PLATFORM_META[order.platform]
  const actions = !selectionMode
    ? renderActions(t, order, { fullWidth: true, onPrintAWB, printingId, onPack, onCancel, onBuyerCancel, onReadyToShip, actingId })
    : null

  const flagBadges = [
    order.isInstant && (
      <span key="instant" className={cn(BADGE_CLS, 'bg-violet-500/15 text-violet-700')}>
        ⚡ {t('orders.flags.instant')}
      </span>
    ),
    order.buyerMessage && (
      <span key="buyer-message" className={cn(BADGE_CLS, 'bg-blue-500/15 text-blue-700')}>
        {t('orders.buyerMessage.badge')}
      </span>
    ),
    order.statusKey === STATUS.UNPAID && (
      <span key="unpaid" className={cn(BADGE_CLS, 'bg-gray-200 text-gray-600')}>
        {t('orders.flags.waitingForPayment')}
      </span>
    ),
    // Lazada auto-cancels an unanswered request at cancel_trigger_time, and
    // TikTok decides after its seller deadline — the seller needs to see that
    // deadline next to Approve/Reject.
    order.cancelState === 'awaiting_seller' && order.cancelDeadline && (
      <span key="cancel-deadline" className={cn(BADGE_CLS, 'bg-red-500/15 text-red-700')}>
        {t('orders.flags.autoCancelsAt', { date: formatDateTime(order.cancelDeadline) })}
      </span>
    ),
    order.cancelState === 'accepted_pending' && (
      <span key="cancel-accepted" className={cn(BADGE_CLS, 'bg-gray-200 text-gray-600')}>
        {t('orders.flags.cancelAcceptedPending', { platform: order.platform })}
      </span>
    ),
    order.awbPrinted && (
      <span
        key="printed"
        title={
          order.awbPrintedAt
            ? t('orders.flags.printedAt', { date: formatDateTime(order.awbPrintedAt) })
            : undefined
        }
        className={cn(BADGE_CLS, 'bg-green-500/15 text-green-700')}
      >
        🖨️ {t('orders.flags.printed')}
      </span>
    ),
    // auto_pack_status never retries once set (see api/_lib/autoPack.js) — a
    // 'failed' order just sits at READY_TO_SHIP forever unless someone
    // notices and packs it manually, so this has to be loud.
    order.autoPackStatus === 'failed' && (
      <span
        key="autopack-failed"
        // autoPackError is the server's own reason — shown verbatim when set.
        title={order.autoPackError || t('orders.flags.autoPackFailedHint')}
        className={cn(BADGE_CLS, 'bg-red-500/15 text-red-700')}
      >
        ⚠️ {t('orders.flags.autoPackFailed')}
      </span>
    ),
    order.packedBy === 'auto' && (
      <span key="auto-packed" className={cn(BADGE_CLS, 'bg-blue-500/15 text-blue-700')}>
        ⚡ {t('orders.flags.autoPacked')}
      </span>
    ),
  ].filter(Boolean)

  return (
    <div
      onClick={() => onClick(order)}
      className="flex cursor-pointer gap-3 rounded-2xl border border-[#E8E6E1] bg-white p-4 shadow-card transition-transform active:scale-[0.98]"
    >
      {selectionMode && order.statusKey !== STATUS.UNPAID && (
        <input
          type="checkbox"
          checked={selected}
          onChange={() => onClick(order)}
          onClick={(e) => e.stopPropagation()}
          className="mt-1 h-4 w-4 shrink-0 rounded border-gray-300 bg-white accent-[#2563EB]"
        />
      )}

      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-xs text-[#6B7280]">
          <span className={cn('rounded-full px-2 py-0.5 font-medium', meta.badge)}>
            {platformDisplayName(t, order.platform)}
          </span>
          {order.storeName && <span className="truncate">{order.storeName}</span>}
          {order.viaBigSeller && (
            <span className="shrink-0 rounded-full bg-sky-100 px-2 py-0.5 text-[11px] font-medium text-sky-800">
              {t('orders.viaBigSeller')}
            </span>
          )}
          <span className="ml-auto shrink-0 font-mono tabular-nums text-gray-500">{order.id}</span>
          <span className="shrink-0 tabular-nums text-gray-400">
            {formatRelativeToNow(order.orderedAt)}
          </span>
        </div>

        <div className="mt-2.5">
          {/* Buyer name/phone/region are Shopee DATA — untouched. */}
          <p className="text-base leading-tight font-semibold text-[#1F2937]">
            {buyerHeadline(t, order)}
          </p>
          {order.buyerHidden ? (
            <p className="mt-0.5 text-xs text-[#6B7280]">
              {t('orders.buyerHidden', { platform: platformDisplayName(t, order.platform) })}
            </p>
          ) : (
            <>
              <p className="mt-0.5 text-xs text-[#6B7280]">{order.phone}</p>
              <p className="text-xs text-[#9CA3AF]">{order.region}</p>
            </>
          )}
        </div>

        {flagBadges.length > 0 && (
          <div className="mt-2.5 flex flex-wrap gap-1.5">{flagBadges}</div>
        )}

        {order.statusKey === STATUS.CANCEL_REQUESTED && (
          <div className="mt-2.5 rounded-lg bg-amber-500/10 px-2.5 py-2 text-[11px] leading-snug text-amber-800">
            <p className="font-semibold">{t('orders.cancelRequest.title')}</p>
            <p className="mt-0.5">
              {t('orders.cancelRequest.reason')}:{' '}
              {order.buyerCancelReason || order.cancelReason || t('orders.cancelRequest.notProvided')}
            </p>
            <p className="mt-0.5 text-amber-700">{t('orders.cancelRequest.deadlineShort')}</p>
          </div>
        )}

        {order.buyerMessage && (
          <div className="mt-2.5 rounded-lg bg-blue-500/10 px-2.5 py-2 text-[11px] leading-snug text-blue-800">
            <p className="font-semibold">{t('orders.buyerMessage.title')}</p>
            <p className="mt-0.5 whitespace-pre-wrap">{order.buyerMessage}</p>
          </div>
        )}

        <div className="mt-3 flex items-center gap-2.5 overflow-x-auto pb-0.5">
          {order.items.map((item, i) =>
            isMultiQty(item.qty, item.variant, order.storeName) ? (
              // `flex` so the wrapper hugs the 40px photo exactly (no inline
              // line-box gap under the <img>); the badge is an overlay only.
              <div key={i} className="relative flex shrink-0">
                <ItemThumb
                  image={item.image}
                  alt={item.name ?? t('orders.unnamedItem')}
                  tint={meta.tint}
                  className="h-10 w-10"
                />
                <span className={MULTI_QTY_THUMB_BADGE_CLS} aria-hidden="true">
                  {qtyLabels(item.qty, item.variant, 'x', order.storeName).thumb}
                </span>
              </div>
            ) : (
              <ItemThumb
                key={i}
                image={item.image}
                alt={item.name ?? t('orders.unnamedItem')}
                tint={meta.tint}
                className="h-10 w-10"
              />
            )
          )}
        </div>
        <p className="mt-1.5 truncate text-xs leading-snug text-[#6B7280]">{itemsSummary(t, order.items, order.storeName)}</p>

        {order.courier && (
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <span className="rounded-md bg-[#F3F4F6] px-2 py-1 text-[11px] text-[#6B7280]">
              {platformDisplayName(t, order.platform)}-MY-{order.courier}
            </span>
            {order.shippingMethod && (
              <span className="rounded-md bg-[#F3F4F6] px-2 py-1 text-[11px] text-[#6B7280]">
                {t('orders.arrangedVia')}: {shippingMethodLabel(t, order.shippingMethod)}
              </span>
            )}
            {order.trackingNumber && (
              <span className="flex items-center gap-1 font-mono text-[11px] tabular-nums text-[#6B7280]">
                {order.trackingNumber}
                <CopyButton text={order.trackingNumber} />
              </span>
            )}
          </div>
        )}

        {(order.paidAt || order.packedAt || order.awbPrintedAt) && (
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] tabular-nums text-gray-500">
            {order.paidAt && <span>{t('orders.paidAt', { date: formatDateTime(order.paidAt) })}</span>}
            {order.packedAt && (
              <span>{t('orders.packedAt', { date: formatDateTime(order.packedAt) })}</span>
            )}
            {order.awbPrintedAt && (
              <span>
                {t('orders.fields.printed')}: {formatDateTime(order.awbPrintedAt)}
              </span>
            )}
          </div>
        )}

        <div className="mt-3.5 border-t border-[#F1F0EC] pt-3">
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 text-base font-semibold tabular-nums text-[#1F2937]">
              RM {order.total.toFixed(2)}
            </span>
            <span className="truncate rounded-full bg-[#F3F4F6] px-2.5 py-1 text-[11px] font-medium text-[#374151]">
              {order.payment}
            </span>
          </div>
          {actions && (
            <div className="mt-2.5 flex gap-2" onClick={(e) => e.stopPropagation()}>
              {actions}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

const ORDERS_QUERY_KEY = ['orders', 'list']

// The query function React Query calls to (re)populate ORDERS_QUERY_KEY.
// Module-level: it returns everything the component needs (including
// hasShopeeStore). Its one side effect is showing the recent half early on a
// first load, through setQueryData on this same key.
async function fetchOrdersQuery() {
  // Stores first: hidden stores (stores.orders_hidden) are excluded IN the
  // orders query, so every tab, tab count, search result and bulk selection
  // below is built from visible orders only — and a hidden store's backlog
  // can't eat into ORDERS_CEILING. See src/lib/storeVisibility.js.
  const [storesRes, sessionRes] = await Promise.all([
    supabase
      .from('stores')
      .select('id, shop_id, shop_name, platform, orders_hidden, ingest_source'),
    supabase.auth.getSession(),
  ])
  const hiddenIds = hiddenStoreIds(storesRes.data)
  const userId = sessionRes?.data?.session?.user?.id ?? null

  const base = (columns, options) =>
    excludeHiddenStores(supabase.from('orders').select(columns, options), hiddenIds)
  // Older-than-cutoff orders, plus any with no order date (they used to load
  // with everything else, so they must not drop out of either half).
  const olderThan = (cutoff) => `order_created_at.lt."${cutoff}",order_created_at.is.null`
  // order_created_at alone can tie; id makes the page boundaries stable for
  // the parallel history pages.
  const ordered = (q) =>
    q.order('order_created_at', { ascending: false }).order('id', { ascending: true })

  // Recent orders first, then history in parallel pages, cached between
  // refetches (see src/lib/ordersFetch.js). On a first load with nothing on
  // screen, the recent half is shown as soon as it arrives.
  const ordersRes = await fetchOrderRows({
    userId,
    hiddenIds,
    maxRows: ORDERS_CEILING,
    selectAllPaged,
    recentQuery: (cutoff) => ordered(base(ORDER_COLUMNS).gte('order_created_at', cutoff)),
    historyCountQuery: (cutoff) =>
      base('id', { count: 'exact', head: true }).or(olderThan(cutoff)),
    historyQuery: (cutoff) => ordered(base(ORDER_COLUMNS).or(olderThan(cutoff))),
    onRecent: (rows) => {
      if (appQueryClient.getQueryData(ORDERS_QUERY_KEY)) return
      appQueryClient.setQueryData(
        ORDERS_QUERY_KEY,
        buildOrdersData(storesRes.data, rows, { historyLoading: true })
      )
    },
  })
  if (ordersRes.error) {
    // Throw rather than return a partial list: React Query then keeps the
    // orders already on screen (and retries) instead of replacing them with
    // only the recent ones, which made tab counts drop.
    console.error('[orders] fetch failed', ordersRes.error)
    throw ordersRes.error
  }

  return buildOrdersData(storesRes.data, ordersRes.rows, {
    truncated: ordersRes.truncated === true,
  })
}

// Only the order_items columns mapSupabaseOrder reads; orders stay '*' so a
// column added later can't silently go missing from the list.
const ORDER_COLUMNS = '*, order_items(product_name, variant_name, quantity, price, image_url)'

function buildOrdersData(stores, rows, { truncated = false, historyLoading = false } = {}) {
  const storesData = stores ?? []
  const hasShopeeStore = storesData.some((store) => store.platform === 'shopee')

  const storeNames = {}
  const storeShopIds = {}
  const bigsellerStoreIds = new Set()
  storesData.forEach((store) => {
    storeNames[store.id] = store.shop_name || store.shop_id
    storeShopIds[store.id] = store.shop_id
    // Read-only TikTok store fed by the BigSeller extension (stores.ingest_source).
    if (store.ingest_source === 'bigseller') bigsellerStoreIds.add(store.id)
  })

  const orders = (rows ?? []).map((row) =>
    mapSupabaseOrder(row, storeNames, bigsellerStoreIds, storeShopIds)
  )

  return {
    orders,
    ordersTruncated: truncated,
    // True only on a first load, while older orders are still coming in.
    historyLoading,
    hasShopeeStore,
  }
}

export default function Orders() {
  const { t } = useTranslation()
  const { formatDateTime, formatShortAgo } = useDateTime()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const [activeTab, setActiveTabState] = useState(() => getInitialTab(searchParams))
  const [platformFilter, setPlatformFilter] = useState(ALL_FILTER)
  // ?q= pre-fills the search box — the deep link a new-order push opens.
  const [search, setSearch] = useState(() => searchParams.get('q') ?? '')
  const [selectedOrder, setSelectedOrder] = useState(null)
  const [previewImage, setPreviewImage] = useState(null)
  const [selectionMode, setSelectionMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState(new Set())
  const [syncing, setSyncing] = useState(false)
  const [printingId, setPrintingId] = useState(null)
  const [bulkPrinting, setBulkPrinting] = useState(false)
  const [printConfirm, setPrintConfirm] = useState(null) // { count, run } | null
  const [tiktokRejectOrder, setTiktokRejectOrder] = useState(null) // order | null
  const pendingAwbPrint = usePendingAwbPrint()
  const [printedFilter, setPrintedFilter] = useState(ALL_FILTER)
  const [actingId, setActingId] = useState(null)
  const [bulkActing, setBulkActing] = useState(null)
  const [lastSyncedAt, setLastSyncedAt] = useState(null)
  const [nowTick, setNowTick] = useState(null)
  // True when the last sync ran out of its time budget before finishing the
  // full window (e.g. a store with a large backlog). Persists across renders
  // — unlike a toast, which auto-sync's silent-on-success mode would never
  // show at all — until a subsequent sync (manual or auto) finishes clean.
  const [hasMorePending, setHasMorePending] = useState(false)

  // Auto-sync coordination — refs so the 60s interval (set up once) always
  // sees the latest values without needing to be torn down/recreated on
  // every render.
  const syncInFlightRef = useRef(false)
  const autoSyncErrorShownRef = useRef(false)
  const selectionModeRef = useRef(selectionMode)
  // Whether this account has at least one connected Shopee store. Defaults to
  // true (fail open) so the very first render — before the orders query's
  // stores fetch has resolved — doesn't skip a legitimate sync. performSync
  // reads this via a ref (not state) since it's a useCallback with an empty
  // dep array, same convention as the other auto-sync refs above.
  const hasShopeeStoreRef = useRef(true)

  useEffect(() => {
    selectionModeRef.current = selectionMode
  }, [selectionMode])

  // replace (not the default push) so switching tabs never adds a history
  // entry — otherwise every tab tap would need its own Back press to undo.
  const setActiveTab = useCallback(
    (tab) => {
      setActiveTabState(tab)
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev)
          next.set('tab', tab)
          return next
        },
        { replace: true }
      )
    },
    [setSearchParams]
  )

  // Cache-then-refresh (trial — Orders only, see queryClient.js): isPending
  // is true only when there's genuinely nothing cached yet, so a page
  // revisit (cache already populated from a previous mount) paints instantly
  // with no skeleton while React Query silently revalidates in the
  // background (isFetching, not surfaced as a spinner here).
  //
  // PAGED to completeness inside fetchOrdersQuery rather than one unbounded
  // select, which silently stopped at PostgREST's 1000-row cap and hid 244
  // real orders — invisible to search, tabs and filters alike, because all
  // three run client-side over this array.
  //
  // Paging (not a bigger .limit()) because a bigger number is the same bug
  // with a later fuse. This page genuinely needs every row: the tab counts,
  // the platform counts and "Print All" are all computed across the whole
  // set, so a windowed or server-filtered fetch would silently wrong those
  // counts instead — a worse failure than a slow load.
  //
  // ORDERS_CEILING bounds the worst case. Past it the list IS incomplete, and
  // that is surfaced in the UI (see the banner below) rather than being
  // swallowed the way the 1000-row cap was. If this ever trips in practice,
  // the real fix is server-side filtering with server-computed tab counts —
  // a rewrite of this page's data model, not another number bump.
  const queryClient = useQueryClient()
  const { data: ordersData, isPending: loading } = useQuery({
    queryKey: ORDERS_QUERY_KEY,
    queryFn: fetchOrdersQuery,
  })

  // useMemo (not a bare `?? []`) so the fallback empty array keeps one stable
  // identity across renders while ordersData is still undefined — otherwise
  // a fresh [] every render would make tabCounts/platformCounts below think
  // `orders` changed and recompute on every render for no reason.
  const orders = useMemo(() => ordersData?.orders ?? [], [ordersData])
  // True only when the paged fetch hit ORDERS_CEILING, i.e. the list on screen
  // really is incomplete. Surfaced to the user — never silently swallowed.
  const ordersTruncated = ordersData?.ordersTruncated ?? false
  // First load only: recent orders are on screen, older ones still loading,
  // so the Completed / Cancelled counts are not final yet.
  const historyLoading = ordersData?.historyLoading === true

  // Gates performSync below — see hasShopeeStoreRef. Synced from query data
  // (rather than set inline in the query function) since fetchOrdersQuery is
  // side-effect-free by design — it only returns data, React Query owns when
  // it runs.
  useEffect(() => {
    hasShopeeStoreRef.current = ordersData?.hasShopeeStore ?? true
  }, [ordersData])

  // Stable identity (queryClient never changes) — safe to use inside the
  // empty-dep-array useCallbacks below (performSync/runAutoSync) the same
  // way fetchOrders used to be, and awaiting it resolves once the refetch
  // actually completes, same as the old awaited fetchOrders() calls.
  const refetchOrders = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ORDERS_QUERY_KEY }),
    [queryClient]
  )

  // Foreground refresh (trial — Orders only): re-pulls from Supabase when the
  // app returns after being backgrounded 30s+. This refreshes the CACHE
  // (already-synced rows), not a Shopee sync — the 60s runAutoSync timer
  // below stays the only thing that talks to Shopee.
  useForegroundRefresh(refetchOrders, { minBackgroundMs: 30_000 })

  // Shared sync core for both the manual Sync button and the 60s auto-sync
  // tick. Does the network call only — no toasts, no spinner state — so each
  // caller can decide how loud to be about the result.
  const performSync = useCallback(async () => {
    // Nothing to sync if this account has no connected Shopee store (e.g. a
    // TikTok-only account) — calling the endpoint anyway would just come back
    // "No matching Shopee store found", which would read as a sync failure
    // rather than the no-op it actually is. This is a guard on an ALREADY
    // Shopee-only endpoint, not TikTok sync logic.
    if (!hasShopeeStoreRef.current) {
      return { ok: true, skipped: true }
    }

    const {
      data: { session },
    } = await supabase.auth.getSession()

    if (!session) {
      return { ok: false, message: 'You must be logged in to sync.' }
    }

    let res
    try {
      res = await fetch(apiUrl('/api/shopee/sync?type=orders'), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      })
    } catch (err) {
      console.error('[sync] network error calling /api/shopee/sync?type=orders', err)
      return { ok: false, message: `Sync failed: ${err.message || 'network error'}.` }
    }

    let data
    try {
      data = await res.json()
    } catch (err) {
      console.error('[sync] non-JSON response from /api/shopee/sync?type=orders', res.status, err)
      return { ok: false, message: `Sync failed: unexpected response (HTTP ${res.status}).` }
    }

    if (!res.ok || !data.success) {
      console.error('[sync] sync-orders failed', res.status, data)
      return { ok: false, message: describeSyncError(data) || `Sync failed (HTTP ${res.status}).` }
    }

    if (data.errors?.length) {
      console.error('[sync] partial sync failure', data.errors)
      return { ok: true, partial: true, data, message: describeSyncError(data) }
    }

    return { ok: true, data }
  }, [])

  async function handleSync() {
    setSyncing(true)
    try {
      const result = await performSync()

      if (result.skipped) {
        toast.info(t('orders.sync.noStore'))
        return
      }

      if (!result.ok) {
        toast.error(result.message || t('orders.sync.error'))
        return
      }

      await refetchOrders()
      setLastSyncedAt(Date.now())
      setHasMorePending(Boolean(result.data?.hasMore))
      autoSyncErrorShownRef.current = false

      // No success popup: the "Updated just now" label beside Sync already
      // confirms it. Only a partial failure needs the seller's attention.
      if (result.partial) {
        toast.error(result.message || t('orders.sync.partial'))
      }
    } catch (err) {
      console.error('[sync] unexpected error during manual sync', err)
      toast.error(err.message || t('orders.sync.error'))
    } finally {
      setSyncing(false)
    }
  }

  // Silent counterpart used by the 60s auto-sync tick: no spinner, no success
  // toast, and errors only toast once per consecutive-failure streak so a
  // disconnected store doesn't spam a toast every minute.
  const runAutoSync = useCallback(async () => {
    if (syncInFlightRef.current || selectionModeRef.current) return

    syncInFlightRef.current = true
    try {
      const result = await performSync()

      if (result.skipped) return

      if (!result.ok || result.partial) {
        console.error('[auto-sync] sync problem', result.message)
        if (!autoSyncErrorShownRef.current) {
          toast.error(result.message || t('orders.sync.autoError'))
          autoSyncErrorShownRef.current = true
        }
        if (result.ok) {
          await refetchOrders()
          setLastSyncedAt(Date.now())
          setHasMorePending(Boolean(result.data?.hasMore))
        }
        return
      }

      await refetchOrders()
      setLastSyncedAt(Date.now())
      setHasMorePending(Boolean(result.data?.hasMore))
      autoSyncErrorShownRef.current = false
    } finally {
      syncInFlightRef.current = false
    }
    // `t` is a dependency because the auto-sync failure toast reads it; its
    // identity only changes on a locale switch.
  }, [performSync, refetchOrders, t])

  // 60s auto-sync: only while this page is mounted, the tab is visible, and
  // the user has the preference on. Reads the localStorage toggle once at
  // mount time — the page fully remounts on route change (React Router), so
  // navigating back from Settings after flipping it picks up the new value.
  useEffect(() => {
    if (!getAutoSyncOrdersEnabled()) return undefined

    let intervalId = null

    const start = () => {
      if (intervalId) return
      intervalId = setInterval(runAutoSync, AUTO_SYNC_INTERVAL_MS)
    }

    const stop = () => {
      if (!intervalId) return
      clearInterval(intervalId)
      intervalId = null
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        start()
      } else {
        stop()
      }
    }

    if (document.visibilityState === 'visible') start()
    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      stop()
    }
  }, [runAutoSync])

  // Ticks the "Updated Xs ago" label once a sync has happened this session.
  useEffect(() => {
    if (lastSyncedAt === null) return undefined
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setNowTick(Date.now())
    const id = setInterval(() => setNowTick(Date.now()), 1000)
    return () => clearInterval(id)
  }, [lastSyncedAt])

  function requestPrintAWB(order) {
    if (!order.platform_order_id || !order.store_id) {
      toast.error(t('orders.printAwb.realOrdersOnly'))
      return
    }
    // eslint-disable-next-line react-hooks/purity -- perf instrumentation, event-handler only
    const tapAt = Date.now()
    setPrintConfirm({ count: 1, run: () => handlePrintAWB(order, tapAt) })
  }

  // tapAt: Date.now() at the button tap, from requestPrintAWB above — the only caller.
  async function handlePrintAWB(order, tapAt) {
    setPrintingId(order.id)
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession()

      if (!session) {
        toast.error(t('orders.printAwb.loginRequired'))
        return
      }

      const res = await fetch(apiUrl(printAwbPath(order.platform)), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          store_id: order.store_id,
          order_sn_list: [order.platform_order_id],
        }),
      })

      const contentType = res.headers.get('content-type') || ''

      if (!res.ok || contentType.includes('application/json')) {
        const data = await res.json().catch(() => ({}))
        logPrintAwbFailure(`print AWB for ${order.platform_order_id}`, data)
        toast.error(printAwbErrorMessage(data))
        return
      }

      // eslint-disable-next-line react-hooks/purity -- perf instrumentation, event-handler only
      const blobStart = Date.now()
      const blob = await res.blob()
      // eslint-disable-next-line react-hooks/purity -- perf instrumentation, event-handler only
      console.log(`[awb][perf] res.blob(): ${Date.now() - blobStart}ms`)
      try {
        await deliverPdf(blob, `AWB-${order.platform_order_id}.pdf`)
      } catch (err) {
        console.error('[print-awb] PDF did not reach the device', err)
        toast.error(t('orders.printAwb.deliveryErrorSingle'))
        return
      }
      // Includes time spent on the confirm dialog, not just system latency —
      // see requestPrintAWB, where tapAt is captured at the button tap.
      // eslint-disable-next-line react-hooks/purity -- perf instrumentation, event-handler only
      console.log(`[awb][perf] tap-to-FileOpener total: ${Date.now() - tapAt}ms`)

      await finalizeAwbDelivery({
        storeId: order.store_id,
        accessToken: session.access_token,
        orderSnList: [order.platform_order_id],
      })
      await refetchOrders()
    } catch (err) {
      console.error('[print-awb] request failed', err)
      toast.error(describeRequestError(t, err, t('orders.printAwb.error')))
    } finally {
      setPrintingId(null)
    }
  }

  function getBulkPrintSelection() {
    const selected = orders.filter((order) => selectedIds.has(order.id))
    const realOrders = selected.filter(
      (order) => order.platform_order_id && order.store_id && order.statusKey !== STATUS.UNPAID
    )

    if (realOrders.length === 0) return null

    // The endpoint prints for a single store; scope to the first selected store.
    const storeId = realOrders[0].store_id
    const sameStoreOrders = realOrders.filter((order) => order.store_id === storeId)
    return { storeId, sameStoreOrders, realOrders }
  }

  function requestBulkPrintAWB() {
    const selection = getBulkPrintSelection()
    if (!selection) {
      toast.error(t('orders.printAwb.realOrdersOnly'))
      return
    }
    // eslint-disable-next-line react-hooks/purity -- perf instrumentation, event-handler only
    const tapAt = Date.now()
    setPrintConfirm({ count: selection.sameStoreOrders.length, run: () => handleBulkPrintAWB(tapAt) })
  }

  function confirmPendingPrint() {
    const pending = printConfirm
    setPrintConfirm(null)
    pending?.run()
  }

  async function handleConfirmPendingAwbPrint() {
    await confirmPendingAwbPrint()
    await refetchOrders()
  }

  // tapAt: Date.now() at the button tap, from requestBulkPrintAWB above — the only caller.
  async function handleBulkPrintAWB(tapAt) {
    const selection = getBulkPrintSelection()
    if (!selection) {
      toast.error(t('orders.printAwb.realOrdersOnly'))
      return
    }
    const { storeId, sameStoreOrders, realOrders } = selection
    const orderSnList = sameStoreOrders.map((order) => order.platform_order_id)
    // One store per request, so one platform: the first selected order's.
    const endpoint = printAwbPath(sameStoreOrders[0].platform)

    setBulkPrinting(true)
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession()

      if (!session) {
        toast.error(t('orders.printAwb.loginRequired'))
        return
      }

      const res = await fetch(apiUrl(endpoint), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ store_id: storeId, order_sn_list: orderSnList }),
      })

      const contentType = res.headers.get('content-type') || ''

      // A single clean order comes back as an inline PDF; anything else returns
      // one document per logistics channel as base64 JSON.
      if (res.ok && contentType.includes('application/pdf')) {
        const blobStart = Date.now()
        const blob = await res.blob()
        console.log(`[awb][perf] res.blob(): ${Date.now() - blobStart}ms`)
        try {
          await deliverPdf(blob, awbFilename(orderSnList))
        } catch (err) {
          console.error('[bulk-print] PDF did not reach the device', err)
          toast.error(t('orders.printAwb.deliveryError'))
          return
        }
        // Includes time spent on the confirm dialog, not just system latency —
        // see requestBulkPrintAWB, where tapAt is captured at the button tap.
        console.log(`[awb][perf] tap-to-FileOpener total: ${Date.now() - tapAt}ms`)
        await finalizeAwbDelivery({ storeId, accessToken: session.access_token, orderSnList })
      } else {
        const data = await res.json().catch(() => ({}))
        if (!res.ok || !data.success) {
          logPrintAwbFailure('bulk print', data)
          toast.error(printAwbErrorMessage(data, t('orders.printAwb.bulkError')))
          return
        }

        const { fileCount, deliveredOrderSns } = await downloadAwbResponse(
          data,
          awbFilename(data.printed_order_sn_list ?? orderSnList)
        )
        if (fileCount === 0) {
          logPrintAwbFailure('bulk print (no pdf)', data)
          toast.error(t('orders.printAwb.deliveryError'))
          return
        }
        // documents.length PDFs deliver sequentially inside downloadAwbResponse
        // (DOWNLOAD_STAGGER_MS apart), so this total covers all of them, not
        // just the last one.
        console.log(`[awb][perf] tap-to-FileOpener total (${fileCount} file(s)): ${Date.now() - tapAt}ms`)

        await finalizeAwbDelivery({ storeId, accessToken: session.access_token, orderSnList: deliveredOrderSns })


        if (data.skipped_orders?.length) {
          toast.info(t('orders.printAwb.notReady', { count: data.skipped_orders.length }))
        }

        if (data.failed?.length) {
          // reason is Shopee's own per-order text — passed through untranslated.
          toast.error(
            t('orders.printAwb.failed', {
              count: data.failed.length,
              reason: describeFailedOrders(data.failed),
            })
          )
        }
      }

      if (sameStoreOrders.length < realOrders.length) {
        toast.info(
          t('orders.printAwb.sameStoreOnly', {
            printed: sameStoreOrders.length,
            selected: realOrders.length,
          })
        )
      }

      await refetchOrders()
    } catch (err) {
      console.error('[bulk-print] request failed', err)
      toast.error(describeRequestError(t, err, t('orders.printAwb.bulkError')))
    } finally {
      setBulkPrinting(false)
    }
  }

  // Shopee has no separate "pack" API: arranging shipment via ship_order is
  // what moves READY_TO_SHIP -> PROCESSED and makes Shopee show "seller is
  // preparing the parcel". So packing is a real API call, not a local nudge.
  async function handlePackOrder(order) {
    if (!order.platform_order_id || !order.store_id) {
      toast.error(t('orders.pack.realOrdersOnly'))
      return
    }

    setActingId(order.id)
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession()

      if (!session) {
        toast.error(t('orders.loginRequired'))
        return
      }

      const { ok, error } = await postOrderAction(session, order, 'ship')
      if (!ok) {
        toast.error(error || t('orders.pack.error'))
        return
      }

      // No success popup: the refetch moves the order to its new status and
      // shows the tracking number on the card. Only failures toast.
      await refetchOrders()
    } catch (err) {
      console.error('[pack-order] request failed', err)
      toast.error(describeRequestError(t, err, t('orders.pack.error')))
    } finally {
      setActingId(null)
    }
  }

  // Lazada only: hands the packed parcel over (packed -> ready_to_ship). The
  // server reads the order back before reporting success.
  async function handleReadyToShip(order) {
    setActingId(order.id)
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession()

      if (!session) {
        toast.error(t('orders.loginRequired'))
        return
      }

      const { ok, error } = await postOrderAction(session, order, 'rts')
      if (!ok) {
        toast.error(error || t('orders.rts.error'))
        return
      }

      await refetchOrders()
    } catch (err) {
      console.error('[ready-to-ship] request failed', err)
      toast.error(describeRequestError(t, err, t('orders.rts.error')))
    } finally {
      setActingId(null)
    }
  }

  async function handleShipOrder(order, { silent = false, skipRefetch = false } = {}) {
    if (!order.platform_order_id || !order.store_id) {
      if (!silent) toast.error(t('orders.ship.realOrdersOnly'))
      return false
    }

    setActingId(order.id)
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession()

      if (!session) {
        if (!silent) toast.error(t('orders.loginRequired'))
        return false
      }

      const { ok, error } = await postOrderAction(session, order, 'ship')
      if (!ok) {
        if (!silent) toast.error(error || t('orders.ship.error'))
        return false
      }

      if (!skipRefetch) await refetchOrders()
      return true
    } catch (err) {
      console.error('[ship-order] request failed', err)
      if (!silent) toast.error(describeRequestError(t, err, t('orders.ship.error')))
      return false
    } finally {
      setActingId(null)
    }
  }

  async function handleCancelOrder(order, { silent = false, skipRefetch = false, skipConfirm = false } = {}) {
    if (!order.platform_order_id || !order.store_id) {
      if (!silent) toast.error(t('orders.cancel.realOrdersOnly'))
      return false
    }

    if (!skipConfirm && !window.confirm(`Cancel order ${order.id}? This cannot be undone.`)) {
      return false
    }

    setActingId(order.id)
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession()

      if (!session) {
        if (!silent) toast.error(t('orders.loginRequired'))
        return false
      }

      const { ok, error } = await postOrderAction(session, order, 'cancel')
      if (!ok) {
        if (!silent) toast.error(error || t('orders.cancel.error'))
        return false
      }

      if (!skipRefetch) await refetchOrders()
      return true
    } catch (err) {
      console.error('[cancel-order] request failed', err)
      if (!silent) toast.error(describeRequestError(t, err, t('orders.cancel.error')))
      return false
    } finally {
      setActingId(null)
    }
  }

  // Approve/reject a buyer's cancellation request. Both are irreversible from
  // the seller's side, so both confirm first (echoing the buyer's reason so
  // the decision is made against it). The backend NEVER trusts Shopee's
  // response — it re-syncs the order and returns the real status — so on any
  // outcome (approved / rejected / already-resolved) we refetch, which
  // replaces this row with its true status and retires the buttons rather than
  // leaving a stale row the seller could click again.
  // extra.rejectReason set = coming back from TikTokRejectCancelDialog, which
  // was itself the confirmation step.
  async function handleBuyerCancel(order, decision, extra = {}) {
    if (!order.platform_order_id || !order.store_id) {
      toast.error(t('orders.buyerCancel.realOrdersOnly'))
      return
    }

    // TikTok's reject needs a reason chosen from TikTok's live list: open the
    // picker first; it calls back here with extra.rejectReason.
    if (order.platform === 'TikTok' && decision === 'reject' && !extra.rejectReason) {
      setTiktokRejectOrder(order)
      return
    }

    // Keyed on the DECISION, not on an English verb. This used to build its
    // failure message as `Failed to ${verb.toLowerCase()} cancellation.` —
    // English morphology assembled at runtime, which no dictionary can reach.
    const decisionKey = decision === 'accept' ? 'approve' : 'reject'
    const reason =
      order.buyerCancelReason || order.cancelReason || t('orders.buyerCancel.noReason')
    const confirmMsg = t(`orders.buyerCancel.confirm.${decisionKey}`, {
      id: order.id,
      reason,
    })

    if (!extra.rejectReason && !window.confirm(confirmMsg)) return

    setActingId(order.id)
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession()

      if (!session) {
        toast.error(t('orders.loginRequired'))
        return
      }

      const { ok, error, data } = await postOrderAction(
        session,
        order,
        decision === 'accept' ? 'accept_buyer_cancel' : 'reject_buyer_cancel',
        extra
      )

      // Always refetch: whether it succeeded, was already resolved, or failed,
      // the order's real status may have moved — pulling it fresh clears any
      // stale row + dead buttons.
      await refetchOrders()

      if (!ok) {
        toast.error(error || t(`orders.buyerCancel.error.${decisionKey}`))
        return
      }

      // already_resolved is the common first case (these were buried in the
      // Cancelled tab and may have auto-accepted). Show it as info, not a
      // celebratory success, so it reads as "nothing for you to do here".
      if (data?.already_resolved) {
        toast.info(data.message || t('orders.buyerCancel.alreadyResolved'))
      }
    } catch (err) {
      console.error('[buyer-cancel] request failed', err)
      toast.error(describeRequestError(t, err, t(`orders.buyerCancel.error.${decisionKey}`)))
    } finally {
      setActingId(null)
    }
  }

  async function handleBulkShip() {
    const selected = orders.filter((o) => selectedIds.has(o.id))
    const realOrders = selected.filter(
      (o) => o.platform_order_id && o.store_id && o.statusKey !== STATUS.UNPAID
    )

    if (realOrders.length === 0) {
      toast.error(t('orders.ship.realOrdersOnly'))
      return
    }

    setBulkActing('ship')
    try {
      let succeeded = 0
      for (const order of realOrders) {
        const ok = await handleShipOrder(order, { silent: true, skipRefetch: true })
        if (ok) succeeded += 1
      }

      // Silent when every order went through; only a partial or full
      // failure needs the seller's attention.
      if (succeeded === 0) {
        toast.error(t('orders.bulk.shipError'))
      } else if (succeeded < realOrders.length) {
        toast.warning(t('orders.bulk.shipped', { succeeded, total: realOrders.length }))
      }

      await refetchOrders()
      setSelectionMode(false)
      setSelectedIds(new Set())
    } finally {
      setBulkActing(null)
    }
  }

  async function handleBulkCancel() {
    const selected = orders.filter((o) => selectedIds.has(o.id))
    const realOrders = selected.filter(
      (o) => o.platform_order_id && o.store_id && o.statusKey !== STATUS.UNPAID
    )

    if (realOrders.length === 0) {
      toast.error(t('orders.cancel.realOrdersOnly'))
      return
    }

    if (!window.confirm(`Cancel ${realOrders.length} order(s)? This cannot be undone.`)) {
      return
    }

    setBulkActing('cancel')
    try {
      let succeeded = 0
      for (const order of realOrders) {
        const ok = await handleCancelOrder(order, {
          silent: true,
          skipRefetch: true,
          skipConfirm: true,
        })
        if (ok) succeeded += 1
      }

      if (succeeded === 0) {
        toast.error(t('orders.bulk.cancelError'))
      } else if (succeeded < realOrders.length) {
        toast.warning(t('orders.bulk.cancelled', { succeeded, total: realOrders.length }))
      }

      await refetchOrders()
      setSelectionMode(false)
      setSelectedIds(new Set())
    } finally {
      setBulkActing(null)
    }
  }

  const tabCounts = useMemo(() => {
    const counts = {}
    orders.forEach((order) => {
      if (platformFilter !== ALL_FILTER && order.platform !== platformFilter) return
      const tab = getOrderTab(order)
      counts[tab] = (counts[tab] ?? 0) + 1
    })
    return counts
  }, [orders, platformFilter])

  const platformCounts = useMemo(() => {
    const counts = { [ALL_FILTER]: 0, Shopee: 0, Lazada: 0, TikTok: 0, Shopify: 0 }
    orders.forEach((order) => {
      if (getOrderTab(order) !== activeTab) return
      counts[ALL_FILTER] += 1
      counts[order.platform] = (counts[order.platform] ?? 0) + 1
    })
    return counts
  }, [orders, activeTab])

  // Everything sitting in the To Pack tab for the current platform filter.
  // Deliberately ignores the search box and the printed chip: "Print All"
  // should cover the whole tab, not just what happens to be on screen.
  const toPackOrders = orders.filter(
    (order) =>
      getOrderTab(order) === TO_PACK_TAB &&
      (platformFilter === ALL_FILTER || order.platform === platformFilter)
  )

  // order.platform here is the display label ('Shopee'), not the raw slug
  // PRINTABLE_PLATFORMS is written in — see mapSupabaseOrder's PLATFORM_LABELS
  // lookup above.
  const unprintedCount = toPackOrders.filter(
    (order) =>
      order.platform_order_id &&
      order.store_id &&
      !order.awbPrinted &&
      PRINTABLE_PLATFORMS.includes(order.platform?.toLowerCase())
  ).length

  const filteredOrders = orders.filter((order) => {
    if (getOrderTab(order) !== activeTab) return false
    if (platformFilter !== ALL_FILTER && order.platform !== platformFilter) return false
    if (activeTab === TO_PACK_TAB && printedFilter !== ALL_FILTER) {
      const wantPrinted = printedFilter === 'printed'
      if (Boolean(order.awbPrinted) !== wantPrinted) return false
    }
    const q = search.trim().toLowerCase()
    if (q && !order.id.toLowerCase().includes(q) && !order.buyer.toLowerCase().includes(q)) {
      return false
    }
    return true
  })

  function toggleSelectionMode() {
    setSelectionMode((v) => !v)
    setSelectedIds(new Set())
  }

  function handleCardClick(order) {
    if (selectionMode) {
      if (order.statusKey === STATUS.UNPAID) return
      setSelectedIds((prev) => {
        const next = new Set(prev)
        if (next.has(order.id)) next.delete(order.id)
        else next.add(order.id)
        return next
      })
    } else {
      setSelectedOrder(order)
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 bg-[#FAF9F6] px-4 pt-4">
        <div className="flex items-center justify-between gap-2 pb-3">
          <h1 className="text-xl font-bold tracking-tight text-[#1F2937]">{t('orders.title')}</h1>
          <div className="flex items-center gap-2">
            {activeTab === TO_PACK_TAB && (
              <Button
                size="sm"
                onClick={() => navigate('/bulk-print')}
                disabled={unprintedCount === 0}
                className="h-9 rounded-lg px-3 text-[13px] font-medium bg-[#2563EB] text-white hover:bg-[#2563EB]/90"
              >
                <Printer className="h-4 w-4" />
                {unprintedCount > 0
                  ? t('orders.printAllCount', { count: unprintedCount })
                  : t('orders.printAll')}
              </Button>
            )}
            {lastSyncedAt !== null && nowTick !== null && (
              <span className="hidden items-center gap-1.5 text-xs tabular-nums text-gray-400 sm:flex">
                {t('orders.updatedAgo', { ago: formatShortAgo(nowTick - lastSyncedAt) })}
                {hasMorePending && (
                  <span
                    title={t('orders.catchingUpHint')}
                    className={cn(BADGE_CLS, 'bg-amber-500/15 text-amber-700')}
                  >
                    {t('orders.catchingUp')}
                  </span>
                )}
              </span>
            )}
            <Button
              size="sm"
              variant="outline"
              onClick={() => navigate('/scan')}
              aria-label={t('orders.scanAria')}
              className="h-9 w-9 rounded-lg border-[#E8E6E1] px-0 text-[#374151] hover:bg-[#F3F4F6] hover:text-[#1F2937]"
            >
              <ScanLine className="h-4 w-4" />
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={handleSync}
              disabled={syncing}
              className="h-9 rounded-lg border-[#E8E6E1] px-3 text-[13px] font-medium text-[#374151] hover:bg-[#F3F4F6] hover:text-[#1F2937]"
            >
              {syncing ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <RefreshCw className="h-4 w-4" />
              )}
              {t('orders.sync.button')}
            </Button>
          </div>
        </div>
        {lastSyncedAt !== null && nowTick !== null && (
          <div className="flex justify-end pb-1.5 sm:hidden">
            <span className="flex items-center gap-1.5 text-xs tabular-nums text-gray-400">
              {t('orders.updatedAgo', { ago: formatShortAgo(nowTick - lastSyncedAt) })}
              {hasMorePending && (
                <span
                  title={t('orders.catchingUpHint')}
                  className={cn(BADGE_CLS, 'bg-amber-500/15 text-amber-700')}
                >
                  {t('orders.catchingUp')}
                </span>
              )}
            </span>
          </div>
        )}
        <div className="flex items-center justify-between border-b border-[#E8E6E1]">
          <div className="flex gap-5 overflow-x-auto">
            {TABS.map((tab) => {
              const active = activeTab === tab.key
              const count = tabCounts[tab.key] ?? 0
              return (
                <button
                  key={tab.key}
                  onClick={() => setActiveTab(tab.key)}
                  className={cn(
                    'flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-0.5 py-2.5 text-sm transition-colors',
                    active ? 'border-[#2563EB] font-semibold text-[#1F2937]' : 'border-transparent font-medium text-[#6B7280]'
                  )}
                >
                  {t(`orders.tabs.${tab.key}`)}
                  {tab.badgeClass && (
                    <span
                      className={cn(
                        'inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-[10.5px] font-semibold tabular-nums',
                        tab.badgeClass
                      )}
                    >
                      {count}
                    </span>
                  )}
                </button>
              )
            })}
          </div>
          <button
            onClick={toggleSelectionMode}
            className="shrink-0 rounded-md px-2 py-2.5 text-sm font-semibold text-[#2563EB] transition-colors hover:bg-[#2563EB]/5 active:bg-[#2563EB]/10"
          >
            {selectionMode ? 'Done' : 'Select'}
          </button>
        </div>
      </div>

      {/* Deliberately refetchOrders, NOT handleSync — pull-to-refresh must feel
          instant (BigSeller's behaviour), not take the 5-15s/store a full
          Shopee sync does across four stores. The sync cron already runs
          every 2 minutes, so Supabase is rarely more than a couple of
          minutes stale; a cache revalidation is enough for a manual pull.
          The header Sync button is still there for a user who explicitly
          wants to force a full Shopee sync. Do not "fix" this back to
          handleSync. */}
      <PullToRefresh
        onRefresh={refetchOrders}
        className={cn('min-h-0 flex-1 overflow-y-auto', selectionMode ? 'pb-40' : 'pb-24')}
      >
      <div className="flex gap-2 overflow-x-auto px-4 py-2.5">
        {PLATFORM_FILTERS.map((platform) => {
          const active = platformFilter === platform
          const isAll = platform === ALL_FILTER
          const activeClass = isAll
            ? 'bg-[#2563EB] text-white'
            : PLATFORM_META[platform].chipActive
          return (
            <button
              key={platform}
              onClick={() => setPlatformFilter(platform)}
              className={cn(
                'shrink-0 rounded-full px-3 py-1.5 text-xs font-medium transition-colors',
                active ? activeClass : 'bg-[#F3F4F6] text-[#6B7280]'
              )}
            >
              {isAll ? t('orders.filters.all') : platformDisplayName(t, platform)} ({platformCounts[platform] ?? 0})
            </button>
          )
        })}
      </div>

      {activeTab === TO_PACK_TAB && (
        <div className="flex gap-2 overflow-x-auto px-4 pb-2.5">
          {PRINTED_FILTERS.map((option) => {
            const active = printedFilter === option
            return (
              <button
                key={option}
                onClick={() => setPrintedFilter(option)}
                className={cn(
                  'shrink-0 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors',
                  active
                    ? 'border-[#2563EB] bg-[#2563EB]/10 text-[#2563EB]'
                    : 'border-[#E8E6E1] bg-white text-[#6B7280]'
                )}
              >
                {t(`orders.printedFilters.${option}`)}
              </button>
            )
          })}
        </div>
      )}

      <div className="px-4 pb-3">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-gray-400" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('orders.searchPlaceholder')}
            className="h-11 !bg-white rounded-xl border-[#E8E6E1] pl-9 pr-9 text-[#1F2937] placeholder:text-gray-400"
          />
          {search && (
            <button
              onClick={() => setSearch('')}
              aria-label={t('orders.clearSearch')}
              className="absolute top-1/2 right-3 -translate-y-1/2 text-gray-400 hover:text-gray-600"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      {historyLoading && (
        <p className="mx-4 mb-2 flex items-center gap-1.5 text-xs text-muted-foreground">
          <Loader2 className="h-3 w-3 animate-spin" />
          {t('orders.loadingOlder')}
        </p>
      )}

      {ordersTruncated && (
        <div className="mx-4 mb-3 flex items-start gap-2 rounded-xl border border-yellow-300 bg-yellow-50 p-3">
          <Package className="mt-0.5 h-4 w-4 shrink-0 text-yellow-600" />
          <p className="text-xs text-yellow-800">
            {t('orders.truncated', { count: ORDERS_CEILING.toLocaleString() })}
          </p>
        </div>
      )}

      <div className="flex flex-col gap-3.5 px-4">
        {loading ? (
          Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="rounded-2xl border border-[#E8E6E1] bg-white p-4 shadow-card">
              <Skeleton className="h-4 w-24 bg-gray-200" />
              <Skeleton className="mt-3 h-4 w-40 bg-gray-200" />
              <Skeleton className="mt-2.5 h-3 w-32 bg-gray-200" />
              <Skeleton className="mt-4 h-9 w-full bg-gray-200" />
            </div>
          ))
        ) : orders.length === 0 ? (
          <div className="flex flex-col items-center gap-3 py-20 text-center">
            <div className="flex h-14 w-14 items-center justify-center rounded-full bg-[#F3F4F6]">
              <Package className="h-6 w-6 text-gray-400" />
            </div>
            <div className="space-y-1">
              <p className="text-sm font-semibold text-[#1F2937]">{t('orders.empty.title')}</p>
              <p className="text-xs text-[#6B7280]">{t('orders.empty.hint')}</p>
            </div>
          </div>
        ) : filteredOrders.length === 0 ? (
          <div className="flex flex-col items-center gap-3 py-16 text-center">
            <div className="flex h-14 w-14 items-center justify-center rounded-full bg-[#F3F4F6]">
              <Search className="h-6 w-6 text-gray-400" />
            </div>
            <div className="space-y-1">
              <p className="text-sm font-semibold text-[#1F2937]">{t('orders.noResults.title')}</p>
              <p className="text-xs text-[#6B7280]">{t('orders.noResults.hint')}</p>
            </div>
          </div>
        ) : (
          filteredOrders.map((order) => (
            <OrderCard
              key={order.id}
              order={order}
              onClick={handleCardClick}
              selectionMode={selectionMode}
              selected={selectedIds.has(order.id)}
              onPrintAWB={requestPrintAWB}
              printingId={printingId}
              onPack={handlePackOrder}
              onCancel={handleCancelOrder}
              onBuyerCancel={handleBuyerCancel}
              onReadyToShip={handleReadyToShip}
              actingId={actingId}
            />
          ))
        )}
      </div>
      </PullToRefresh>

      {selectionMode && (
        <div className="fixed inset-x-0 bottom-16 z-40 flex items-center justify-between gap-2 border-t border-[#E8E6E1] bg-white px-4 py-3.5 shadow-[0_-2px_8px_-2px_rgb(15_23_42_/_0.08)]">
          <span className="text-sm font-semibold tabular-nums text-[#1F2937]">
            {t('orders.selectedCount', { count: selectedIds.size })}
          </span>
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={requestBulkPrintAWB}
              disabled={bulkPrinting}
              className={cn(ACTION_BTN_CLS, 'border-[#E8E6E1] text-[#374151] hover:bg-[#F3F4F6] hover:text-[#1F2937]')}
            >
              {bulkPrinting ? <Loader2 className="animate-spin" /> : <Printer />}{' '}
              {t('orders.actions.printLabel')}
            </Button>
            <Button
              size="sm"
              onClick={handleBulkShip}
              disabled={bulkActing === 'ship'}
              className={cn(ACTION_BTN_CLS, 'bg-[#2563EB] text-white hover:bg-[#2563EB]/90')}
            >
              {bulkActing === 'ship' ? <Loader2 className="animate-spin" /> : <Truck />}{' '}
              {t('orders.actions.ship')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={handleBulkCancel}
              disabled={bulkActing === 'cancel'}
              className={cn(ACTION_BTN_CLS, 'text-red-600 hover:bg-red-500/10 hover:text-red-600')}
            >
              {bulkActing === 'cancel' ? <Loader2 className="animate-spin" /> : null}{' '}
              {t('orders.actions.cancel')}
            </Button>
          </div>
        </div>
      )}

      <Sheet open={!!selectedOrder} onOpenChange={(open) => !open && setSelectedOrder(null)}>
        <SheetContent
          side="bottom"
          closeButtonClassName={SHEET_CLOSE_SAFE_TOP}
          className="!h-screen w-full gap-0 rounded-t-2xl border-[#E8E6E1] bg-white p-0"
        >
          {selectedOrder && (
            <>
              <SheetHeader className="border-b border-[#E8E6E1] px-4 pb-4 pt-safe-header pr-12">
                <SheetTitle className="flex items-center gap-2 text-base text-[#1F2937]">
                  <span
                    className={cn(
                      'rounded-full px-2 py-0.5 text-xs font-medium',
                      PLATFORM_META[selectedOrder.platform].badge
                    )}
                  >
                    {platformDisplayName(t, selectedOrder.platform)}
                  </span>
                  <span className="font-mono text-sm text-[#6B7280]">{selectedOrder.id}</span>
                </SheetTitle>
                {selectedOrder.storeName && (
                  <p className="flex items-baseline gap-1.5">
                    <span className="text-[11px] font-semibold tracking-wide text-[#9CA3AF] uppercase">
                      {t('orders.fields.shop')}
                    </span>
                    <span className="truncate text-sm font-bold text-[#1F2937]">
                      {selectedOrder.storeName}
                    </span>
                  </p>
                )}
              </SheetHeader>

              <div className="flex-1 overflow-y-auto px-4 py-4">
                <span
                  className={cn(
                    'inline-block rounded-full px-2.5 py-1 text-[11px] font-medium',
                    (selectedOrder.statusKey ? STATUS_BADGE[selectedOrder.statusKey] : undefined) ??
                      DEFAULT_STATUS_BADGE
                  )}
                >
                  {statusLabel(t, selectedOrder)}
                </span>

                {selectedOrder.statusKey === STATUS.CANCEL_REQUESTED && (
                  <div className="mt-4 rounded-xl bg-amber-500/10 px-3 py-3 text-xs leading-snug text-amber-800">
                    <p className="text-sm font-semibold">{t('orders.cancelRequest.title')}</p>
                    <p className="mt-1.5">
                      <span className="text-amber-700">{t('orders.cancelRequest.reason')}: </span>
                      {selectedOrder.buyerCancelReason ||
                        selectedOrder.cancelReason ||
                        t('orders.cancelRequest.notProvided')}
                    </p>
                    <p className="mt-1.5 text-amber-700">{t('orders.cancelRequest.deadline')}</p>
                  </div>
                )}

                {selectedOrder.buyerMessage && (
                  <div className="mt-4 rounded-xl bg-blue-500/10 px-3 py-3 text-xs leading-snug text-blue-800">
                    <p className="text-sm font-semibold">{t('orders.buyerMessage.title')}</p>
                    <p className="mt-1.5 whitespace-pre-wrap">{selectedOrder.buyerMessage}</p>
                    <p className="mt-1.5 text-blue-700">{t('orders.buyerMessage.hint')}</p>
                  </div>
                )}

                <section className="mt-5">
                  <h3 className="text-[11px] font-semibold tracking-wide text-[#9CA3AF] uppercase">
                    {t('orders.sections.buyer')}
                  </h3>
                  {/* Name, phone, address, region are all Shopee DATA. */}
                  <div className="mt-1.5 flex items-center justify-between gap-2">
                    <p className="text-lg font-bold text-[#1F2937]">
                      {buyerHeadline(t, selectedOrder)}
                    </p>
                    {buyerdeskChatUrl(selectedOrder) && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="shrink-0 gap-1.5"
                        onClick={() => window.open(buyerdeskChatUrl(selectedOrder), '_blank', 'noopener,noreferrer')}
                      >
                        <MessageCircle className="h-3.5 w-3.5" />
                        {t('orders.chat')}
                      </Button>
                    )}
                  </div>
                  {selectedOrder.buyerHidden ? (
                    <p className="mt-0.5 text-xs text-[#6B7280]">
                      {t('orders.buyerHidden', { platform: platformDisplayName(t, selectedOrder.platform) })}
                    </p>
                  ) : (
                    <>
                      <p className="mt-0.5 text-xs text-[#6B7280]">{selectedOrder.phone}</p>
                      <p className="text-xs text-[#6B7280]">{selectedOrder.address}</p>
                      <p className="text-xs text-[#9CA3AF]">{selectedOrder.region}</p>
                    </>
                  )}
                </section>

                <Separator className="my-4 bg-[#E8E6E1]" />

                <section>
                  <h3 className="text-[11px] font-semibold tracking-wide text-[#9CA3AF] uppercase">
                    {t('orders.sections.shipping')}
                  </h3>
                  <div className="mt-2.5 space-y-1.5 text-xs">
                    <div className="flex justify-between text-[#6B7280]">
                      <span>{t('orders.fields.marketplaceStatus')}</span>
                      <span className="text-[#1F2937]">{getMarketplaceStatus(t, selectedOrder)}</span>
                    </div>
                    {selectedOrder.courier && (
                      <div className="flex justify-between text-[#6B7280]">
                        <span>{t('orders.fields.logistics')}</span>
                        <span className="text-[#1F2937]">
                          {platformDisplayName(t, selectedOrder.platform)}-MY-{selectedOrder.courier}
                        </span>
                      </div>
                    )}
                    {selectedOrder.isInstant && (
                      <div className="flex justify-between gap-3 text-[#6B7280]">
                        <span>⚡ {t('orders.flags.instant')}</span>
                        <span className="text-right text-[#1F2937]">
                          {selectedOrder.instantDelivery?.courier ||
                          selectedOrder.instantDelivery?.tracking_url ||
                          selectedOrder.instantDelivery?.awaiting_arrangement === false ? (
                            <>
                              {selectedOrder.instantDelivery.courier ?? ''}
                              {selectedOrder.instantDelivery.tracking_url && (
                                <>
                                  {selectedOrder.instantDelivery.courier ? ' · ' : ''}
                                  <a
                                    href={selectedOrder.instantDelivery.tracking_url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-[#2563EB] underline"
                                  >
                                    {t('orders.flags.instantTrack')}
                                  </a>
                                </>
                              )}
                            </>
                          ) : (
                            t('orders.flags.instantAwaiting')
                          )}
                        </span>
                      </div>
                    )}
                    {selectedOrder.shippingMethod && (
                      <div className="flex justify-between text-[#6B7280]">
                        <span>{t('orders.arrangedVia')}</span>
                        <span className="text-[#1F2937]">
                          {shippingMethodLabel(t, selectedOrder.shippingMethod)}
                        </span>
                      </div>
                    )}
                    {selectedOrder.trackingNumber && (
                      <div className="flex items-center justify-between text-[#6B7280]">
                        <span>{t('orders.fields.trackingNo')}</span>
                        <span className="flex items-center gap-1.5 font-mono text-base font-bold tracking-wide tabular-nums text-[#1F2937]">
                          {selectedOrder.trackingNumber}
                          <CopyButton text={selectedOrder.trackingNumber} size="h-5 w-5" />
                        </span>
                      </div>
                    )}
                    {selectedOrder.paidAt && (
                      <div className="flex justify-between text-[#6B7280]">
                        <span>{t('orders.fields.paid')}</span>
                        <span className="text-[#1F2937]">{formatDateTime(selectedOrder.paidAt)}</span>
                      </div>
                    )}
                    {selectedOrder.packedAt && (
                      <div className="flex justify-between text-[#6B7280]">
                        <span>{t('orders.fields.packed')}</span>
                        <span className="text-[#1F2937]">
                          {formatDateTime(selectedOrder.packedAt)}
                          {selectedOrder.packedBy === 'auto' ? ` ${t('orders.fields.autoSuffix')}` : ''}
                        </span>
                      </div>
                    )}
                    {selectedOrder.awbPrintedAt && (
                      <div className="flex justify-between text-[#6B7280]">
                        <span>{t('orders.fields.printed')}</span>
                        <span className="text-[#1F2937]">{formatDateTime(selectedOrder.awbPrintedAt)}</span>
                      </div>
                    )}
                    {selectedOrder.autoPackStatus === 'failed' && (
                      <div className="rounded-lg bg-red-500/10 px-2 py-1.5 text-red-700">
                        <p className="font-medium">⚠️ {t('orders.autoPack.failed')}</p>
                        {/* autoPackError is the server's own reason — verbatim. */}
                        <p className="mt-0.5 text-[11px]">
                          {selectedOrder.autoPackError || t('orders.autoPack.unknownError')}
                        </p>
                        <p className="mt-0.5 text-[11px] text-red-600">
                          {t('orders.autoPack.noRetry')}
                        </p>
                      </div>
                    )}
                  </div>
                </section>

                <Separator className="my-4 bg-[#E8E6E1]" />

                <section>
                  <h3 className="text-[11px] font-semibold tracking-wide text-[#9CA3AF] uppercase">
                    {t('orders.sections.items')}
                  </h3>
                  <div className="mt-2.5 space-y-2.5">
                    {selectedOrder.items.map((item, i) => (
                      <div
                        key={i}
                        className={cn(
                          'flex items-center gap-3',
                          isMultiQty(item.qty, item.variant, selectedOrder.storeName) && cn('rounded-lg', MULTI_QTY_LINE_CLS, MULTI_QTY_ROW_BLEED_CLS)
                        )}
                      >
                        <ItemThumb
                          image={item.image}
                          alt={item.name ?? t('orders.unnamedItem')}
                          tint={PLATFORM_META[selectedOrder.platform].tint}
                          className="h-12 w-12"
                          onPreview={() => setPreviewImage(item.image)}
                          previewLabel={t('orders.viewImage')}
                        />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-base font-bold text-[#1F2937]">
                            {item.name ?? t('orders.unnamedItem')}
                          </p>
                          {item.variant && (
                            <p className={cn('truncate text-[15px]', VARIANT_CLS)}>{item.variant}</p>
                          )}
                        </div>
                        <div className="shrink-0 text-right">
                          <p
                            className="text-lg font-extrabold tabular-nums text-[#1F2937]"
                            aria-label={`${t('orders.fields.qty')} ${item.qty}`}
                          >
                            <QtyMark qty={item.qty} variant={item.variant} store={selectedOrder.storeName} stacked />
                          </p>
                          <p className="mt-1 text-sm font-semibold tabular-nums text-[#4B5563]">
                            RM {item.price.toFixed(2)}
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>

                <Separator className="my-4 bg-[#E8E6E1]" />

                <section className="space-y-1.5">
                  <div className="flex justify-between text-sm text-[#6B7280]">
                    <span>{t('orders.fields.subtotal')}</span>
                    <span className="tabular-nums">RM {selectedOrder.total.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between text-sm text-[#6B7280]">
                    <span>{t('orders.fields.shippingFee')}</span>
                    <span className="tabular-nums">RM 0.00</span>
                  </div>
                  <div className="flex items-center justify-between border-t border-[#F1F0EC] pt-2.5">
                    <span className="text-sm font-semibold text-[#6B7280]">{t('orders.fields.total')}</span>
                    <span className="text-2xl font-extrabold tabular-nums text-[#1F2937]">
                      RM {selectedOrder.total.toFixed(2)}
                    </span>
                  </div>
                </section>

                <Separator className="my-4 bg-[#E8E6E1]" />

                <section>
                  <h3 className="mb-3 text-[11px] font-semibold tracking-wide text-[#9CA3AF] uppercase">
                    {t('orders.sections.timeline')}
                  </h3>
                  <OrderTimeline
                    statusKey={selectedOrder.statusKey}
                    statusLabel={statusLabel(t, selectedOrder)}
                  />
                </section>
              </div>

              {renderActions(t, selectedOrder, { fullWidth: true }) && (
                <SheetFooter className="flex-row gap-2 border-t border-[#E8E6E1] px-4 py-4">
                  {renderActions(t, selectedOrder, {
                    fullWidth: true,
                    onPrintAWB: requestPrintAWB,
                    printingId,
                    onPack: handlePackOrder,
                    onCancel: handleCancelOrder,
                    onBuyerCancel: handleBuyerCancel,
                    onReadyToShip: handleReadyToShip,
                    actingId,
                  })}
                </SheetFooter>
              )}
            </>
          )}
        </SheetContent>
      </Sheet>

      {tiktokRejectOrder && (
        <TikTokRejectCancelDialog
          order={tiktokRejectOrder}
          onCancel={() => setTiktokRejectOrder(null)}
          onConfirm={(extra) => {
            const order = tiktokRejectOrder
            setTiktokRejectOrder(null)
            handleBuyerCancel(order, 'reject', extra)
          }}
        />
      )}

      <PrintAwbConfirmDialog
        open={Boolean(printConfirm)}
        count={printConfirm?.count ?? 1}
        onCancel={() => setPrintConfirm(null)}
        onConfirm={confirmPendingPrint}
      />

      <PrintAwbMarkPrintedDialog
        open={Boolean(pendingAwbPrint)}
        count={pendingAwbPrint?.orderSnList?.length ?? 1}
        onCancel={dismissPendingAwbPrint}
        onConfirm={handleConfirmPendingAwbPrint}
      />

      <Dialog open={!!previewImage} onOpenChange={(open) => !open && setPreviewImage(null)}>
        <DialogContent
          showCloseButton={false}
          className="max-w-[calc(100%-2rem)] gap-0 rounded-2xl border-none bg-transparent p-0 shadow-none ring-0 sm:max-w-md"
        >
          <DialogTitle className="sr-only">{t('orders.closePreview')}</DialogTitle>
          <button
            type="button"
            onClick={() => setPreviewImage(null)}
            aria-label={t('orders.closePreview')}
            className="w-full"
          >
            <img src={previewImage} alt="" className="w-full rounded-2xl object-contain" />
          </button>
        </DialogContent>
      </Dialog>
    </div>
  )
}
