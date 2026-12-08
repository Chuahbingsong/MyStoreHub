-- Flash Deals AUTO-RENEW tables.
--
-- Run in the Supabase SQL editor of the LIVE project: qwpcxgfrmihosliineoo.
-- (Dashboard URL must contain /project/qwpcxgfrmihosliineoo.) Step 0 refuses
-- to run anywhere else: on 2026-12-08 the first version of this file ran in
-- another project, so the live API kept answering PGRST205.
--
-- Idempotent: safe to run more than once. Since fix/auto_renew_save the
-- browser is READ-ONLY on both tables; the switch is saved by
-- POST /api/shopee/copy-flash-sale?action=auto-renew (service role).

-- ---------------------------------------------------------------------------
-- 0. Wrong-project guard. Live store + sync activity after the 2026-12-08
--    cutover exist only in qwpcxgfrmihosliineoo.
-- ---------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.stores') is null
     or to_regclass('public.sync_logs') is null
     or not exists (select 1 from public.stores where id = '432725c6-0be4-4830-8167-8bf861fe25fe')
     or not exists (select 1 from public.sync_logs where synced_at > '2026-12-08 09:00:00+00')
  then
    raise exception 'Wrong project: run this in qwpcxgfrmihosliineoo (MyStore Hub live). Nothing was changed.';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 1. Per-store switch + last run summary. One row per store; no row = off.
-- ---------------------------------------------------------------------------
create table if not exists public.flash_sale_auto_renew (
  store_id uuid primary key references public.stores(id) on delete cascade,
  enabled boolean not null default false,
  -- Failed runs in a row. At 3 the cron stops for this store until it is
  -- switched off and on (the save endpoint resets it to 0 when enabling).
  consecutive_failures int not null default 0,
  last_run_at timestamptz,
  last_status text,   -- success | partial | unverified | rejected | error
  last_message text,
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- 2. One row per slot auto-renew has tried for a store. The UNIQUE constraint
--    is the duplicate guard: the row is inserted BEFORE Shopee is called.
-- ---------------------------------------------------------------------------
create table if not exists public.flash_sale_renew_attempts (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  timeslot_id text not null,
  slot_start timestamptz not null,
  source_flash_sale_id text,
  flash_sale_id text,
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
-- 3. Security: server (service_role) writes; browser reads its own rows only.
-- ---------------------------------------------------------------------------
alter table public.flash_sale_auto_renew enable row level security;
alter table public.flash_sale_renew_attempts enable row level security;

-- New tables get Supabase's default grants (anon + authenticated: everything).
-- Strip them, including the column-level insert/update the first version of
-- this file granted, then give back exactly SELECT.
revoke all on public.flash_sale_auto_renew from anon, authenticated;
revoke all on public.flash_sale_renew_attempts from anon, authenticated;
revoke insert (store_id, enabled, consecutive_failures, updated_at),
       update (store_id, enabled, consecutive_failures, updated_at)
  on public.flash_sale_auto_renew from authenticated;

grant select on public.flash_sale_auto_renew to authenticated;
grant select on public.flash_sale_renew_attempts to authenticated;
grant all on public.flash_sale_auto_renew to service_role;
grant all on public.flash_sale_renew_attempts to service_role;

drop policy if exists "flash_sale_auto_renew_insert_own" on public.flash_sale_auto_renew;
drop policy if exists "flash_sale_auto_renew_update_own" on public.flash_sale_auto_renew;

drop policy if exists "flash_sale_auto_renew_select_own" on public.flash_sale_auto_renew;
create policy "flash_sale_auto_renew_select_own" on public.flash_sale_auto_renew
  for select using (
    exists (select 1 from public.stores where stores.id = flash_sale_auto_renew.store_id and stores.user_id = auth.uid()));

drop policy if exists "flash_sale_renew_attempts_select_own" on public.flash_sale_renew_attempts;
create policy "flash_sale_renew_attempts_select_own" on public.flash_sale_renew_attempts
  for select using (
    exists (select 1 from public.stores where stores.id = flash_sale_renew_attempts.store_id and stores.user_id = auth.uid()));

-- The pgrst_ddl_watch event trigger already reloads PostgREST on DDL; this is
-- belt and braces.
notify pgrst, 'reload schema';

-- ---------------------------------------------------------------------------
-- 4. Check — expect 2 rows, rls = true, and authenticated = SELECT only:
--   select c.relname, c.relrowsecurity as rls, c.relacl
--   from pg_class c
--   where c.relnamespace = 'public'::regnamespace
--     and c.relname in ('flash_sale_auto_renew', 'flash_sale_renew_attempts');
-- ---------------------------------------------------------------------------
