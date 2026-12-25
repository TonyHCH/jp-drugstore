-- schema.sql 依賴 Supabase 提供的角色、auth 及 storage；臨時資料庫沒有，先補最少的替身。
create role anon nologin; create role authenticated nologin;
create schema auth; create schema storage;
grant usage on schema auth to anon, authenticated;
create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
create table storage.objects (id uuid default gen_random_uuid(), bucket_id text, name text);
alter default privileges in schema public grant all on tables to anon, authenticated;
