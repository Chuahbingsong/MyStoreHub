-- TikTok buyer-cancellation state — run in the NEW project (ebzfmepsyfflxnsvbexl)
-- BEFORE deploying the code that writes these columns. Idempotent.
--
-- DEPLOY ORDER MATTERS: api/_lib/tiktokFulfil.js's reconcile step (run after
-- every TikTok order sync) and the Approve/Reject action write these columns,
-- and the Orders/BulkPrint pages and the print-all sweep filter on them. If
-- the code ships first, TikTok cancel reconciliation fails every sync and the
-- print-all sweep errors on the unknown column.
--
-- Like Lazada, TikTok does not change an order's status while a buyer's
-- cancellation request waits for the seller: the order stays
-- AWAITING_SHIPMENT/AWAITING_COLLECTION and the request lives in TikTok's
-- separate cancellation object (Search Cancellations). Order detail omits
-- is_buyer_request_cancel on live orders, so these columns are filled from
-- Search Cancellations instead, and orders.order_status stays TikTok's raw
-- status verbatim:
--
--   tiktok_cancel_state     'awaiting_seller'  -> CANCELLATION_REQUEST_PENDING: seller must approve/reject
--                           'accepted_pending' -> CANCELLATION_REQUEST_SUCCESS: approved, TikTok finishing it
--                           null               -> no open cancellation
--   tiktok_cancel_deadline  seller_next_action_response.deadline: TikTok decides for the seller after this
--   tiktok_cancel_id        the cancel_id that approve/reject and decision_eligibility take
--
-- The buyer's reason reuses the existing orders.buyer_cancel_reason column.

alter table public.orders add column if not exists tiktok_cancel_state text;
alter table public.orders add column if not exists tiktok_cancel_deadline timestamptz;
alter table public.orders add column if not exists tiktok_cancel_id text;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'orders_tiktok_cancel_state_check'
  ) then
    alter table public.orders
      add constraint orders_tiktok_cancel_state_check
      check (tiktok_cancel_state is null or tiktok_cancel_state in ('awaiting_seller', 'accepted_pending'));
  end if;
end $$;

-- Verify: three rows, plus the check constraint.
select column_name, data_type
from information_schema.columns
where table_schema = 'public'
  and table_name = 'orders'
  and column_name in ('tiktok_cancel_state', 'tiktok_cancel_deadline', 'tiktok_cancel_id')
order by column_name;

select conname from pg_constraint where conname = 'orders_tiktok_cancel_state_check';
