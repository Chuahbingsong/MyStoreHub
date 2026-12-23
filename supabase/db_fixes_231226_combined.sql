-- ============================================================================
-- MyStore Hub — both pending database fixes, in the order to run them.
-- Paste this whole file into the SQL editor of project qwpcxgfrmihosliineoo
-- ONLY, and press Run once.
--
--   Part 1: supabase/enable_rls_231226.sql (branch feature/231226_enable_rls,
--           commit 099c5ab): row-level security on + missing own-row policies.
--   Part 2: supabase/orders_speed_migration.sql: indexes + the three read
--           policies evaluated once per query instead of once per row.
--
-- Part 1 first, because turning row-level security on makes every orders
-- read check its policy; Part 2 makes that check cheap. Each part is its own
-- transaction: if Part 2 fails, Part 1 stays applied and nothing of Part 2 is.
-- Before running, do STEP 0 (two read-only checks) from Part 1's header.
-- ============================================================================

-- ============================================================================
-- MyStore Hub — turn Row Level Security ON for every public table
-- (Supabase alert "rls_disabled_in_public", project qwpcxgfrmihosliineoo).
--
-- Run in the SQL editor of project qwpcxgfrmihosliineoo ONLY.
-- Idempotent and additive: it never drops a policy, so re-running is safe.
-- Runs as ONE transaction: if any statement fails, nothing is applied.
--
-- Who is affected once RLS is on:
--   * Vercel API routes and crons (api/_lib/supabaseAdmin.js), the BigSeller
--     Chrome extension (posts to /api/tiktok) and Buyerdesk all use the
--     SERVICE ROLE key, which bypasses RLS. Nothing changes for them.
--   * The browser / Android APK (Capacitor server mode = same web app) uses the
--     ANON key with a signed-in user. It only touches the tables listed in
--     STEP 2, so each of those gets the "own rows" policies it needs.
--   * Every other table (tiktok_shops, lazada_shops,
--     website_webhook_events, one_time_migrations, and anything created in the
--     dashboard) ends up with RLS on and no policy = server-only. That is the
--     intended state: the browser never reads them.
--
-- STEP 0 (read-only, run first): see which tables are open right now, and make
-- sure every store's user_id matches a real sign-in. If check B returns rows,
-- STOP and tell Claude: those stores would disappear from the app.
--
--   -- A. tables with RLS off
--   select c.relname as tbl
--   from pg_class c join pg_namespace n on n.oid = c.relnamespace
--   where n.nspname = 'public' and c.relkind in ('r','p') and not c.relrowsecurity
--   order by 1;
--
--   -- B. stores whose owner is not a real auth user (expect 0 rows)
--   select s.id, s.platform, s.shop_name, s.user_id
--   from public.stores s left join auth.users u on u.id = s.user_id
--   where u.id is null;
-- ============================================================================

begin;

-- STEP 1. RLS on for EVERY table in public that has it off (repo tables and any
--         created outside the repo). Each one switched on is listed under
--         "Messages" in the SQL editor.
do $$
declare r record;
begin
  for r in
    select c.relname
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r','p') and not c.relrowsecurity
  loop
    execute format('alter table public.%I enable row level security', r.relname);
    raise notice 'RLS enabled on public.%', r.relname;
  end loop;
end $$;

-- STEP 2. Make sure the policies the signed-in browser needs exist.
--         Same names and rules as supabase/rls.sql and the flash-deals,
--         logistics and auto-renew migrations. A policy is only created when a
--         policy of that name is missing; existing ones are left alone.
--         Tables that don't exist in this project are skipped.
do $$
declare
  t text;
  op text;
  pol text;
  own_store text;
begin
  -- helper predicate text for tables that carry store_id
  -- (stores.id = <table>.store_id and stores.user_id = auth.uid())

  -- 2a. stores: own rows only
  if to_regclass('public.stores') is not null then
    foreach op in array array['select','insert','update','delete'] loop
      pol := 'stores_' || op || '_own';
      if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'stores' and policyname = pol) then
        if op = 'select' or op = 'delete' then
          execute format('create policy %I on public.stores for %s using (user_id = auth.uid())', pol, op);
        elsif op = 'insert' then
          execute format('create policy %I on public.stores for insert with check (user_id = auth.uid())', pol);
        else
          execute format('create policy %I on public.stores for update using (user_id = auth.uid()) with check (user_id = auth.uid())', pol);
        end if;
        raise notice 'created policy % on stores', pol;
      end if;
    end loop;
  end if;

  -- 2b. tables scoped by store_id -> a store the caller owns (full CRUD)
  foreach t in array array[
    'orders','products','sync_logs','boost_rotation','boost_slots','flash_sales','flash_sale_items'
  ] loop
    continue when to_regclass('public.' || t) is null;
    own_store := format('exists (select 1 from public.stores where stores.id = %I.store_id and stores.user_id = auth.uid())', t);
    foreach op in array array['select','insert','update','delete'] loop
      pol := t || '_' || op || '_own';
      if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t and policyname = pol) then
        if op = 'select' or op = 'delete' then
          execute format('create policy %I on public.%I for %s using (%s)', pol, t, op, own_store);
        elsif op = 'insert' then
          execute format('create policy %I on public.%I for insert with check (%s)', pol, t, own_store);
        else
          execute format('create policy %I on public.%I for update using (%s) with check (%s)', pol, t, own_store, own_store);
        end if;
        raise notice 'created policy % on %', pol, t;
      end if;
    end loop;
  end loop;

  -- 2c. read-only own rows (the server writes these with the service role)
  foreach t in array array[
    'logistics_channel_audit','flash_sale_auto_renew','flash_sale_renew_attempts','flash_sale_renew_templates'
  ] loop
    continue when to_regclass('public.' || t) is null;
    pol := t || '_select_own';
    if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t and policyname = pol) then
      execute format(
        'create policy %I on public.%I for select using (exists (select 1 from public.stores where stores.id = %I.store_id and stores.user_id = auth.uid()))',
        pol, t, t);
      raise notice 'created policy % on %', pol, t;
    end if;
  end loop;

  -- 2d. order_items: via the parent order's store
  if to_regclass('public.order_items') is not null then
    own_store := 'exists (select 1 from public.orders join public.stores on stores.id = orders.store_id where orders.id = order_items.order_id and stores.user_id = auth.uid())';
    foreach op in array array['select','insert','update','delete'] loop
      pol := 'order_items_' || op || '_own';
      if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'order_items' and policyname = pol) then
        if op = 'select' or op = 'delete' then
          execute format('create policy %I on public.order_items for %s using (%s)', pol, op, own_store);
        elsif op = 'insert' then
          execute format('create policy %I on public.order_items for insert with check (%s)', pol, own_store);
        else
          execute format('create policy %I on public.order_items for update using (%s) with check (%s)', pol, own_store, own_store);
        end if;
        raise notice 'created policy % on order_items', pol;
      end if;
    end loop;
  end if;

  -- 2e. flash_sale_slots: shop-independent reference data, any signed-in user reads
  if to_regclass('public.flash_sale_slots') is not null
     and not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'flash_sale_slots' and policyname = 'flash_sale_slots_select_all') then
    execute 'create policy flash_sale_slots_select_all on public.flash_sale_slots for select using (auth.uid() is not null)';
    raise notice 'created policy flash_sale_slots_select_all on flash_sale_slots';
  end if;

  -- 2f. push_subscriptions: a user manages only their own devices (src/lib/push.js)
  if to_regclass('public.push_subscriptions') is not null then
    foreach op in array array['select','insert','update','delete'] loop
      pol := 'push_subscriptions_' || op || '_own';
      if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'push_subscriptions' and policyname = pol) then
        if op = 'select' or op = 'delete' then
          execute format('create policy %I on public.push_subscriptions for %s using (user_id = auth.uid())', pol, op);
        elsif op = 'insert' then
          execute format('create policy %I on public.push_subscriptions for insert with check (user_id = auth.uid())', pol);
        else
          execute format('create policy %I on public.push_subscriptions for update using (user_id = auth.uid()) with check (user_id = auth.uid())', pol);
        end if;
        raise notice 'created policy % on push_subscriptions', pol;
      end if;
    end loop;
  end if;

  -- tiktok_shops, lazada_shops, website_webhook_events, one_time_migrations:
  -- NO policies on purpose (platform tokens / server bookkeeping). RLS on + no
  -- policy = only the service-role server can read them.
end $$;

notify pgrst, 'reload schema';

commit;

-- ============================================================================
-- VERIFY (run after). Expect rls_enabled = true on EVERY row.
-- policies = 0 is expected only for server-only tables (tiktok_shops,
-- lazada_shops, website_webhook_events, one_time_migrations, and any table the
-- app's browser code never reads).
-- ============================================================================
-- select c.relname as tbl, c.relrowsecurity as rls_enabled,
--        (select count(*) from pg_policies p
--          where p.schemaname = 'public' and p.tablename = c.relname) as policies
-- from pg_class c join pg_namespace n on n.oid = c.relnamespace
-- where n.nspname = 'public' and c.relkind in ('r','p')
-- order by rls_enabled, tbl;
--
-- And this one should return 0 rows (a policy open to everyone would undo RLS):
-- select tablename, policyname, cmd, roles
-- from pg_policies
-- where schemaname = 'public' and (qual = 'true' or with_check = 'true');


-- ============================== Part 2 ==============================

-- Orders page speed (21 Dec 2026, updated 23 Dec)
--
-- Run in the Supabase SQL editor of project qwpcxgfrmihosliineoo ONLY.
-- Safe to run more than once, and safe before or after
-- supabase/enable_rls_231226.sql (to run both in one go, paste
-- supabase/db_fixes_231226_combined.sql instead). Changes no data; only
-- indexes and how the three read policies are evaluated.
-- Runs as ONE transaction: if any statement fails, nothing is applied.
--
-- Why: on 21 Dec a 1000-order page with its items took 2-8 seconds, and some
-- hit the 8 second statement timeout. Two likely causes:
--   1. order_items has no index on order_id, so loading each order's items
--      scans the whole order_items table. Postgres does not index foreign
--      keys by itself.
--   2. The read policies call auth.uid() once per row. Wrapped as
--      (select auth.uid()) Postgres works it out once per query (Supabase's
--      own advice for RLS performance). This matters more once row-level
--      security is switched on for these tables.

begin;

-- 1. Indexes
create index if not exists idx_order_items_order_id on public.order_items (order_id);
create index if not exists idx_stores_user_id on public.stores (user_id);
create index if not exists idx_orders_store_id on public.orders (store_id);
create index if not exists idx_orders_created_at_id on public.orders (order_created_at desc, id);

-- 2. Same rules as rls.sql / enable_rls_231226.sql, evaluated once per query
--    instead of once per row. Altered when the policy exists, created when
--    it doesn't, so the order against enable_rls_231226.sql doesn't matter.
do $$
declare
  p record;
begin
  for p in
    select * from (values
      ('stores', 'stores_select_own',
       'user_id = (select auth.uid())'),
      ('orders', 'orders_select_own',
       'exists (select 1 from public.stores where stores.id = orders.store_id and stores.user_id = (select auth.uid()))'),
      ('order_items', 'order_items_select_own',
       'exists (select 1 from public.orders join public.stores on stores.id = orders.store_id where orders.id = order_items.order_id and stores.user_id = (select auth.uid()))')
    ) as v(tbl, pol, expr)
  loop
    if exists (select 1 from pg_policies where schemaname = 'public' and tablename = p.tbl and policyname = p.pol) then
      execute format('alter policy %I on public.%I using (%s)', p.pol, p.tbl, p.expr);
      raise notice 'updated policy % on %', p.pol, p.tbl;
    else
      execute format('create policy %I on public.%I for select using (%s)', p.pol, p.tbl, p.expr);
      raise notice 'created policy % on %', p.pol, p.tbl;
    end if;
  end loop;
end $$;

analyze public.orders;
analyze public.order_items;
analyze public.stores;

commit;

-- Verify (run after): should list all four indexes and show the three
-- policies containing "( SELECT auth.uid()".
--
-- select indexname from pg_indexes
-- where indexname in ('idx_order_items_order_id','idx_stores_user_id',
--                     'idx_orders_store_id','idx_orders_created_at_id');
--
-- select tablename, policyname, qual from pg_policies
-- where policyname in ('stores_select_own','orders_select_own','order_items_select_own');
