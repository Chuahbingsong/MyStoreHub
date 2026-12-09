import crypto from 'crypto';
import { supabaseAdmin } from './supabaseAdmin.js';
import { ensureFreshToken } from './shopeeSync.js';
import { getValidTikTokToken } from './tiktok.js';

// Server-to-server actions for Buyerdesk, hosted on api/tiktok.js
// (?action=get_token and ?action=buyer_orders — the project is at the 12/12
// function cap, so no new file under /api). Auth is a shared secret in the
// x-buyerdesk-secret header, NOT the user session; no CORS headers are set
// because no browser should ever call these. Tokens are never logged.

const TOKEN_MARGIN_SECONDS = 600; // Shopee token must stay valid >= 10 more minutes
const BUYER_ORDERS_LIMIT = 20;

function json(res, status, body) {
  return res.status(status).json(body);
}

function secretMatches(provided, expected) {
  if (typeof provided !== 'string' || !expected) return false;
  // Hash both sides so timingSafeEqual always gets equal-length buffers.
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

// Returns the parsed JSON body, or null after having sent the error response.
function guard(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    json(res, 405, { error: 'Method not allowed' });
    return null;
  }
  if (!secretMatches(req.headers['x-buyerdesk-secret'], process.env.BUYERDESK_API_SECRET)) {
    json(res, 401, { error: 'Unauthorized' });
    return null;
  }
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = null; }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    json(res, 400, { error: 'JSON body required' });
    return null;
  }
  return body;
}

const isPlatform = (p) => p === 'shopee' || p === 'tiktok';
const isShopId = (v) => (typeof v === 'string' && v.trim() !== '') || Number.isFinite(v);

export async function handleGetToken(req, res) {
  const body = guard(req, res);
  if (!body) return;
  const { platform } = body;
  if (!isPlatform(platform) || !isShopId(body.shop_id)) {
    return json(res, 400, { error: 'platform (shopee|tiktok) and shop_id are required' });
  }
  const shopId = String(body.shop_id).trim();

  try {
    if (platform === 'shopee') {
      const { data: stores, error } = await supabaseAdmin
        .from('stores')
        .select('*')
        .eq('platform', 'shopee')
        .eq('shop_id', shopId)
        .limit(1);
      if (error) throw new Error('store lookup failed');
      if (!stores?.length) return json(res, 404, { error: 'Shop not found' });

      const fresh = await ensureFreshToken(stores[0], TOKEN_MARGIN_SECONDS);
      return json(res, 200, { access_token: fresh.access_token, expires_at: fresh.token_expires_at });
    }

    // tiktok: refreshes via the existing 24h-threshold logic, then re-read the row.
    await getValidTikTokToken(shopId);
    const { data: shop, error } = await supabaseAdmin
      .from('tiktok_shops')
      .select('access_token, access_token_expires_at, shop_cipher')
      .eq('shop_id', shopId)
      .maybeSingle();
    if (error || !shop) throw new Error('shop lookup failed');
    return json(res, 200, {
      access_token: shop.access_token,
      expires_at: shop.access_token_expires_at,
      shop_cipher: shop.shop_cipher,
    });
  } catch (err) {
    // Message only — the refresh helpers' own errors can carry platform
    // response bodies, so don't echo or log err objects wholesale.
    console.error('[buyerdesk] get_token failed:', platform, String(err?.message ?? err).slice(0, 200));
    return json(res, 502, { error: 'Could not obtain a valid token' });
  }
}

const iso = (v) => (v ? new Date(v).toISOString() : null);

export async function handleBuyerOrders(req, res) {
  const body = guard(req, res);
  if (!body) return;
  const { platform } = body;
  if (!isPlatform(platform) || !isShopId(body.shop_id)) {
    return json(res, 400, { error: 'platform (shopee|tiktok) and shop_id are required' });
  }
  const buyerUserId = body.buyer_user_id != null && String(body.buyer_user_id).trim() !== '' ? String(body.buyer_user_id).trim() : null;
  const buyerName = typeof body.buyer_name === 'string' && body.buyer_name.trim() !== '' ? body.buyer_name.trim() : null;
  if (!buyerUserId && !buyerName) {
    return json(res, 400, { error: 'buyer_user_id or buyer_name is required' });
  }

  try {
    const { data: stores, error: storeErr } = await supabaseAdmin
      .from('stores')
      .select('id')
      .eq('platform', platform)
      .eq('shop_id', String(body.shop_id).trim());
    if (storeErr) throw new Error('store lookup failed');
    if (!stores?.length) return json(res, 404, { error: 'Shop not found' });

    let query = supabaseAdmin
      .from('orders')
      .select(
        'platform_order_id, order_status, order_created_at, paid_at, total_amount, currency, tracking_number, shipping_method, order_items(product_name, variant_name, quantity, price, image_url)'
      )
      .eq('platform', platform)
      .in('store_id', stores.map((s) => s.id));
    query = buyerUserId ? query.eq('buyer_user_id', buyerUserId) : query.eq('buyer_name', buyerName);

    const { data, error } = await query.order('order_created_at', { ascending: false }).limit(BUYER_ORDERS_LIMIT);
    if (error) throw new Error('orders query failed');

    return json(res, 200, {
      orders: (data ?? []).map((o) => ({
        order_number: o.platform_order_id,
        status: o.order_status,
        created_at: iso(o.order_created_at),
        paid_at: iso(o.paid_at),
        total_amount: o.total_amount,
        currency: o.currency,
        tracking_number: o.tracking_number,
        shipping_method: o.shipping_method,
        items: (o.order_items ?? []).map((i) => ({
          name: i.product_name,
          variation: i.variant_name,
          quantity: i.quantity,
          price: i.price,
          image_url: i.image_url,
        })),
      })),
    });
  } catch (err) {
    console.error('[buyerdesk] buyer_orders failed:', String(err?.message ?? err).slice(0, 200));
    return json(res, 500, { error: 'Could not load orders' });
  }
}
