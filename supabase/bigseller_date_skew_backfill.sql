-- ONE-TIME backfill: shift BigSeller (TK 2) order dates back 8 hours.
-- Run in the NEW (prod) project's SQL editor. Review before running.
--
-- Why: BigSeller's epochs are Malaysia local time encoded as if UTC, so every
-- order_created_at / paid_at ingested before the fix is 8 hours too late.
-- api/_lib/bigseller.js now subtracts 8h on ingest; this repairs rows already
-- stored. Only these two time columns are written by the BigSeller ingest.
--
-- RUN ORDER (pause the extension's auto sync first — see the notes in chat):
--   1. Pause extension  2. Run this file  3. Deploy  4. Resume + Full resync
-- Guard: a marker row makes a second run fail instead of shifting twice.

-- A. PREVIEW (read-only): what will change.
select count(*) as rows_to_shift,
       min(o.order_created_at) as oldest_created,
       max(o.order_created_at) as newest_created
from orders o join stores s on s.id = o.store_id
where s.platform = 'tiktok' and s.ingest_source = 'bigseller';

-- B. THE SHIFT — all-or-nothing.
begin;

create table if not exists public.one_time_migrations (
  name text primary key,
  ran_at timestamptz not null default now()
);
-- Fails with a duplicate-key error if this backfill already ran -> nothing changes.
insert into public.one_time_migrations (name) values ('bigseller_date_skew_minus_8h');

update orders o
set order_created_at = o.order_created_at - interval '8 hours',
    paid_at          = o.paid_at          - interval '8 hours'
from stores s
where s.id = o.store_id
  and s.platform = 'tiktok'
  and s.ingest_source = 'bigseller';

commit;

-- C. Check: run supabase/bigseller_date_check.sql (query 2). Order 17357246772
-- must now show created_kl = 2026-12-06 13:24 (= BigSeller's orderCreateTimeStr,
-- which is KL time) and created_utc = 05:24. If it shows 21:24 the shift did
-- not apply; if it shows 05:24 KL it was shifted twice.
