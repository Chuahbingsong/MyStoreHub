-- READ-ONLY. TK 2 (BigSeller) orders per day, bucketed exactly like the sales
-- report (order_created_at in Asia/Kuala_Lumpur). Compare with BigSeller.
-- Run in the NEW (prod) project's SQL editor.

-- 1) Orders per KL day for the last 10 days, with the report's own exclusions.
select (o.order_created_at at time zone 'Asia/Kuala_Lumpur')::date as kl_day,
       count(*)                                                    as orders,
       count(*) filter (where o.order_status not in ('CANCELLED')) as not_cancelled,
       sum(o.total_amount) filter (where o.order_status <> 'CANCELLED') as revenue
from orders o
join stores s on s.id = o.store_id
where s.platform = 'tiktok' and s.ingest_source = 'bigseller'
  and o.order_created_at >= now() - interval '10 days'
group by 1 order by 1 desc;

-- 2) Spot-check individual orders: stored instant vs what BigSeller shows.
--    BigSeller's orderCreateTimeStr is KL local time, so after the 8h fix
--    created_kl must equal it (e.g. 06 Dec 13:24 -> created_kl 13:24).
select o.platform_order_id, o.order_status,
       o.order_created_at at time zone 'UTC'                as created_utc,
       o.order_created_at at time zone 'Asia/Kuala_Lumpur'  as created_kl,
       o.paid_at at time zone 'Asia/Kuala_Lumpur'           as paid_kl,
       o.synced_at at time zone 'Asia/Kuala_Lumpur'         as synced_kl
from orders o
join stores s on s.id = o.store_id
where s.platform = 'tiktok' and s.ingest_source = 'bigseller'
order by o.synced_at desc
limit 20;

-- 3) Red flags: orders whose created time is (nearly) the sync time, or missing.
select count(*) filter (where o.order_created_at is null)                                  as no_created_at,
       count(*) filter (where abs(extract(epoch from (o.synced_at - o.order_created_at))) < 120) as created_equals_sync_time
from orders o
join stores s on s.id = o.store_id
where s.platform = 'tiktok' and s.ingest_source = 'bigseller';
