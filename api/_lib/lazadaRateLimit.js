// Retry-on-ApiCallLimit for Lazada Open Platform calls, shared by the order
// sync (lazadaSync.js) and the fulfilment actions (lazadaFulfil.js).
//
// Lazada answers an over-limit call with HTTP 200 and
//   { code: 'ApiCallLimit', message: 'Api access frequency exceeds the limit. this ban will last 1 seconds' }
// The limit is per app key, so every connected shop shares it. sync_logs had
// 281 of these between 2026-09-21 and 2026-12-05, always both shops failing
// on their very first orders/get in the same cron run.
//
// The gateway refuses the call before the API runs, so sending it again is
// safe even for writes (pack / rts / cancel decide) — and those are judged by
// their read-back regardless, never by the write response.
//
// Only ApiCallLimit is retried. Every other failure returns at once, exactly
// as before, for the caller's own checks to throw.

export const RATE_LIMIT_CODE = 'ApiCallLimit';
export const MAX_RATE_LIMIT_RETRIES = 2;
// A ban longer than this is not a burst to wait out inside one request: the
// call fails as it always did and the next run picks it up.
const MAX_WAIT_MS = 3000;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * How long to wait before retrying, from Lazada's "ban will last N seconds"
 * (1 s when it gives no number), plus 200-500 ms of jitter so shops banned in
 * the same instant don't retry in the same instant. null when the ban is too
 * long to wait out.
 */
export function rateLimitWaitMs(message, random = Math.random) {
  const match = /ban will last (\d+) seconds?/i.exec(String(message ?? ''));
  const banMs = match ? Number(match[1]) * 1000 : 1000;
  const wait = banMs + 200 + Math.floor(random() * 300);
  return wait > MAX_WAIT_MS ? null : wait;
}

/**
 * Runs `attempt` (which must sign afresh and send one call, resolving to an
 * object with the parsed `body`) and repeats it while Lazada answers
 * ApiCallLimit: at most MAX_RATE_LIMIT_RETRIES times, never past `deadline`.
 * Resolves to attempt's result plus `rateLimitRetries`. Throws only what
 * `attempt` throws.
 *
 * `stats.retries` (when given) is incremented per retry, so a whole sync run or
 * action can report how many it needed.
 */
export async function retryOnRateLimit(attempt, { label, deadline = Infinity, stats, sleep = defaultSleep } = {}) {
  let retries = 0;
  for (;;) {
    const result = await attempt();
    const body = result?.body;
    if (body?.code !== RATE_LIMIT_CODE) return { ...result, rateLimitRetries: retries };

    if (retries >= MAX_RATE_LIMIT_RETRIES) {
      console.warn(`[lazada] ${label} still rate-limited after ${retries} retries — giving up`);
      return { ...result, rateLimitRetries: retries };
    }
    const wait = rateLimitWaitMs(body.message);
    if (wait === null) {
      console.warn(`[lazada] ${label} rate-limited with a ban too long to wait out (${body.message}) — not retrying`);
      return { ...result, rateLimitRetries: retries };
    }
    if (Date.now() + wait >= deadline) {
      console.warn(`[lazada] ${label} rate-limited and a ${wait}ms wait would pass the time budget — not retrying`);
      return { ...result, rateLimitRetries: retries };
    }

    retries += 1;
    if (stats) stats.retries = (stats.retries ?? 0) + 1;
    console.warn(`[lazada] ${label} hit ApiCallLimit (${body.message}); retry ${retries}/${MAX_RATE_LIMIT_RETRIES} in ${wait}ms`);
    await sleep(wait);
  }
}

/** Suffix for a failure message when the rate limit is what finally failed. */
export function rateLimitFailureNote(body, rateLimitRetries) {
  return body?.code === RATE_LIMIT_CODE && rateLimitRetries > 0
    ? ` — still rate-limited after ${rateLimitRetries} ${rateLimitRetries === 1 ? 'retry' : 'retries'}`
    : '';
}

/** Suffix for a success summary: ", 1 rate-limit retry" or '' when none. */
export function rateLimitSuccessNote(stats) {
  const n = stats?.retries ?? 0;
  return n > 0 ? `, ${n} rate-limit ${n === 1 ? 'retry' : 'retries'}` : '';
}
