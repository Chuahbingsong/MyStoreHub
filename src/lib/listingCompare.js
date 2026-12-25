// Listing check: compares a master store's catalogue (Shopee) with a target
// store's (Lazada or TikTok). Pure functions, no I/O — the catalogues come
// from api/_lib/listingCatalog.js in this shape:
//   product: { id, title, sku, status, image, variants: [{ id, sku, name, options, price, stock }] }
//
// How a master product finds its target product:
//   1. SKU — any seller SKU (product or variant) shared by both. The target
//      product sharing the most SKUs wins.
//   2. Name — title similarity (character pairs, after dropping punctuation
//      and case) of at least NAME_MATCH. Between POSSIBLE_MATCH and NAME_MATCH
//      the product is still listed as missing, with the near-match shown, so
//      the seller decides instead of the app guessing.
// Within a matched pair, each master variant is found by SKU, then by the same
// option values in any order ("Red / Big" = "Big / Red"), then by close
// option text. A product with no variations matches any target variant.

export const NAME_MATCH = 0.8
export const POSSIBLE_MATCH = 0.55
const VARIANT_NAME_MATCH = 0.85

export function normSku(sku) {
  if (sku == null) return ''
  return String(sku).trim().toUpperCase().replace(/\s+/g, '')
}

export function normText(s) {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

function bigrams(s) {
  const t = normText(s).replace(/ /g, '')
  const out = new Map()
  for (let i = 0; i < t.length - 1; i++) {
    const g = t.slice(i, i + 2)
    out.set(g, (out.get(g) ?? 0) + 1)
  }
  return { grams: out, size: Math.max(t.length - 1, 0) }
}

// Sørensen–Dice on character pairs: 1 = same text, 0 = nothing shared.
export function similarity(a, b) {
  const A = bigrams(a)
  const B = bigrams(b)
  if (A.size === 0 || B.size === 0) return normText(a) === normText(b) && normText(a) ? 1 : 0
  let shared = 0
  for (const [g, n] of A.grams) shared += Math.min(n, B.grams.get(g) ?? 0)
  return (2 * shared) / (A.size + B.size)
}

export function productSkus(p) {
  const set = new Set()
  const add = (s) => {
    const n = normSku(s)
    if (n) set.add(n)
  }
  add(p.sku)
  for (const v of p.variants ?? []) add(v.sku)
  return set
}

// Option text with spaces dropped, so "1 pcs" = "1pcs" and "Blue  Big" = "bluebig".
function squash(s) {
  return normText(s).replace(/ /g, '')
}

// Same option values in any order: "Red / Big" = "Big / Red".
function optionKey(v) {
  return (v.options ?? [])
    .map(squash)
    .filter(Boolean)
    .sort()
    .join('|')
}

// All option text run together, in its own order: matches a store that writes
// two Shopee options as one, e.g. "Red-1pcs" for "Red" + "1 pcs".
function flatKey(v) {
  return squash((v.options ?? []).join(' ') || v.name || '')
}

// Drops "(140 x 70 cm)"-style notes, but only where words are left, so
// "6 (Pink)" keeps its colour and never turns into a bare "6".
function stripNote(s) {
  const t = String(s ?? '').replace(/[(（][^)）]*[)）]/g, ' ')
  return /\p{L}/u.test(t) ? t : String(s ?? '')
}

function optionTexts(v) {
  const opts = (v.options ?? []).length ? v.options : v.name ? [v.name] : []
  return opts.map(stripNote)
}

// Without notes, all run together: "Bath Towel (140 x 70 cm)" = "BathTowel".
function bareKey(v) {
  return squash(optionTexts(v).join(' '))
}

// Each option without notes, in any order: "White Melody / BathTowel" =
// "Bath Towel(70x140cm) / White Melody".
function bareOptionKey(v) {
  return optionTexts(v).map(squash).filter(Boolean).sort().join('|')
}

// Words in any order: "Rotate Gold" = "Gold Rotate".
function wordSet(v) {
  return new Set(normText(optionTexts(v).join(' ')).split(' ').filter(Boolean))
}

export function isPlain(product) {
  const vs = product.variants ?? []
  return vs.length <= 1 && (vs[0]?.options ?? []).length === 0
}

/**
 * Pairs each master variant with a target variant (or null), using the same
 * steps compareVariants describes. A target variant is used at most once
 * where a free one fits. Returns [{ master, index, target }].
 */
export function pairVariants(mVariants, tVariants) {
  const used = new Set()
  const pairs = []
  const bySku = new Map()
  const byKey = new Map()
  const byFlat = new Map()
  const byBare = new Map()
  const byBareOpts = new Map()
  const words = tVariants.map(wordSet)
  tVariants.forEach((v, i) => {
    const s = normSku(v.sku)
    if (s && !bySku.has(s)) bySku.set(s, i)
    const k = optionKey(v)
    if (k && !byKey.has(k)) byKey.set(k, i)
    const f = flatKey(v)
    if (f && !byFlat.has(f)) byFlat.set(f, i)
    const b = bareKey(v)
    if (b && !byBare.has(b)) byBare.set(b, i)
    const bo = bareOptionKey(v)
    if (bo && !byBareOpts.has(bo)) byBareOpts.set(bo, i)
  })

  for (const mv of mVariants) {
    let hit = null
    const s = normSku(mv.sku)
    if (s && bySku.has(s)) hit = bySku.get(s)
    if (hit == null) {
      const k = optionKey(mv)
      if (k && byKey.has(k)) hit = byKey.get(k)
    }
    if (hit == null) {
      const f = flatKey(mv)
      if (f && byFlat.has(f)) hit = byFlat.get(f)
    }
    if (hit == null) {
      const b = bareKey(mv)
      if (b && byBare.has(b)) hit = byBare.get(b)
    }
    if (hit == null) {
      const bo = bareOptionKey(mv)
      if (bo && byBareOpts.has(bo)) hit = byBareOpts.get(bo)
    }
    if (hit == null) {
      // Every word of the Shopee variant appears in one target variant: same
      // words in another order, or the target adds a tier ("Gold / Combo 5"
      // for "Combo 5"). An unused target variant is preferred.
      const mw = wordSet(mv)
      if (mw.size > 0) {
        const fits = []
        words.forEach((tw, i) => {
          if ([...mw].every((w) => tw.has(w))) fits.push(i)
        })
        hit = fits.find((i) => !used.has(i)) ?? fits[0] ?? null
      }
    }
    if (hit == null && mv.name) {
      let best = -1
      let bestScore = 0
      tVariants.forEach((tv, i) => {
        if (used.has(i)) return
        const score = similarity(mv.name, tv.name || tv.options?.join(' ') || '')
        if (score > bestScore) {
          bestScore = score
          best = i
        }
      })
      if (bestScore >= VARIANT_NAME_MATCH) hit = best
    }
    if (hit != null) used.add(hit)
    pairs.push({ master: mv, index: hit, target: hit == null ? null : tVariants[hit] })
  }

  return pairs
}

/**
 * Finds master variants missing from the target product.
 * Returns { missing: [variant], extra: [targetVariant] }.
 */
export function compareVariants(master, target) {
  const tVariants = target.variants ?? []
  const missing = []

  // A plain product (no variations) is present if the target product exists.
  // So is a product with a single variant when the target listing also sells
  // just one thing.
  const mVariants = master.variants ?? []
  if (isPlain(master) || (mVariants.length === 1 && tVariants.length === 1)) {
    if (tVariants.length === 0) missing.push(...mVariants)
    return { missing, extra: [] }
  }

  const pairs = pairVariants(mVariants, tVariants)
  const used = new Set()
  for (const p of pairs) {
    if (p.index == null) missing.push(p.master)
    else used.add(p.index)
  }

  // Target variants nobody matched, only worth showing when the master side
  // actually has variations.
  const extra = tVariants.filter((_, i) => !used.has(i))
  return { missing, extra }
}

/**
 * compareCatalogs(masterProducts, targetProducts) ->
 * {
 *   matched:        [{ master, target, by: 'sku'|'name', score, missingVariants, extraVariants }],
 *   missingProducts:[{ master, possible: { target, score } | null }],
 *   missingVariants:[same shape as matched, only those with missingVariants.length > 0],
 *   notOnMaster:    [targetProduct],
 *   counts: {...}
 * }
 */
export function compareCatalogs(masterProducts, targetProducts) {
  const targets = targetProducts ?? []
  const skuIndex = new Map() // normSku -> Set(target index)
  targets.forEach((p, i) => {
    for (const s of productSkus(p)) {
      if (!skuIndex.has(s)) skuIndex.set(s, new Set())
      skuIndex.get(s).add(i)
    }
  })

  const matchedTargets = new Set()
  const matched = []
  const missingProducts = []

  for (const m of masterProducts ?? []) {
    // 1. SKU votes
    const votes = new Map()
    for (const s of productSkus(m)) {
      for (const i of skuIndex.get(s) ?? []) votes.set(i, (votes.get(i) ?? 0) + 1)
    }
    let pick
    let by
    let score = 1
    if (votes.size > 0) {
      pick = [...votes.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0]
      by = 'sku'
    } else {
      // 2. Name
      let best = -1
      let bestScore = 0
      targets.forEach((t, i) => {
        const sc = similarity(m.title, t.title)
        if (sc > bestScore) {
          bestScore = sc
          best = i
        }
      })
      if (bestScore >= NAME_MATCH) {
        pick = best
        by = 'name'
        score = bestScore
      } else {
        missingProducts.push({
          master: m,
          possible: bestScore >= POSSIBLE_MATCH ? { target: targets[best], score: bestScore } : null,
        })
        continue
      }
    }
    matchedTargets.add(pick)
    const target = targets[pick]
    const { missing, extra } = compareVariants(m, target)
    matched.push({ master: m, target, by, score, missingVariants: missing, extraVariants: extra })
  }

  const notOnMaster = targets.filter((_, i) => !matchedTargets.has(i))
  const missingVariants = matched.filter((x) => x.missingVariants.length > 0)

  return {
    matched,
    missingProducts,
    missingVariants,
    notOnMaster,
    counts: {
      master: (masterProducts ?? []).length,
      target: targets.length,
      matched: matched.length,
      matchedBySku: matched.filter((x) => x.by === 'sku').length,
      matchedByName: matched.filter((x) => x.by === 'name').length,
      missingProducts: missingProducts.length,
      possible: missingProducts.filter((x) => x.possible).length,
      productsMissingVariants: missingVariants.length,
      missingVariants: missingVariants.reduce((n, x) => n + x.missingVariants.length, 0),
      notOnMaster: notOnMaster.length,
    },
  }
}
