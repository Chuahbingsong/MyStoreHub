// J&T label trimming. Kept free of Supabase imports so it is unit-testable.
import { PDFDocument } from 'pdf-lib';

/**
 * J&T detection: case-insensitive "J&T" or "JNT" anywhere in the courier text
 * ("J&T Express", "JNT Express MY", "jnt"). The field per platform:
 *   Shopee  -> orders.courier_name  (get_order_detail shipping_carrier)
 *   TikTok  -> orders.courier_name  (live order shipping_provider / line item
 *              shipping_provider_name; sync: shipping_provider_name)
 *   Lazada  -> orders.courier_name  (live item shipment_provider)
 *   BigSeller TK 2 -> orders.courier_name (extension's `courier`)
 * Tolerates "J & T" / "J&amp;T" by stripping spaces and the entity first.
 */
export function isJntCourier(courier) {
  if (!courier) return false;
  const text = String(courier).toLowerCase().replace(/&amp;/g, '&').replace(/\s+/g, '');
  return text.includes('j&t') || text.includes('jnt');
}

/**
 * J&T labels come out as 2 pages where only page 1 is the label. Keeps page 1
 * of a J&T PDF; anything else is returned untouched (same Buffer).
 *
 * `orderCount` > 1 is for a combined Shopee document covering several orders
 * of one J&T channel, where page-to-order mapping is not reported: it is only
 * trimmed when the page count is exactly 2 per order (keep every even page);
 * any other shape is left alone rather than risk dropping a real label.
 *
 * Never throws and never returns null: any failure yields the original buffer
 * so printing is never blocked.
 */
export async function trimJntPdf(buffer, courier, { orderCount = 1 } = {}) {
  try {
    if (!buffer || buffer.length === 0 || !isJntCourier(courier)) return buffer;
    const source = await PDFDocument.load(buffer, { ignoreEncryption: true });
    const total = source.getPageCount();
    let keep;
    if (orderCount <= 1) {
      if (total <= 1) return buffer;
      keep = [0];
    } else {
      if (total !== orderCount * 2) return buffer;
      keep = Array.from({ length: orderCount }, (_, i) => i * 2);
    }
    const out = await PDFDocument.create();
    const pages = await out.copyPages(source, keep);
    pages.forEach((page) => out.addPage(page));
    return Buffer.from(await out.save());
  } catch (err) {
    console.error('[print-awb] J&T trim failed, using original PDF:', err.message);
    return buffer;
  }
}

/** Trims a combined document covering `couriers` (one per order) only when ALL are J&T. */
export function trimJntForOrders(buffer, couriers) {
  const list = (couriers ?? []).filter((c) => c !== undefined);
  if (list.length === 0 || !list.every(isJntCourier)) return Promise.resolve(buffer);
  return trimJntPdf(buffer, list[0], { orderCount: list.length });
}
