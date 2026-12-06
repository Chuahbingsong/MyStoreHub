-- BigSeller-sourced TikTok shop ("TK 2") — run in the NEW project
-- (ebzfmepsyfflxnsvbexl) BEFORE deploying the code that reads/writes these
-- columns. Idempotent. Touches NO view or function, so it can't undo
-- store_orders_hidden_migration.sql (hide-store toggle) or the Dashboard/Sales
-- RPCs: BigSeller orders are stored as platform = 'tiktok' with TikTok's own
-- status names, so every existing view already counts them.
--
-- DEPLOY ORDER: this file -> set BIGSELLER_INGEST_TOKEN in Vercel -> deploy.
--
-- stores.ingest_source
--   null         normal store (OAuth + API sync)
--   'bigseller'  read-only store fed by the Chrome extension in /extension.
--                Skipped by TikTok sync/cron; Pack and cancel return 403.
--
-- orders.bigseller_order_id           BigSeller's internal order id (pageList row "id"):
--                                     what its label / mark-printed calls take.
-- orders.bigseller_print_batch_no     printBatchNo of the label job that produced the
--                                     stored PDF; needed to mark the order printed in
--                                     BigSeller later.
-- orders.bigseller_label_tracking_no  tracking number the stored PDF was made for. The
--                                     label is only trusted while it still equals
--                                     orders.tracking_number.
-- orders.bigseller_print_confirmed_at when BigSeller was told "printed" (confirmLabelPrint),
--                                     or when BigSeller itself reported it printed.
--                                     null + awb_printed = true => extension must confirm.
-- stores.ingest_last_push_at          heartbeat from the extension (every sync cycle).

alter table public.stores add column if not exists ingest_source text;
alter table public.stores add column if not exists ingest_last_push_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'stores_ingest_source_check') then
    alter table public.stores
      add constraint stores_ingest_source_check
      check (ingest_source is null or ingest_source in ('bigseller'));
  end if;
end $$;

alter table public.orders add column if not exists bigseller_order_id text;
alter table public.orders add column if not exists bigseller_print_batch_no text;
alter table public.orders add column if not exists bigseller_label_tracking_no text;
alter table public.orders add column if not exists bigseller_print_confirmed_at timestamptz;

-- The TK 2 store row. shop_id = BigSeller's shopId for "TK 2" (3174667); the
-- extension sends the same value, which is how the API finds this row.
-- platform stays 'tiktok' on purpose (see top). No tokens: nothing here will
-- ever call TikTok's API for this store.
insert into stores (user_id, platform, shop_id, shop_name, is_active, ingest_source)
select u.id, 'tiktok', '3174667', 'TK 2', true, 'bigseller'
from auth.users u
where u.email = 'chuahbingsong@gmail.com'
on conflict (user_id, platform, shop_id)
do update set ingest_source = 'bigseller';

do $$
begin
  if not exists (
    select 1 from stores where platform = 'tiktok' and shop_id = '3174667' and ingest_source = 'bigseller'
  ) then
    raise exception 'No BigSeller store row was created — is chuahbingsong@gmail.com a user in THIS Supabase project?';
  end if;
end $$;
