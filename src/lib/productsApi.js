import { supabase } from '@/lib/supabase'
import { apiUrl } from '@/lib/apiBase'

// Products page calls. Every op goes to /api/tiktok?action=listings (the
// project is at Vercel's 12-function cap); see api/_lib/productManager.js.
export async function productsPost(body) {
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

export async function loadProductStores() {
  const { data, error } = await supabase
    .from('stores')
    .select('id, platform, shop_name, is_active, ingest_source')
    .in('platform', ['shopee', 'lazada', 'tiktok'])
    .order('shop_name', { ascending: true })
  if (error) throw error
  return (data ?? []).filter((s) => s.is_active !== false)
}

export function isReadOnlyStore(store) {
  return store?.platform === 'tiktok' && store?.ingest_source === 'bigseller'
}

export const PLATFORM_BADGE = {
  shopee: 'bg-orange-500/15 text-orange-600',
  lazada: 'bg-blue-500/15 text-blue-600',
  tiktok: 'bg-gray-500/15 text-gray-700',
}

export const PLATFORM_NAME = { shopee: 'Shopee', lazada: 'Lazada', tiktok: 'TikTok' }

// A phone photo, shrunk to at most 1600px on its long side and saved as JPEG,
// so it stays well under the request size limit. Returns a data URL.
export function compressImage(file, maxSide = 1600, quality = 0.85) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      const scale = Math.min(1, maxSide / Math.max(img.width, img.height))
      const canvas = document.createElement('canvas')
      canvas.width = Math.round(img.width * scale)
      canvas.height = Math.round(img.height * scale)
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#fff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
      URL.revokeObjectURL(url)
      resolve({ dataUrl: canvas.toDataURL('image/jpeg', quality), width: canvas.width, height: canvas.height })
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('Could not read this photo'))
    }
    img.src = url
  })
}

// Price range and total stock for a list row.
export function productSummary(p) {
  const prices = (p.variants ?? []).map((v) => Number(v.price)).filter((n) => Number.isFinite(n) && n > 0)
  const stock = (p.variants ?? []).reduce((sum, v) => sum + (Number(v.stock) || 0), 0)
  const min = prices.length ? Math.min(...prices) : null
  const max = prices.length ? Math.max(...prices) : null
  return { min, max, stock, variants: (p.variants ?? []).length }
}

const LISTED = new Set(['NORMAL', 'ACTIVATE', 'active', 'Active'])
export function isListed(status) {
  return LISTED.has(String(status ?? ''))
}

// All variant combinations for up to two variation types.
export function combineTiers(tiers) {
  const used = tiers.filter((t) => t.options.length)
  if (used.length === 0) return [[]]
  return used.reduce((acc, t) => acc.flatMap((prefix) => t.options.map((o) => [...prefix, o])), [[]])
}

// What changed between the product as read and the form.
export function diffProduct(p, form) {
  const changes = {}
  if (form.title.trim() !== (p.title ?? '').trim()) changes.title = form.title.trim()
  if (form.description.trim() !== (p.description ?? '').trim()) changes.description = form.description
  if (p.canToggleListed && form.listed !== p.listed) changes.listed = form.listed
  const variants = []
  for (const v of p.variants) {
    const f = form.variants[v.id]
    if (!f) continue
    const row = { id: v.id }
    if (f.price !== '' && Number(f.price) !== Number(v.price)) row.price = Number(f.price)
    if (p.hasSalePrice) {
      const before = v.salePrice != null ? Number(v.salePrice) : null
      const after = f.salePrice === '' ? null : Number(f.salePrice)
      if (after !== before && after !== null) row.salePrice = after
    }
    if (f.stock !== '' && Number(f.stock) !== Number(v.stock)) row.stock = Number(f.stock)
    if (Object.keys(row).length > 1) variants.push(row)
  }
  if (variants.length) changes.variants = variants
  return changes
}

