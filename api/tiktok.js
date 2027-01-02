import crypto from 'crypto';
import {
  TIKTOK_APP_KEY,
  TIKTOK_APP_SECRET,
  TIKTOK_REDIRECT_URI,
  TIKTOK_AUTH_BASE,
  TIKTOK_API_BASE,
  generateSign,
} from './_lib/tiktok.js';
import { supabaseAdmin } from './_lib/supabaseAdmin.js';
import { withCors } from './_lib/cors.js';
import { syncTikTokShopOrders, getTikTokStoresToSync, SYNC_TIME_BUDGET_MS } from './_lib/tiktokSync.js';
import {
  TikTokStepError,
  packTikTokOrder,
  fetchTikTokLabels,
  getTikTokCancelOptions,
  decideTikTokBuyerCancel,
} from './_lib/tiktokFulfil.js';
import { handleTikTokWebhook } from './_lib/tiktokWebhook.js';
import { sendTestPush } from './_lib/pushNotify.js';
import { handleGetToken, handleBuyerOrders } from './_lib/buyerdesk.js';
import { mergePdfBuffers } from './_lib/awbMerge.js';
import { loadPromotions, shopeeDiscountItems, PROMOTION_STATUSES } from './_lib/promotions.js';
import {
  editShopeeDiscount,
  duplicateShopeeDiscount,
  removeShopeeDiscount,
  shopeeVoucherForEdit,
  editShopeeVoucher,
  duplicateShopeeVoucher,
  removeShopeeVoucher,
  editShopeeBundle,
  duplicateShopeeBundle,
  editShopeeAddOn,
  duplicateShopeeAddOn,
  removeShopeeDeal,
  ordersUsingPromotion,
} from './_lib/promotionActions.js';
import { dealDetail } from './_lib/promotionDeals.js';
import { loadCatalog } from './_lib/listingCatalog.js';
import { prepareListing, checkListing, lazadaSaleProps } from './_lib/listingUpload.js';
import {
  productDetail,
  updateProduct,
  suggestFor,
  createProduct,
  categoryFieldsFor,
  searchCategories,
  uploadPhoto,
} from './_lib/productManager.js';
import {
  isBigSellerStore,
  handleBigSellerIngest,
  handleBigSellerAwb,
  fetchBigSellerLabels,
} from './_lib/bigseller.js';

// Combines what used to be api/tiktok/auth.js and api/tiktok/callback.js into
// one Vercel function (dispatched on ?action=) to stay under the Hobby plan's
// 12-function cap. ?action=auth now also requires an authenticated session
// and carries that user's id through the OAuth round trip (see
// signOAuthUser below) — the ?action=auth response is JSON, not a redirect,
// so the frontend calling it needs to fetch() with an Authorization header
// and then do window.location.href = data.authUrl itself.
// ?action=sync exposes tiktokSync.js's order sync the same way — kept behind
// this existing function rather than a new one (api/shopee/sync.js mirrors
// this same "sync logic lives in _lib, function just dispatches" shape).
// ?action=pack (and the other fulfilment actions) dispatch the same way into
// _lib/tiktokFulfil.js — no new functions, the project is at the cap.
export const config = { maxDuration: 60 };

const corsHandler = withCors(handler);

// ?action=get_token / buyer_orders are server-to-server too (Buyerdesk -> us).
// ?action=webhook is server-to-server (TikTok -> us): it must read the raw
// request stream before anything else, and needs no CORS, so it is dispatched
// BEFORE the CORS wrapper.
export default function entry(req, res) {
  if (req.query?.action === 'webhook') return handleTikTokWebhook(req, res);
  // Buyerdesk server-to-server actions: shared-secret auth, no CORS headers.
  if (req.query?.action === 'get_token') return handleGetToken(req, res);
  if (req.query?.action === 'buyer_orders') return handleBuyerOrders(req, res);
  return corsHandler(req, res);
}

function handler(req, res) {
  const { action } = req.query;

  if (action === 'auth') return handleAuth(req, res);
  if (action === 'callback') return handleCallback(req, res);
  if (action === 'sync') return handleSync(req, res);
  if (action === 'pack') return handlePack(req, res);
  if (action === 'print-awb') return handlePrintAwb(req, res);
  if (action === 'cancel-options') return handleCancelOptions(req, res);
  if (action === 'buyer-cancel') return handleBuyerCancel(req, res);
  // BigSeller extension (stores.ingest_source = 'bigseller'): own secret, not a user session.
  if (action === 'bigseller-ingest') return handleBigSellerIngest(req, res);
  if (action === 'bigseller-awb') return handleBigSellerAwb(req, res);
  // Not TikTok-specific: Settings' "Send test notification" button. Lives here
  // only because of the Hobby plan's 12-function cap (see api/website.js).
  if (action === 'test-push') return handleTestPush(req, res);
  // Not TikTok-specific either: the Discounts & vouchers page (all platforms,
  // read-only). Same 12-function-cap reason.
  if (action === 'promotions') return handlePromotions(req, res);
  // Not TikTok-specific: the Listing check page reads one store's catalogue
  // (any platform, read-only). Same 12-function-cap reason.
  if (action === 'listings') return handleListings(req, res);

  return res.status(400).json({
    error: 'Unknown or missing action. Use ?action=auth, callback, sync, pack, print-awb, cancel-options, buyer-cancel, bigseller-ingest, bigseller-awb, test-push, promotions, listings or webhook',
  });
}

/* ------------------------------ Fulfilment ------------------------------ */

/**
 * Shared front half of every fulfilment action: POST only, a verified
 * Supabase session, and a store_id that is a TikTok store owned by that user.
 * Writes the error response itself and returns null on any failure.
 */
async function authorizeTikTokStore(req, res, label, { allowBigSeller = false } = {}) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ success: false, error: 'Method not allowed' });
    return null;
  }

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) {
    res.status(401).json({ success: false, error: 'Unauthorized' });
    return null;
  }

  const {
    data: { user },
    error: authError,
  } = await supabaseAdmin.auth.getUser(token);
  if (authError || !user) {
    console.error(`[tiktok/${label}] auth verification failed`, authError);
    res.status(401).json({ success: false, error: 'Unauthorized' });
    return null;
  }

  const { store_id } = req.body ?? {};
  if (!store_id) {
    res.status(400).json({ success: false, error: 'store_id is required' });
    return null;
  }

  const { data: store, error: storeError } = await supabaseAdmin
    .from('stores')
    .select('*')
    .eq('id', store_id)
    .eq('platform', 'tiktok')
    .maybeSingle();

  if (storeError) {
    console.error(`[tiktok/${label}] failed to load store`, storeError);
    res.status(500).json({ success: false, error: 'Failed to load store from Supabase' });
    return null;
  }
  if (!store) {
    res.status(404).json({ success: false, error: 'No matching TikTok store found' });
    return null;
  }
  if (store.user_id !== user.id) {
    res.status(403).json({ success: false, error: 'Forbidden' });
    return null;
  }
  // BigSeller-fed stores are read-only here: the shop isn't authorised with
  // TikTok, so there is nothing to call — Pack / cancel happen in BigSeller.
  // Enforced server-side, not just by hiding the buttons.
  if (isBigSellerStore(store) && !allowBigSeller) {
    res.status(403).json({
      success: false,
      error: 'This store is read-only (synced from BigSeller). Do this in BigSeller.',
    });
    return null;
  }

  return { user, store };
}

// Same failure body shape as api/lazada.js and api/shopee/order-action.js, so
// the Orders page's error handling reads every platform alike.
// tiktok_response carries TikTok's full payload for the console.
function sendFulfilError(res, err, extra = {}) {
  const step = err instanceof TikTokStepError ? err.step : 'unknown';
  if (!(err instanceof TikTokStepError)) console.error(err);
  return res.status(502).json({
    success: false,
    step,
    error: err.message,
    tiktok_response: err instanceof TikTokStepError ? err.tiktokResponse : null,
    ...extra,
  });
}

// One request's ceiling: 50 single-package orders is 50 label calls +
// downloads, 3 at a time — inside the 60s function limit with the 45s
// deadline below as the backstop.
const MAX_PRINT_ORDERS = 50;

/**
 * Labels for one TikTok store's orders, in the SAME two response shapes as
 * api/shopee/print-awb.js and api/lazada.js, so the client's delivery code
 * (deliverPdf, downloadAwbResponse, confirm-awb-printed) handles every
 * platform alike:
 *   - one clean order -> inline application/pdf
 *   - anything else   -> JSON { success, printed_order_sn_list, pdf_base64, failed, skipped_orders }
 * Nothing is marked printed here — see api/shopee/confirm-awb-printed.js.
 */
async function handlePrintAwb(req, res) {
  const auth = await authorizeTikTokStore(req, res, 'print-awb', { allowBigSeller: true });
  if (!auth) return;

  const { order_sn_list } = req.body ?? {};
  if (!Array.isArray(order_sn_list) || order_sn_list.length === 0) {
    return res.status(400).json({ success: false, error: 'order_sn_list must be a non-empty array' });
  }
  if (order_sn_list.length > MAX_PRINT_ORDERS) {
    return res
      .status(400)
      .json({ success: false, error: `At most ${MAX_PRINT_ORDERS} orders per print — select fewer and print again` });
  }

  try {
    // BigSeller stores serve the label the extension stored; others fetch live.
    const fetchLabels = isBigSellerStore(auth.store) ? fetchBigSellerLabels : fetchTikTokLabels;
    const { pdfs, printedOrderSns, failed, skipped } = await fetchLabels(auth.store, order_sn_list, {
      deadline: Date.now() + 45_000,
    });

    const merged = pdfs.length > 0 ? await mergePdfBuffers(pdfs) : null;
    if (!merged || printedOrderSns.length === 0) {
      return res.status(422).json({
        success: false,
        step: 'get_label',
        error:
          [...failed, ...skipped].length === 1
            ? [...failed, ...skipped][0].reason
            : 'No TikTok label could be produced for these orders.',
        failed,
        skipped_orders: skipped,
      });
    }

    if (order_sn_list.length === 1 && failed.length === 0 && skipped.length === 0) {
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="awb-${printedOrderSns[0]}.pdf"`);
      return res.status(200).send(merged);
    }

    return res.status(200).json({
      success: true,
      printed_order_sn_list: printedOrderSns,
      pdf_base64: merged.toString('base64'),
      failed,
      skipped_orders: skipped,
    });
  } catch (err) {
    return sendFulfilError(res, err, { action: 'print-awb' });
  }
}

// Read-only: whether Approve/Reject are allowed right now and the reject
// reasons TikTok currently accepts, for the Orders page's reject picker.
async function handleCancelOptions(req, res) {
  const auth = await authorizeTikTokStore(req, res, 'cancel-options');
  if (!auth) return;

  const { order_sn } = req.body ?? {};
  if (!order_sn) return res.status(400).json({ success: false, error: 'order_sn is required' });

  try {
    const options = await getTikTokCancelOptions(auth.store, order_sn);
    return res.status(200).json({ success: true, order_sn, ...options });
  } catch (err) {
    return sendFulfilError(res, err, { action: 'cancel-options', order_sn });
  }
}

// Seller-facing wording for the order's state after a decision.
function describeAfterDecision(result) {
  if (result.cancelState === 'accepted_pending') return 'TikTok is finishing the cancellation';
  return `the order is now ${result.orderStatus ?? 'updated'}`;
}

async function handleBuyerCancel(req, res) {
  const auth = await authorizeTikTokStore(req, res, 'buyer-cancel');
  if (!auth) return;

  const { order_sn, decision, reject_reason, comment } = req.body ?? {};
  if (!order_sn) return res.status(400).json({ success: false, error: 'order_sn is required' });
  if (decision !== 'accept' && decision !== 'reject') {
    return res.status(400).json({ success: false, error: 'decision must be accept or reject' });
  }
  if (decision === 'reject' && !reject_reason) {
    return res.status(400).json({ success: false, error: 'reject_reason is required to reject' });
  }

  try {
    const result = await decideTikTokBuyerCancel(auth.store, order_sn, decision, {
      rejectReason: reject_reason,
      comment,
    });
    const state = describeAfterDecision(result);
    const message = result.alreadyResolved
      ? `This cancellation was already resolved — ${state}.`
      : decision === 'accept'
        ? `Cancellation approved — ${state}.`
        : `Cancellation rejected — ${state}.`;
    return res.status(200).json({
      success: true,
      action: decision,
      order_sn,
      order_status: result.orderStatus,
      cancel_state: result.cancelState,
      already_resolved: result.alreadyResolved,
      message,
    });
  } catch (err) {
    return sendFulfilError(res, err, { action: decision, order_sn });
  }
}

async function handlePack(req, res) {
  const auth = await authorizeTikTokStore(req, res, 'pack');
  if (!auth) return;

  const { order_sn } = req.body ?? {};
  if (!order_sn) return res.status(400).json({ success: false, error: 'order_sn is required' });

  try {
    const result = await packTikTokOrder(auth.store, order_sn);
    return res.status(200).json({ success: true, action: 'pack', order_sn, ...result });
  } catch (err) {
    return sendFulfilError(res, err, { action: 'pack', order_sn });
  }
}

async function handleSync(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ success: false, error: 'Unauthorized' });

  const {
    data: { user },
    error: authError,
  } = await supabaseAdmin.auth.getUser(token);

  if (authError || !user) {
    console.error('[tiktok/sync] auth verification failed', authError);
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }

  const { store_id, days: daysRaw } = req.body ?? {};
  const days = Number.isFinite(Number(daysRaw)) && Number(daysRaw) > 0 ? Number(daysRaw) : undefined;

  if (store_id) {
    const { data: requestedStore, error: storeLookupError } = await supabaseAdmin
      .from('stores')
      .select('*')
      .eq('id', store_id)
      .eq('platform', 'tiktok')
      .maybeSingle();

    if (storeLookupError) {
      console.error('[tiktok/sync] failed to load store', storeLookupError);
      return res.status(500).json({ success: false, error: 'Failed to load store from Supabase' });
    }
    if (!requestedStore) {
      return res.status(404).json({ success: false, error: 'No matching TikTok store found' });
    }
    if (requestedStore.user_id !== user.id) {
      return res.status(403).json({ success: false, error: 'Forbidden' });
    }
  }

  const { data: stores, error: storesError } = await getTikTokStoresToSync({ userId: user.id, storeId: store_id });

  if (storesError) {
    console.error('[tiktok/sync] failed to load stores', storesError);
    return res.status(500).json({ success: false, error: 'Failed to load stores from Supabase' });
  }

  if (!stores || stores.length === 0) {
    return res.status(404).json({ success: false, error: 'No matching TikTok store found' });
  }

  const results = [];
  const errors = [];
  // Shared across every store synced in this request, same convention as
  // api/shopee/sync.js — N stores in one call still respect one 60s wall.
  const deadline = Date.now() + SYNC_TIME_BUDGET_MS;

  for (const store of stores) {
    try {
      console.log('[tiktok/sync] syncing store', store.id, store.shop_id);
      const result = await syncTikTokShopOrders(store, { days, deadline });
      results.push(result);
    } catch (err) {
      // syncTikTokShopOrders already records this in sync_logs itself (a
      // started-but-uncompleted row if it was killed by a hard timeout, or an
      // explicit 'error' row otherwise) — this catch only needs to keep the
      // per-store loop going and surface the failure in the HTTP response.
      console.error('[tiktok/sync] sync failed for store', store.id, err);
      errors.push({ storeId: store.id, error: err.message });
    }
  }

  const allOrders = results.flatMap((r) => r.orders);
  const hasMore = results.some((r) => r.hasMore);

  if (errors.length > 0 && results.length === 0) {
    return res.status(502).json({ success: false, errors });
  }

  return res.status(200).json({
    success: true,
    synced: allOrders.length,
    hasMore,
    orders: allOrders,
    errors: errors.length > 0 ? errors : undefined,
  });
}

// HMACs a user id together with the CSRF state value using the (already
// process.env-sourced) service role key as the signing secret. This is what
// lets ?action=callback trust a user id that arrived via an ordinary,
// unsigned browser cookie: a client can edit their own cookie jar freely,
// but can't produce a signature without the service role key, which never
// reaches the browser. Binding the state value into the signature also means
// a captured cookie can't be replayed against a different auth attempt.
function signOAuthUser(userId, state) {
  return crypto
    .createHmac('sha256', process.env.SUPABASE_SERVICE_ROLE_KEY || '')
    .update(`${userId}:${state}`)
    .digest('hex');
}

async function handleAuth(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // api/shopee/oauth.js's ?action=auth has no session check at all (it
  // hardcodes a single user_id downstream) — there's no existing mechanism to
  // mirror for "require an authenticated session". This instead reuses the
  // Bearer-token verification convention every OTHER authenticated endpoint
  // in this app already uses (see api/shopee/sync.js), which is only
  // possible because the caller reaches this via fetch(), not a raw
  // top-level navigation — see the JSON response note below.
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;

  if (!token) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const {
    data: { user },
    error: authError,
  } = await supabaseAdmin.auth.getUser(token);

  if (authError || !user) {
    console.error('[tiktok/auth] session verification failed', authError);
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const state = crypto.randomBytes(16).toString('hex');
  const userSig = signOAuthUser(user.id, state);

  // Two httpOnly cookies, both 10-minute-lived (long enough for the TikTok
  // consent screen, no longer): tiktok_oauth_state is the existing CSRF
  // nonce; tiktok_oauth_user carries the VERIFIED user id through the
  // redirect to TikTok and back, since that round trip can't carry an
  // Authorization header the way this request could.
  res.setHeader('Set-Cookie', [
    `tiktok_oauth_state=${state}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
    `tiktok_oauth_user=${user.id}:${userSig}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
  ]);

  const authUrl =
    `${TIKTOK_AUTH_BASE}/api/v2/authorization?app_key=${encodeURIComponent(TIKTOK_APP_KEY)}` +
    `&state=${state}&redirect_uri=${encodeURIComponent(TIKTOK_REDIRECT_URI)}`;

  // JSON, not a redirect — mirrors api/shopee/oauth.js's ?action=auth shape
  // ({ authUrl }, with the frontend doing window.location.href itself).
  // Required here (this previously did a raw 302) because verifying the
  // session above needs a fetch() call with an Authorization header, which a
  // top-level navigation can't send.
  return res.status(200).json({ authUrl });
}

function parseCookie(header, name) {
  if (!header) return null;
  const match = header.split(';').map((p) => p.trim()).find((p) => p.startsWith(`${name}=`));
  return match ? match.slice(name.length + 1) : null;
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Prefers whatever shop-type/environment signal the authorized-shops response
// itself carries — checked across a few plausibly-named fields since TikTok's
// exact field name for this isn't confirmed against a live response (same
// defensive ?? chaining as shop.id/shop.name/shop.cipher above). Falls back to
// the documented SANDBOX_ name prefix only when none of those fields say
// anything sandbox-shaped. Returns which field decided it, so the raw log
// line below makes the detection method verifiable rather than a black box.
function detectIsSandbox(shop, shopName) {
  const candidateFields = ['seller_type', 'shop_type', 'type', 'code'];

  for (const field of candidateFields) {
    const value = shop[field];
    if (typeof value === 'string' && value.toUpperCase().includes('SANDBOX')) {
      return { isSandbox: true, source: `shop.${field}="${value}"` };
    }
  }

  const isSandboxByName = typeof shopName === 'string' && shopName.toUpperCase().startsWith('SANDBOX_');
  return {
    isSandbox: isSandboxByName,
    source: isSandboxByName
      ? `shop.name prefix ("${shopName}" starts with SANDBOX_)`
      : `no sandbox signal found (checked ${candidateFields.map((f) => `shop.${f}`).join(', ')}, and name prefix)`,
  };
}

async function handleCallback(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { code, auth_code, state } = req.query;
  const authCode = code || auth_code;

  const cookieState = parseCookie(req.headers.cookie, 'tiktok_oauth_state');
  const stateOk = Boolean(state) && Boolean(cookieState) && state === cookieState;

  // Only trust the user cookie once the CSRF state itself checks out — the
  // signature is verified against THIS state value, so there's nothing to
  // gain by checking it earlier.
  let userId = null;
  if (stateOk) {
    const cookieUser = parseCookie(req.headers.cookie, 'tiktok_oauth_user');
    if (cookieUser) {
      const separatorIndex = cookieUser.indexOf(':');
      const candidateUserId = separatorIndex === -1 ? null : cookieUser.slice(0, separatorIndex);
      const candidateSig = separatorIndex === -1 ? null : cookieUser.slice(separatorIndex + 1);
      if (candidateUserId && candidateSig && signOAuthUser(candidateUserId, state) === candidateSig) {
        userId = candidateUserId;
      }
    }
  }
  const sessionOk = Boolean(userId);

  const result = {
    stateOk,
    sessionOk,
    tokenExchange: { ok: false, raw: null },
    authorizedShops: { ok: false, raw: null },
    dbUpsert: { ok: false, raw: null },
    storeMirror: { ok: false, raw: null },
    shop_id: null,
    shop_name: null,
    hasShopCipher: false,
    accessTokenExpiresAt: null,
    refreshTokenExpiresAt: null,
    store_id: null,
    isSandbox: null,
    sandboxSource: null,
  };

  if (!authCode) {
    return res.status(200).send(renderDebugPage(result, 'Missing code/auth_code in query string'));
  }

  if (!stateOk) {
    console.log('[tiktok/callback] state mismatch', { received: state, expected: cookieState });
    return res.status(200).send(renderDebugPage(result, 'CSRF state mismatch — aborting before token exchange'));
  }

  if (!sessionOk) {
    console.log('[tiktok/callback] missing or invalid session cookie — aborting before token exchange');
    return res
      .status(200)
      .send(renderDebugPage(result, 'Missing or invalid session — reconnect from Settings while logged in'));
  }

  // 1. Exchange the auth code for tokens.
  let accessToken;
  let refreshToken;
  let accessTokenExpireIn;
  let refreshTokenExpireIn;
  try {
    const tokenUrl =
      `${TIKTOK_AUTH_BASE}/api/v2/token/get?app_key=${encodeURIComponent(TIKTOK_APP_KEY)}` +
      `&app_secret=${encodeURIComponent(TIKTOK_APP_SECRET)}` +
      `&auth_code=${encodeURIComponent(authCode)}&grant_type=authorized_code`;

    const tokenResponse = await fetch(tokenUrl);
    const tokenBody = await tokenResponse.json();
    console.log('[tiktok/callback] token/get raw response:', JSON.stringify(tokenBody));

    result.tokenExchange.raw = tokenBody;

    // TikTok returns errors inside HTTP 200s, so `code` in the body is the
    // real signal — not tokenResponse.ok.
    if (!tokenResponse.ok || tokenBody.code !== 0) {
      return res.status(200).send(renderDebugPage(result, 'Token exchange failed'));
    }

    const data = tokenBody.data || {};
    accessToken = data.access_token;
    refreshToken = data.refresh_token;
    accessTokenExpireIn = data.access_token_expire_in;
    refreshTokenExpireIn = data.refresh_token_expire_in;
    console.log(
      '[tiktok/callback] raw expire_in values — access_token_expire_in:',
      accessTokenExpireIn,
      'refresh_token_expire_in:',
      refreshTokenExpireIn
    );
    result.tokenExchange.ok = true;
  } catch (err) {
    console.log('[tiktok/callback] token/get threw:', err);
    result.tokenExchange.raw = { error: String(err) };
    return res.status(200).send(renderDebugPage(result, 'Token exchange request threw an exception'));
  }

  // TikTok's token/get returns these as absolute Unix timestamps (seconds),
  // not durations — despite the `_expire_in` naming. Do not add to Date.now().
  result.accessTokenExpiresAt = new Date(accessTokenExpireIn * 1000).toISOString();
  result.refreshTokenExpiresAt = new Date(refreshTokenExpireIn * 1000).toISOString();

  // Sanity check: a correctly-interpreted access token expiry should land
  // within the next few days, never in the past. A value outside that range
  // means TikTok's response format changed (e.g. back to a real duration).
  const accessExpiryMs = accessTokenExpireIn * 1000;
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  if (accessExpiryMs < Date.now() || accessExpiryMs > Date.now() + sevenDaysMs) {
    console.warn(
      '[tiktok/callback] access token expiry outside expected range — raw access_token_expire_in:',
      accessTokenExpireIn,
      'resolved to:',
      result.accessTokenExpiresAt
    );
  }

  // 2. Look up the authorized shop(s) — shop_cipher is required on nearly
  // every subsequent TikTok Shop business API call, so it must be captured now.
  let shopId;
  let shopName;
  let shopCipher;
  let isSandbox;
  try {
    const path = '/authorization/202309/shops';
    const timestamp = Math.floor(Date.now() / 1000);
    const signParams = { app_key: TIKTOK_APP_KEY, timestamp };
    const sign = generateSign(path, signParams);

    const shopsUrl =
      `${TIKTOK_API_BASE}${path}?app_key=${encodeURIComponent(TIKTOK_APP_KEY)}` +
      `&timestamp=${timestamp}&sign=${sign}`;

    const shopsResponse = await fetch(shopsUrl, {
      headers: {
        'content-type': 'application/json',
        'x-tts-access-token': accessToken,
      },
    });
    const shopsBody = await shopsResponse.json();
    console.log('[tiktok/callback] authorized-shops raw response:', JSON.stringify(shopsBody));

    result.authorizedShops.raw = shopsBody;

    if (!shopsResponse.ok || shopsBody.code !== 0) {
      return res.status(200).send(renderDebugPage(result, 'Authorized-shops lookup failed'));
    }

    const shop = (shopsBody.data && shopsBody.data.shops && shopsBody.data.shops[0]) || {};
    shopId = shop.id ?? shop.shop_id;
    shopName = shop.name ?? shop.shop_name;
    shopCipher = shop.cipher ?? shop.shop_cipher;

    const sandboxDetection = detectIsSandbox(shop, shopName);
    isSandbox = sandboxDetection.isSandbox;
    console.log(
      `[tiktok/callback] sandbox detection: isSandbox=${isSandbox}, decided by ${sandboxDetection.source}`
    );

    result.authorizedShops.ok = true;
    result.shop_id = shopId;
    result.shop_name = shopName;
    result.hasShopCipher = shopCipher != null;
    result.isSandbox = isSandbox;
    result.sandboxSource = sandboxDetection.source;

    if (!shopId || !shopCipher) {
      return res.status(200).send(renderDebugPage(result, 'Authorized-shops response missing shop_id or shop_cipher'));
    }
  } catch (err) {
    console.log('[tiktok/callback] authorized-shops threw:', err);
    result.authorizedShops.raw = { error: String(err) };
    return res.status(200).send(renderDebugPage(result, 'Authorized-shops request threw an exception'));
  }

  // 3. Persist credentials. tiktok_shops is the sole source of truth for
  // TikTok tokens — the stores mirror below never gets access_token/
  // refresh_token written to it.
  try {
    const { error: dbError } = await supabaseAdmin.from('tiktok_shops').upsert(
      {
        shop_id: String(shopId),
        shop_name: shopName,
        shop_cipher: shopCipher,
        access_token: accessToken,
        refresh_token: refreshToken,
        access_token_expires_at: result.accessTokenExpiresAt,
        refresh_token_expires_at: result.refreshTokenExpiresAt,
        is_sandbox: isSandbox,
        user_id: userId,
      },
      { onConflict: 'shop_id' }
    );

    if (dbError) {
      console.log('[tiktok/callback] supabase upsert error:', JSON.stringify(dbError));
      result.dbUpsert.raw = dbError;
      return res.status(200).send(renderDebugPage(result, 'Supabase upsert failed'));
    }

    result.dbUpsert.ok = true;
  } catch (err) {
    console.log('[tiktok/callback] supabase upsert threw:', err);
    result.dbUpsert.raw = { error: String(err) };
    return res.status(200).send(renderDebugPage(result, 'Supabase upsert threw an exception'));
  }

  // 4. Mirror into `stores` — identity/ownership only, never credentials — so
  // orders/sync_logs (FK'd to stores(id)) and the per-store ownership checks
  // every Shopee endpoint already does against `stores.user_id` work for a
  // TikTok shop with no code changes elsewhere. Then link tiktok_shops back
  // to the mirror row via store_id.
  try {
    const { data: storeRow, error: storeError } = await supabaseAdmin
      .from('stores')
      .upsert(
        {
          user_id: userId,
          platform: 'tiktok',
          shop_id: String(shopId),
          shop_name: shopName,
          is_active: true,
        },
        { onConflict: 'user_id,platform,shop_id' }
      )
      .select('id')
      .single();

    if (storeError) {
      console.log('[tiktok/callback] stores mirror upsert error:', JSON.stringify(storeError));
      result.storeMirror.raw = storeError;
      return res.status(200).send(renderDebugPage(result, 'Stores mirror upsert failed'));
    }

    result.store_id = storeRow.id;

    const { error: linkError } = await supabaseAdmin
      .from('tiktok_shops')
      .update({ store_id: storeRow.id })
      .eq('shop_id', String(shopId));

    if (linkError) {
      console.log('[tiktok/callback] tiktok_shops.store_id link error:', JSON.stringify(linkError));
      result.storeMirror.raw = linkError;
      return res.status(200).send(renderDebugPage(result, 'Failed to link tiktok_shops.store_id'));
    }

    result.storeMirror.ok = true;
  } catch (err) {
    console.log('[tiktok/callback] stores mirror threw:', err);
    result.storeMirror.raw = { error: String(err) };
    return res.status(200).send(renderDebugPage(result, 'Stores mirror threw an exception'));
  }

  return res.status(200).send(renderDebugPage(result, null));
}

function renderDebugPage(result, fatalError) {
  const rows = [
    ['CSRF state check', result.stateOk],
    ['Session verified', result.sessionOk],
    ['Token exchange succeeded', result.tokenExchange.ok],
    ['Authorized-shops lookup succeeded', result.authorizedShops.ok],
    ['tiktok_shops upsert succeeded', result.dbUpsert.ok],
    ['stores mirror written', result.storeMirror.ok],
  ];

  const failedRaw = [
    ['tokenExchange', result.tokenExchange],
    ['authorizedShops', result.authorizedShops],
    ['dbUpsert', result.dbUpsert],
    ['storeMirror', result.storeMirror],
  ].filter(([, step]) => !step.ok && step.raw != null);

  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>TikTok Shop OAuth Debug</title>
<style>
  body { font-family: monospace; padding: 24px; background: #111; color: #eee; }
  table { border-collapse: collapse; margin-bottom: 24px; }
  td, th { border: 1px solid #444; padding: 6px 12px; text-align: left; }
  .ok { color: #4caf50; }
  .fail { color: #f44336; }
  pre { background: #1c1c1c; padding: 12px; overflow-x: auto; border: 1px solid #444; }
  h2 { margin-top: 32px; }
</style>
</head>
<body>
<h1>TikTok Shop OAuth — Debug</h1>
${fatalError ? `<p class="fail"><strong>${esc(fatalError)}</strong></p>` : '<p class="ok"><strong>All steps completed successfully.</strong></p>'}
<table>
<tr><th>Step</th><th>Status</th></tr>
${rows.map(([label, ok]) => `<tr><td>${esc(label)}</td><td class="${ok ? 'ok' : 'fail'}">${ok ? 'OK' : 'FAILED'}</td></tr>`).join('\n')}
</table>
<table>
<tr><th>Field</th><th>Value</th></tr>
<tr><td>shop_id</td><td>${esc(result.shop_id)}</td></tr>
<tr><td>shop_name</td><td>${esc(result.shop_name)}</td></tr>
<tr><td>shop_cipher present</td><td class="${result.hasShopCipher ? 'ok' : 'fail'}">${result.hasShopCipher}</td></tr>
<tr><td>access_token_expires_at</td><td>${esc(result.accessTokenExpiresAt)}</td></tr>
<tr><td>refresh_token_expires_at</td><td>${esc(result.refreshTokenExpiresAt)}</td></tr>
<tr><td>is_sandbox</td><td>${esc(result.isSandbox)}</td></tr>
<tr><td>is_sandbox decided by</td><td>${esc(result.sandboxSource)}</td></tr>
<tr><td>stores.id (mirror row)</td><td>${esc(result.store_id)}</td></tr>
</table>
${failedRaw.map(([name, step]) => `<h2>Raw response — ${esc(name)}</h2><pre>${esc(JSON.stringify(step.raw, null, 2))}</pre>`).join('\n')}
</body>
</html>`;
}

// POST /api/tiktok?action=test-push  { endpoint? }
// Sends a test notification to every device of the signed-in user and returns
// each device's result; `endpoint` marks which one is the caller's device.
async function handleTestPush(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ success: false, error: 'Unauthorized' });

  const {
    data: { user },
    error: authError,
  } = await supabaseAdmin.auth.getUser(token);
  if (authError || !user) {
    console.error('[test-push] auth verification failed', authError);
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }

  const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint : null;
  const result = await sendTestPush(user.id, endpoint);
  if (!result.ok) return res.status(500).json({ success: false, error: result.error, devices: [] });
  return res.status(200).json({ success: true, devices: result.devices });
}

// POST /api/tiktok?action=promotions
//   { status, kind? }                 -> every store's discounts and/or vouchers
//   { store_id, discount_id }         -> the products in one Shopee discount
//   { op, store_id, ... }             -> one action on one store, see PROMOTION_OPS
// Ownership: every op loads the store by id AND the signed-in user's id.
// Writes (edit / duplicate / delete) are Shopee only; see
// api/_lib/promotionActions.js.
const PROMOTION_OPS = {
  voucher_detail: { shopeeOnly: true, run: (store, b) => shopeeVoucherForEdit(store, String(b.voucher_id)) },
  edit_discount: { shopeeOnly: true, run: (store, b) => editShopeeDiscount(store, b.form ?? {}) },
  duplicate_discount: { shopeeOnly: true, run: (store, b) => duplicateShopeeDiscount(store, b.form ?? {}) },
  delete_discount: { shopeeOnly: true, run: (store, b) => removeShopeeDiscount(store, b.form ?? {}) },
  edit_voucher: { shopeeOnly: true, run: (store, b) => editShopeeVoucher(store, b.form ?? {}) },
  duplicate_voucher: { shopeeOnly: true, run: (store, b) => duplicateShopeeVoucher(store, b.form ?? {}) },
  delete_voucher: { shopeeOnly: true, run: (store, b) => removeShopeeVoucher(store, b.form ?? {}) },
  deal_detail: { shopeeOnly: true, run: (store, b) => dealDetail(store, b.deal_kind, b.deal_id) },
  edit_bundle: { shopeeOnly: true, run: (store, b) => editShopeeBundle(store, b.form ?? {}) },
  duplicate_bundle: { shopeeOnly: true, run: (store, b) => duplicateShopeeBundle(store, b.form ?? {}) },
  edit_addon: { shopeeOnly: true, run: (store, b) => editShopeeAddOn(store, b.form ?? {}) },
  duplicate_addon: { shopeeOnly: true, run: (store, b) => duplicateShopeeAddOn(store, b.form ?? {}) },
  delete_deal: { shopeeOnly: true, run: (store, b) => removeShopeeDeal(store, b.form ?? {}) },
  orders: { shopeeOnly: false, run: (store, b) => ordersUsingPromotion(store, b.promo ?? {}) },
};

async function handlePromotions(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ success: false, error: 'Unauthorized' });

  const {
    data: { user },
    error: authError,
  } = await supabaseAdmin.auth.getUser(token);
  if (authError || !user) {
    console.error('[promotions] auth verification failed', authError);
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }

  const { status: statusRaw, kind: kindRaw, store_id: storeId, discount_id: discountId, op } = req.body ?? {};

  try {
    if (op) {
      const handler = PROMOTION_OPS[op];
      if (!handler) return res.status(400).json({ success: false, error: `Unknown op "${op}"` });
      const { data: store, error } = await supabaseAdmin
        .from('stores')
        .select('*')
        .eq('id', storeId ?? '')
        .eq('user_id', user.id)
        .maybeSingle();
      if (error) throw new Error(`Failed to load store: ${error.message}`);
      if (!store) return res.status(404).json({ success: false, error: 'No matching store found' });
      if (handler.shopeeOnly && store.platform !== 'shopee') {
        return res.status(400).json({ success: false, error: 'This action is only available for Shopee stores' });
      }
      try {
        const result = await handler.run(store, req.body);
        return res.status(200).json({ success: true, ...result });
      } catch (err) {
        // A refusal from Shopee or a bad form value is the seller's to fix,
        // so it goes back as a 400 with the message as given.
        if (err.badInput || err.shopeeRejected) {
          return res.status(400).json({ success: false, error: err.message });
        }
        throw err;
      }
    }

    if (discountId) {
      const { data: store, error } = await supabaseAdmin
        .from('stores')
        .select('*')
        .eq('id', storeId ?? '')
        .eq('user_id', user.id)
        .eq('platform', 'shopee')
        .maybeSingle();
      if (error) throw new Error(`Failed to load store: ${error.message}`);
      if (!store) return res.status(404).json({ success: false, error: 'No matching Shopee store found' });
      const items = await shopeeDiscountItems(store, String(discountId));
      return res.status(200).json({ success: true, items });
    }

    const status = PROMOTION_STATUSES.includes(statusRaw) ? statusRaw : 'ongoing';
    const kind = ['discount', 'voucher'].includes(kindRaw) ? kindRaw : 'all';
    const stores = await loadPromotions(user.id, status, kind);
    return res.status(200).json({ success: true, status, stores, fetchedAt: new Date().toISOString() });
  } catch (err) {
    console.error('[promotions] failed', err);
    return res.status(500).json({ success: false, error: err?.message || 'Failed to load promotions' });
  }
}

// POST /api/tiktok?action=listings  { store_id }
// One store's whole product catalogue, read live from its platform, for the
// Listing check page (the comparison itself runs in the browser, see
// src/lib/listingCompare.js). Read only. The store is loaded by id AND the
// signed-in user's id.
async function handleListings(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ success: false, error: 'Unauthorized' });

  const {
    data: { user },
    error: authError,
  } = await supabaseAdmin.auth.getUser(token);
  if (authError || !user) {
    console.error('[listing-check] auth verification failed', authError);
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }

  const storeId = req.body?.store_id;
  const op = req.body?.op;
  const loadOwnStore = async (id) => {
    const { data, error } = await supabaseAdmin
      .from('stores')
      .select('*')
      .eq('id', id ?? '')
      .eq('user_id', user.id)
      .maybeSingle();
    if (error) throw new Error(`Failed to load store: ${error.message}`);
    return data;
  };
  try {
    const store = await loadOwnStore(storeId);
    if (!store) return res.status(404).json({ success: false, error: 'No matching store found' });

    // { op: 'prepare', store_id: target, master_store_id, item_id } -> a draft to check (reads only)
    if (op === 'prepare') {
      const master = await loadOwnStore(req.body?.master_store_id);
      if (!master) return res.status(404).json({ success: false, error: 'No matching Shopee store found' });
      const draft = await prepareListing(store, master, String(req.body?.item_id ?? ''));
      return res.status(200).json({ success: true, draft });
    }
    // { op: 'upload', store_id: target, draft } -> creates the listing (TikTok as a draft)
    if (op === 'upload') {
      const result = await createProduct(store, req.body?.draft);
      console.log(`[listing-upload] ${store.platform} ${store.id} created ${result.productId} from ${req.body?.draft?.itemId || 'a new product'}`);
      return res.status(200).json({ success: true, result });
    }
    // Products page. { op: 'detail', store_id, product_id } -> one product, live (reads only)
    if (op === 'detail') {
      const product = await productDetail(store, req.body?.product_id);
      return res.status(200).json({ success: true, product });
    }
    // { op: 'update', store_id, product_id, changes } -> changes that product on the shop
    if (op === 'update') {
      const results = await updateProduct(store, req.body?.product_id, req.body?.changes);
      console.log(`[products] ${store.platform} ${store.id} updated ${req.body?.product_id}: ${results.map((r) => `${r.part}=${r.ok ? 'ok' : 'failed'}`).join(' ')}`);
      return res.status(200).json({ success: true, results });
    }
    // { op: 'suggest', store_id: target, title } -> category + required fields for a new product (reads only)
    if (op === 'suggest') {
      const out = await suggestFor(store, String(req.body?.title ?? ''));
      return res.status(200).json({ success: true, ...out });
    }
    // { op: 'search_categories', store_id, query } -> Shopee categories by name (reads only)
    if (op === 'search_categories') {
      const categories = await searchCategories(store, req.body?.query);
      return res.status(200).json({ success: true, categories });
    }
    // { op: 'photo', store_id, data (base64), type } -> puts a phone photo on the platform's image host
    if (op === 'photo') {
      const out = await uploadPhoto(store, req.body?.data, req.body?.type);
      return res.status(200).json({ success: true, ...out });
    }
    // { op: 'check', store_id: target, draft } -> TikTok checks the listing; creates nothing
    if (op === 'check') {
      const result = await checkListing(store, req.body?.draft);
      return res.status(200).json({ success: true, result });
    }
    // { op: 'category_fields', store_id: target, category_id } -> Lazada's required fields for it (reads only)
    if (op === 'category_fields') {
      const required = await categoryFieldsFor(store, req.body?.category_id);
      const saleProps = store.platform === 'lazada' ? await lazadaSaleProps(store, req.body?.category_id).catch(() => []) : [];
      return res.status(200).json({ success: true, required, saleProps });
    }
    if (op) return res.status(400).json({ success: false, error: `Unknown op "${op}"` });

    const catalog = await loadCatalog(store, { withUnlisted: Boolean(req.body?.with_unlisted) });
    return res.status(200).json({
      success: true,
      storeId: store.id,
      shopName: store.shop_name,
      platform: store.platform,
      ...catalog,
      fetchedAt: new Date().toISOString(),
    });
  } catch (err) {
    if (err.badInput || err.platformRejected) return res.status(400).json({ success: false, error: err.message });
    console.error('[listing-check] failed', storeId, op, err);
    return res.status(500).json({ success: false, error: err?.message || 'Failed to read products' });
  }
}
