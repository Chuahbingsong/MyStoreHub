// Fills a required choice when the product's title names one of its options
// (e.g. "Transformers"), or picks "Others" for a character or brand field.
// The seller can still change it. Yes/no questions are always left to them.
export function prefillAttributes(required, title) {
  const out = {}
  const lower = String(title ?? '').toLowerCase()
  for (const r of required ?? []) {
    const opts = r.options ?? []
    if (!opts.length) continue
    const yesNo = opts.every((o) => /^(yes|no|ya|tidak)$/i.test(String(o).trim()))
    if (yesNo) continue
    // Longest first, whole words only (a long name may run into the next word,
    // as in "TransformersToys"). Short or common names like "Cars" are skipped.
    const hit = [...opts]
      .filter((o) => String(o).trim().length >= 5)
      .sort((x, y) => String(y).length - String(x).length)
      .find((o) => {
        const name = String(o).toLowerCase().trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const end = name.length >= 8 ? '' : '([^a-z]|$)'
        return new RegExp(`(^|[^a-z])${name}${end}`).test(lower)
      })
    if (hit) out[r.name] = hit
    else if (/character|brand/i.test(r.label ?? '')) {
      const other = opts.find((o) => /^(others?|no brand|lain-lain)$/i.test(String(o).trim()))
      if (other) out[r.name] = other
    }
  }
  return out
}
