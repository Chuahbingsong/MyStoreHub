-- Flash Deals AUTO-RENEW (branch fix/flash_deal_renew)
--
-- Run ONCE in the Supabase SQL editor of the LIVE project
-- (qwpcxgfrmihosliineoo) BEFORE deploying the code: the deployed
-- copyFlashSale reads flash_sale_renew_attempts on every copy, manual Copy
-- included, so deploying first would break Copy until this has run.
--
-- Idempotent: safe to run more than once.

-- ---------------------------------------------------------------------------
-- 1. Per-store switch + last run summary. One row per store; no row = off.
-- ---------------------------------------------------------------------------
create table if not exists public.flash_sale_auto_renew (
  store_id uuid primary key references public.stores(id) on delete cascade,
  enabled boolean not null default false,
  -- Failed runs in a row. At 3 the cron stops for this store until the user
  -- switches auto-renew off and on (the client resets it to 0 when enabling).
  consecutive_failures int not null default 0,
  last_run_at timestamptz,
  last_status text,   -- success | partial | unverified | rejected | error
  last_message text,
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- 2. One row per slot auto-renew has tried for a store. The UNIQUE constraint
--    is the duplicate guard: the row is inserted BEFORE Shopee is called, so
--    two overlapping cron runs can never both create a session on one slot.
-- ---------------------------------------------------------------------------
create table if not exists public.flash_sale_renew_attempts (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  timeslot_id text not null,
  slot_start timestamptz not null,
  source_flash_sale_id text,
  flash_sale_id text,   -- the session created on Shopee, when known
  status text not null default 'pending'
    check (status in ('pending', 'success', 'partial', 'unverified', 'rejected')),
  message text,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (store_id, timeslot_id)
);

create index if not exists idx_flash_sale_renew_attempts_store_start
  on public.flash_sale_renew_attempts (store_id, slot_start);
create index if not exists idx_flash_sale_renew_attempts_fs
  on public.flash_sale_renew_attempts (flash_sale_id);

-- ---------------------------------------------------------------------------
-- 3. Security. The cron writes with the service-role key (bypasses RLS).
--    The browser may READ both tables for its own stores, and may only set
--    the switch (enabled / consecutive_failures) on the rule table.
-- ---------------------------------------------------------------------------
alter table public.flash_sale_auto_renew enable row level security;
alter table public.flash_sale_renew_attempts enable row level security;

-- New tables inherit Supabase's default grants to anon/authenticated; this
-- project revokes those (see the 2026-12-08 restore notes), so do the same.
revoke all on public.flash_sale_auto_renew from anon, authenticated;
revoke all on public.flash_sale_renew_attempts from anon, authenticated;

grant select on public.flash_sale_auto_renew to authenticated;
grant insert (store_id, enabled, consecutive_failures, updated_at)
  on public.flash_sale_auto_renew to authenticated;
grant update (store_id, enabled, consecutive_failures, updated_at)
  on public.flash_sale_auto_renew to authenticated;
grant select on public.flash_sale_renew_attempts to authenticated;

grant all on public.flash_sale_auto_renew to service_role;
grant all on public.flash_sale_renew_attempts to service_role;

drop policy if exists "flash_sale_auto_renew_select_own" on public.flash_sale_auto_renew;
create policy "flash_sale_auto_renew_select_own" on public.flash_sale_auto_renew
  for select using (
    exists (select 1 from public.stores where stores.id = flash_sale_auto_renew.store_id and stores.user_id = auth.uid()));

drop policy if exists "flash_sale_auto_renew_insert_own" on public.flash_sale_auto_renew;
create policy "flash_sale_auto_renew_insert_own" on public.flash_sale_auto_renew
  for insert with check (
    exists (select 1 from public.stores where stores.id = flash_sale_auto_renew.store_id and stores.user_id = auth.uid()));

drop policy if exists "flash_sale_auto_renew_update_own" on public.flash_sale_auto_renew;
create policy "flash_sale_auto_renew_update_own" on public.flash_sale_auto_renew
  for update using (
    exists (select 1 from public.stores where stores.id = flash_sale_auto_renew.store_id and stores.user_id = auth.uid()))
  with check (
    exists (select 1 from public.stores where stores.id = flash_sale_auto_renew.store_id and stores.user_id = auth.uid()));

drop policy if exists "flash_sale_renew_attempts_select_own" on public.flash_sale_renew_attempts;
create policy "flash_sale_renew_attempts_select_own" on public.flash_sale_renew_attempts
  for select using (
    exists (select 1 from public.stores where stores.id = flash_sale_renew_attempts.store_id and stores.user_id = auth.uid()));

-- Make PostgREST see the new tables immediately.
notify pgrst, 'reload schema';

-- ---------------------------------------------------------------------------
-- Check (should return 2 rows, rls = true):
--   select relname, relrowsecurity as rls from pg_class
--   where relname in ('flash_sale_auto_renew', 'flash_sale_renew_attempts');
-- Auto-renew stays OFF for every store until switched on in the app.
-- ---------------------------------------------------------------------------
