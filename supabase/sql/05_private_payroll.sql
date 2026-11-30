-- PRIVATE ROWS FOR PAYROLL: only owner and admin accounts can read or change
-- spaceco_kv rows whose key starts with 'private:' (salaries). Staff accounts get
-- nothing back for those rows, even if they ask the database directly.
--
-- Run once in Supabase -> SQL Editor (paste all, press Run).
-- Safe to run again. Everything else stays exactly as it is for staff.
--
-- UNDO: run the block at the bottom (commented out) to go back to the old rule.

drop policy if exists "spaceco_accounts_only" on public.spaceco_kv;
drop policy if exists "spaceco_kv_team" on public.spaceco_kv;

create policy "spaceco_kv_team" on public.spaceco_kv for all to authenticated
  using (
    (auth.jwt() -> 'app_metadata' ->> 'role') in ('admin', 'owner')
    or ((auth.jwt() -> 'app_metadata' ->> 'role') = 'staff' and key not like 'private:%')
  )
  with check (
    (auth.jwt() -> 'app_metadata' ->> 'role') in ('admin', 'owner')
    or ((auth.jwt() -> 'app_metadata' ->> 'role') = 'staff' and key not like 'private:%')
  );

-- The app asks this before it lets anyone save a salary: no protection, no saving.
create or replace function public.spaceco_private_locked() returns boolean
  language sql stable security definer set search_path = public as $$
  select exists (select 1 from pg_policies
                  where schemaname = 'public' and tablename = 'spaceco_kv'
                    and policyname = 'spaceco_kv_team')
     and not exists (select 1 from pg_policies
                  where schemaname = 'public' and tablename = 'spaceco_kv'
                    and policyname <> 'spaceco_kv_team');
$$;
revoke all on function public.spaceco_private_locked() from public, anon;
grant execute on function public.spaceco_private_locked() to authenticated;

-- Check: should show one row, spaceco_kv_team, and private_locked = true
select policyname from pg_policies where schemaname = 'public' and tablename = 'spaceco_kv';
select public.spaceco_private_locked() as private_locked;

-- UNDO (only if needed):
-- drop policy if exists "spaceco_kv_team" on public.spaceco_kv;
-- create policy "spaceco_accounts_only" on public.spaceco_kv for all to authenticated
--   using ((auth.jwt() -> 'app_metadata' ->> 'role') in ('staff', 'admin', 'owner'))
--   with check ((auth.jwt() -> 'app_metadata' ->> 'role') in ('staff', 'admin', 'owner'));
-- drop function if exists public.spaceco_private_locked();
