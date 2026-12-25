-- 驗收用資料：先載入 supabase/seed.sql，再把日期改成相對今日，驗收結果才不會隨時間變。只用於臨時資料庫。
update products set sale_ends = now() + interval '7 days' where id = 'eg-biore';
update settings set cutoff_at = now() + interval '5 days', whatsapp = '90000000' where id = 1;
update promos set expires = (now() + interval '30 days')::date where code = 'WELCOME10';
insert into promos (code, type, value, expires) values ('OLD5', 'amt', 5, (now() - interval '2 days')::date);
delete from orders;
