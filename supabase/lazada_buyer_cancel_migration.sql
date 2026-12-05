-- Lazada buyer-cancellation state — run in the NEW project (ebzfmepsyfflxnsvbexl)
-- BEFORE deploying the code that writes these columns. Idempotent.
--
-- DEPLOY ORDER MATTERS: api/_lib/lazadaSync.js writes these three columns on
-- every Lazada order upsert. If the code ships first, every Lazada upsert
-- fails on the unknown column and Lazada order sync stops until this runs.
--
-- Lazada does not change an item's status while a buyer's cancellation
-- request waits for the seller: the item stays `pending`/`packed`/... and
-- carries need_cancel_confirm=true, reverse_order_id and cancel_trigger_time
-- (the auto-cancel deadline) instead. After the seller agrees, it carries
-- is_cancel_pending=true until logistics confirms, still at the old status.
-- Neither state fits orders.order_status (which stays Lazada's raw status
-- verbatim), so they get their own columns:
--
--   lazada_cancel_state     'awaiting_seller'  -> need_cancel_confirm: seller must approve/reject
--                           'accepted_pending' -> is_cancel_pending: approved, Lazada finishing it
--                           null               -> no open cancellation request
--   lazada_cancel_deadline  cancel_trigger_time: Lazada auto-cancels at this time
--   lazada_reverse_order_id the id /order/reverse/cancel/seller/decide takes
--
-- The buyer's reason reuses the existing orders.buyer_cancel_reason column.

alter table public.orders add column if not exists lazada_cancel_state text;
alter table public.orders add column if not exists lazada_cancel_deadline timestamptz;
alter table public.orders add column if not exists lazada_reverse_order_id text;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'orders_lazada_cancel_state_check'
  ) then
    alter table public.orders
      add constraint orders_lazada_cancel_state_check
      check (lazada_cancel_state is null or lazada_cancel_state in ('awaiting_seller', 'accepted_pending'));
  end if;
end $$;

-- Verify: three rows, plus the check constraint.
select column_name, data_type
from information_schema.columns
where table_schema = 'public'
  and table_name = 'orders'
  and column_name in ('lazada_cancel_state', 'lazada_cancel_deadline', 'lazada_reverse_order_id')
order by column_name;

select conname from pg_constraint where conname = 'orders_lazada_cancel_state_check';
