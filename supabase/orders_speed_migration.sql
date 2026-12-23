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
