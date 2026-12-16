import { supabaseAdmin } from './supabaseAdmin.js';

// Per-user alert switches (public.notification_settings, set in Settings).
// No row means every alert is on with these defaults; keep them in step with
// the column defaults in supabase/store_alerts_migration.sql and
// src/lib/alertSettings.js.
export const DEFAULT_ALERT_SETTINGS = {
  new_orders: true,
  low_stock: true,
  low_stock_threshold: 5,
  morning_summary: true,
  morning_summary_hour: 8,
  returns: true,
  bad_reviews: true,
  bad_review_max_stars: 3,
  last_summary_date: null,
};

// Short cache: one cron run reads the same user's settings once per store, and
// a change in Settings must take effect on the next run (10 min apart).
const CACHE_MS = 20_000;
const cache = new Map();

/**
 * The user's alert settings, defaults filled in. Never throws: if the table
 * can't be read (e.g. migration not run yet), every alert stays on, which is
 * how the app behaved before the switches existed.
 */
export async function getAlertSettings(userId) {
  if (!userId) return { ...DEFAULT_ALERT_SETTINGS };
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

  let value = { ...DEFAULT_ALERT_SETTINGS };
  try {
    const { data, error } = await supabaseAdmin
      .from('notification_settings')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle();
    if (error) {
      console.warn('[alerts] could not read notification_settings, using defaults:', error.message);
    } else if (data) {
      value = { ...DEFAULT_ALERT_SETTINGS };
      for (const key of Object.keys(DEFAULT_ALERT_SETTINGS)) {
        if (data[key] !== null && data[key] !== undefined) value[key] = data[key];
      }
    }
  } catch (err) {
    console.warn('[alerts] notification_settings read threw, using defaults:', err?.message ?? err);
  }

  cache.set(userId, { at: Date.now(), value });
  return value;
}
