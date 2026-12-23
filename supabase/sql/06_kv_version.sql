-- 06 SAVE COUNTER FOR spaceco_kv (Dec 23, 2026)
--
-- Why: the staff app, the booking page and the no-show check all read a whole list,
-- change it and write it back. Two of them saving in the same second meant the second
-- write wiped the first (a web booking or a staff change could vanish).
--
-- What it does: adds a number "version" to every row that goes up by one each time the
-- value changes. The new staff app and no-show check only write if the number is still
-- the one they read; if not, they read again and merge. Older app versions still open on
-- a device keep working (they just don't use it). The website's server functions change
-- rows with UPDATE, so their saves raise the number too.
--
-- Run once in Supabase -> SQL Editor. Safe to run again. Changes no data.
-- UNDO: drop trigger spaceco_kv_version_bump on public.spaceco_kv;
--       drop function spaceco_safe.kv_version_bump();
--       alter table public.spaceco_kv drop column version;

create schema if not exists spaceco_safe;

alter table public.spaceco_kv add column if not exists version bigint not null default 0;

create or replace function spaceco_safe.kv_version_bump() returns trigger
  language plpgsql set search_path = '' as $$
begin
  if new.value is distinct from old.value then
    new.version := coalesce(old.version, 0) + 1;
  else
    new.version := coalesce(old.version, 0);
  end if;
  return new;
end $$;

drop trigger if exists spaceco_kv_version_bump on public.spaceco_kv;
create trigger spaceco_kv_version_bump before update on public.spaceco_kv
  for each row execute function spaceco_safe.kv_version_bump();

-- check: should list the column and the trigger
select column_name, data_type from information_schema.columns
 where table_schema='public' and table_name='spaceco_kv' and column_name='version';
select tgname from pg_trigger where tgrelid='public.spaceco_kv'::regclass and tgname='spaceco_kv_version_bump';
