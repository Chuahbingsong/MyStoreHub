-- New-order push for every platform (feature/new_order_push_all).
-- Idempotent; safe to re-run. Run in the Supabase SQL editor of the PROD project
-- (ebzfmepsyfflxnsvbexl) BEFORE deploying the code.
--
-- notified_new_at / notified_cancel_at normally already exist (see
-- new_project_migration.sql A1). They are re-asserted here with NO backfill: the
-- 30-minute freshness window in api/_lib/pushNotify.js already stops old orders
-- from being announced, so no history can be blasted.

alter table public.orders add column if not exists notified_new_at timestamptz;
alter table public.orders add column if not exists notified_cancel_at timestamptz;

-- Fallback "when did we first see this order" for rows whose platform gave no
-- usable date. Existing rows get the migration time (they are old by the time
-- anything reads it, and are stamped silently).
alter table public.orders add column if not exists first_seen_at timestamptz not null default now();

-- The sweep asks "unnotified orders of this store" on every cron tick.
create index if not exists idx_orders_unnotified_new
  on public.orders (store_id)
  where notified_new_at is null;
