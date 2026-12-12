-- Flash Deals AUTO-RENEW TEMPLATE (fix/auto_renew_template).
--
-- Run ONCE in the Supabase SQL editor of the LIVE project, BEFORE deploying:
--   project qwpcxgfrmihosliineoo — the dashboard URL must contain
--   /project/qwpcxgfrmihosliineoo. Step 0 refuses to run anywhere else.
-- Needs supabase/flash_auto_renew_migration.sql (already applied in live).
-- Idempotent: safe to run more than once. The backfill never overwrites an
-- existing template.
--
-- Why: auto-renew copied the newest session's ENABLED variants. The newest
-- session is usually the previous auto-renew, so every variant Shopee
-- rejected once was never sent again and sessions shrank (10 -> 4 items).
-- Auto-renew now copies one stable template per store, in full, every time.

-- ---------------------------------------------------------------------------
-- 0. Wrong-project guard (same check as flash_auto_renew_migration.sql).
-- ---------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.stores') is null
     or to_regclass('public.sync_logs') is null
     or to_regclass('public.flash_sale_auto_renew') is null
     or to_regclass('public.flash_sale_renew_attempts') is null
     or not exists (select 1 from public.stores where id = '432725c6-0be4-4830-8167-8bf861fe25fe')
     or not exists (select 1 from public.sync_logs where synced_at > '2026-12-08 09:00:00+00')
  then
    raise exception 'Wrong project (or flash_auto_renew_migration.sql not applied): run this in qwpcxgfrmihosliineoo (MyStore Hub live). Nothing was changed.';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 1. One template per store. `items` is a JSON array, one entry per variant:
--    { item_id, model_id, item_name, model_name, input_promo_price, stock,
--      purchase_limit, was_enabled }
--    No foreign key to flash_sales on purpose: sessions are pruned 7 days
--    after they end and the template must outlive its source session.
-- ---------------------------------------------------------------------------
create table if not exists public.flash_sale_renew_templates (
  store_id uuid primary key references public.stores(id) on delete cascade,
  source_flash_sale_id text,          -- Shopee flash_sale_id it was taken from
  items jsonb not null default '[]'::jsonb,
  item_count int not null default 0,  -- distinct Shopee items
  model_count int not null default 0, -- variants
  set_by text,                        -- auto-renew-on | manual | backfill | auto
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- 2. Per-session result vs the template, for "Partial 4/10" and its reasons.
--    'partial' is (re)asserted as a valid attempt status.
-- ---------------------------------------------------------------------------
alter table public.flash_sale_renew_attempts
  add column if not exists template_item_count int,
  add column if not exists enabled_item_count int,
  add column if not exists rejections jsonb;   -- [{ itemId, reason }] skipped this session only

alter table public.flash_sale_renew_attempts
  drop constraint if exists flash_sale_renew_attempts_status_check;
alter table public.flash_sale_renew_attempts
  add constraint flash_sale_renew_attempts_status_check
  check (status in ('pending', 'success', 'partial', 'unverified', 'rejected'));

-- ---------------------------------------------------------------------------
-- 3. Security: server (service_role) writes; browser reads its own row only.
-- ---------------------------------------------------------------------------
alter table public.flash_sale_renew_templates enable row level security;
revoke all on public.flash_sale_renew_templates from anon, authenticated;
grant select on public.flash_sale_renew_templates to authenticated;
grant all on public.flash_sale_renew_templates to service_role;

drop policy if exists "flash_sale_renew_templates_select_own" on public.flash_sale_renew_templates;
create policy "flash_sale_renew_templates_select_own" on public.flash_sale_renew_templates
  for select using (
    exists (select 1 from public.stores
            where stores.id = flash_sale_renew_templates.store_id and stores.user_id = auth.uid()));

-- ---------------------------------------------------------------------------
-- 4. Backfill: every store with auto-renew ON and no template gets one from
--    its session with the most items in the last 14 days (newest wins a tie).
--    Same rule as pickBestRecentSession / templateEntriesFromItems in
--    api/_lib/flashRenewTemplate.js: variants enabled, disabled or system-
--    rejected (status 1, 0, 4) with a real promo price; deleted (2) and
--    manual-rejected (5) ones are left out.
-- ---------------------------------------------------------------------------
with eligible as (
  select s.store_id, s.id as row_id, s.flash_sale_id, s.start_time, i.item_id
  from public.flash_sales s
  join public.flash_sale_auto_renew r on r.store_id = s.store_id and r.enabled
  join public.flash_sale_items i on i.flash_sale_row_id = s.id
  where s.start_time >= now() - interval '14 days'
    and s.status <> 0
    and i.status in (0, 1, 4)
    and i.input_promotion_price > 0
),
best as (
  select distinct on (store_id) store_id, row_id, flash_sale_id
  from (
    select store_id, row_id, flash_sale_id, start_time, count(distinct item_id) as n_items
    from eligible
    group by store_id, row_id, flash_sale_id, start_time
  ) c
  order by store_id, n_items desc, start_time desc
),
entries as (
  select b.store_id, b.flash_sale_id,
         jsonb_agg(jsonb_build_object(
           'item_id', i.item_id,
           'model_id', i.model_id,
           'item_name', i.item_name,
           'model_name', i.model_name,
           'input_promo_price', i.input_promotion_price,
           'stock', case when coalesce(i.campaign_stock, 0) > 0 then i.campaign_stock else 1 end,
           'purchase_limit', coalesce(i.purchase_limit, 0),
           'was_enabled', i.status = 1
         ) order by i.item_id, i.model_id) as items,
         count(distinct i.item_id) as item_count,
         count(*) as model_count
  from best b
  join public.flash_sale_items i on i.flash_sale_row_id = b.row_id
  where i.status in (0, 1, 4) and i.input_promotion_price > 0
  group by b.store_id, b.flash_sale_id
)
insert into public.flash_sale_renew_templates
  (store_id, source_flash_sale_id, items, item_count, model_count, set_by)
select store_id, flash_sale_id, items, item_count, model_count, 'backfill'
from entries
on conflict (store_id) do nothing;

notify pgrst, 'reload schema';

-- ---------------------------------------------------------------------------
-- 5. VERIFY (run after the above). Expect one row per store with auto-renew
--    on, has_template = true and template_items = the full product set
--    (e.g. 10). A store showing has_template = false had no usable session in
--    the last 14 days: press "Set as auto-renew template" on a good session.
-- ---------------------------------------------------------------------------
-- select st.shop_name,
--        r.enabled,
--        (t.store_id is not null) as has_template,
--        t.item_count  as template_items,
--        t.model_count as template_variants,
--        t.source_flash_sale_id,
--        t.set_by,
--        t.updated_at,
--        (select count(*) from information_schema.columns
--          where table_schema = 'public' and table_name = 'flash_sale_renew_attempts'
--            and column_name in ('template_item_count', 'enabled_item_count', 'rejections')) as new_attempt_columns, -- expect 3
--        (select relrowsecurity from pg_class where oid = 'public.flash_sale_renew_templates'::regclass) as rls -- expect true
-- from public.flash_sale_auto_renew r
-- join public.stores st on st.id = r.store_id
-- left join public.flash_sale_renew_templates t on t.store_id = r.store_id
-- order by st.shop_name;
