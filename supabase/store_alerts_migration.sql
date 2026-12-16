-- Store alerts (feature/161226_store_alerts): low stock, morning summary,
-- returns/refunds, bad reviews, and an on/off switch per alert type.
--
-- Run in the Supabase SQL editor of the PROD project (qwpcxgfrmihosliineoo)
-- BEFORE deploying the code. Idempotent: safe to re-run.

-- 1. One row of alert switches per user. No row = every alert on, defaults below
--    (api/_lib/alertSettings.js applies the same defaults).
create table if not exists public.notification_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  new_orders boolean not null default true,
  low_stock boolean not null default true,
  low_stock_threshold integer not null default 5 check (low_stock_threshold between 0 and 9999),
  morning_summary boolean not null default true,
  morning_summary_hour integer not null default 8 check (morning_summary_hour between 0 and 23),
  returns boolean not null default true,
  bad_reviews boolean not null default true,
  bad_review_max_stars integer not null default 3 check (bad_review_max_stars between 1 and 4),
  -- Malaysia date the last morning summary went out (claimed atomically by the cron).
  last_summary_date date,
  updated_at timestamptz not null default now()
);

alter table public.notification_settings enable row level security;

drop policy if exists "notification_settings_select_own" on public.notification_settings;
create policy "notification_settings_select_own" on public.notification_settings
  for select using (user_id = auth.uid());
drop policy if exists "notification_settings_insert_own" on public.notification_settings;
create policy "notification_settings_insert_own" on public.notification_settings
  for insert with check (user_id = auth.uid());
drop policy if exists "notification_settings_update_own" on public.notification_settings;
create policy "notification_settings_update_own" on public.notification_settings
  for update using (user_id = auth.uid()) with check (user_id = auth.uid());

-- 2. Low stock: once per item until its stock goes back above the threshold.
alter table public.products add column if not exists low_stock_notified_at timestamptz;

-- 3. Returns/refunds: once per order.
alter table public.orders add column if not exists notified_return_at timestamptz;

-- Existing return orders are stamped now so the first run doesn't announce
-- old returns. Only orders that turn into a return from now on get a push.
update public.orders
set notified_return_at = now()
where notified_return_at is null
  and (
    (platform = 'shopee' and order_status = 'TO_RETURN')
    or (platform = 'lazada' and order_status in ('returned', 'shipped_back', 'shipped_back_success', 'package_returned'))
  );

create index if not exists idx_orders_unnotified_return
  on public.orders (store_id)
  where notified_return_at is null;

-- 4. Per-store bookkeeping for the stock sync (Lazada/TikTok) and review checks.
alter table public.stores add column if not exists stock_sync_cursor text;
alter table public.stores add column if not exists stock_sync_pass_started_at timestamptz;
alter table public.stores add column if not exists stock_synced_at timestamptz;
alter table public.stores add column if not exists review_checked_at timestamptz;
alter table public.stores add column if not exists review_watermark timestamptz;

notify pgrst, 'reload schema';

-- ---------------------------------------------------------------------------
-- VERIFY (run after the above). Expect one row each, all "true".
-- ---------------------------------------------------------------------------
-- select
--   to_regclass('public.notification_settings') is not null as settings_table,
--   exists (select 1 from information_schema.columns where table_name = 'products' and column_name = 'low_stock_notified_at') as products_col,
--   exists (select 1 from information_schema.columns where table_name = 'orders' and column_name = 'notified_return_at') as orders_col,
--   exists (select 1 from information_schema.columns where table_name = 'stores' and column_name = 'review_watermark') as stores_cols,
--   (select count(*) from pg_policies where tablename = 'notification_settings') = 3 as policies;
