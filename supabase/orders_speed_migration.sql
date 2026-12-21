-- Orders page speed (21 Dec 2026)
--
-- Run in the Supabase SQL editor of project qwpcxgfrmihosliineoo.
-- Safe to run more than once. Changes no data; only indexes and how the
-- read policies are evaluated.
--
-- Why: on 21 Dec a 1000-order page with its items took 2-8 seconds, and some
-- hit the 8 second statement timeout. Two likely causes:
--   1. order_items has no index on order_id, so loading each order's items
--      scans the whole order_items table. Postgres does not index foreign
--      keys by itself.
--   2. The read policies call auth.uid() once per row. Wrapped as
--      (select auth.uid()) Postgres works it out once per query (Supabase's
--      own advice for RLS performance).

-- 1. Indexes
create index if not exists idx_order_items_order_id on public.order_items (order_id);
create index if not exists idx_stores_user_id on public.stores (user_id);
create index if not exists idx_orders_store_id on public.orders (store_id);
create index if not exists idx_orders_created_at_id on public.orders (order_created_at desc, id);

-- 2. Same rules, evaluated once per query instead of once per row
alter policy "stores_select_own" on public.stores
  using (user_id = (select auth.uid()));

alter policy "orders_select_own" on public.orders
  using (
    exists (
      select 1 from public.stores
      where stores.id = orders.store_id
        and stores.user_id = (select auth.uid())
    )
  );

alter policy "order_items_select_own" on public.order_items
  using (
    exists (
      select 1 from public.orders
      join public.stores on stores.id = orders.store_id
      where orders.id = order_items.order_id
        and stores.user_id = (select auth.uid())
    )
  );

analyze public.orders;
analyze public.order_items;
analyze public.stores;

-- Verify (run after): should list all four indexes and show the three
-- policies containing "( SELECT auth.uid()".
--
-- select indexname from pg_indexes
-- where indexname in ('idx_order_items_order_id','idx_stores_user_id',
--                     'idx_orders_store_id','idx_orders_created_at_id');
--
-- select tablename, policyname, qual from pg_policies
-- where policyname in ('stores_select_own','orders_select_own','order_items_select_own');
