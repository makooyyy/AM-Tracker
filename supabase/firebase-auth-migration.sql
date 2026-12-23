-- Upgrade the already-created UUID-based sync_items table to Firebase Auth.
-- Safe for the current preparation stage: no application data has been migrated.
-- Existing UUID values are preserved as text; the FK to auth.users is removed
-- because Firebase UIDs are not Supabase auth.users UUIDs.
begin;

-- Firebase ID tokens omit a role claim by default, so Supabase maps them to `anon`.
-- This is not anonymous table access: every policy below requires the exact Firebase
-- issuer, audience and subject. Requests with only the publishable key match nothing.
drop policy if exists "Users can read their own sync items" on public.sync_items;
drop policy if exists "Users can insert their own sync items" on public.sync_items;
drop policy if exists "Users can update their own sync items" on public.sync_items;
drop policy if exists "Users can delete their own sync items" on public.sync_items;

alter table public.sync_items alter column user_id drop default;
alter table public.sync_items drop constraint if exists sync_items_user_id_fkey;
alter table public.sync_items alter column user_id type text using user_id::text;
alter table public.sync_items alter column user_id set default (auth.jwt()->>'sub');

-- Reassert row-level protection on the existing table as part of the migration.
alter table public.sync_items enable row level security;
alter table public.sync_items force row level security;

create policy "Users can read their own sync items"
  on public.sync_items for select to anon, authenticated
  using (
    (select auth.jwt()->>'iss') = 'https://securetoken.google.com/am--tracker-41212'
    and (select auth.jwt()->>'aud') = 'am--tracker-41212'
    and (select auth.jwt()->>'sub') = user_id
  );
create policy "Users can insert their own sync items"
  on public.sync_items for insert to anon, authenticated
  with check (
    (select auth.jwt()->>'iss') = 'https://securetoken.google.com/am--tracker-41212'
    and (select auth.jwt()->>'aud') = 'am--tracker-41212'
    and (select auth.jwt()->>'sub') = user_id
  );
create policy "Users can update their own sync items"
  on public.sync_items for update to anon, authenticated
  using (
    (select auth.jwt()->>'iss') = 'https://securetoken.google.com/am--tracker-41212'
    and (select auth.jwt()->>'aud') = 'am--tracker-41212'
    and (select auth.jwt()->>'sub') = user_id
  )
  with check (
    (select auth.jwt()->>'iss') = 'https://securetoken.google.com/am--tracker-41212'
    and (select auth.jwt()->>'aud') = 'am--tracker-41212'
    and (select auth.jwt()->>'sub') = user_id
  );
create policy "Users can delete their own sync items"
  on public.sync_items for delete to anon, authenticated
  using (
    (select auth.jwt()->>'iss') = 'https://securetoken.google.com/am--tracker-41212'
    and (select auth.jwt()->>'aud') = 'am--tracker-41212'
    and (select auth.jwt()->>'sub') = user_id
  );

revoke all on public.sync_items from anon;
grant select, insert, update, delete on public.sync_items to anon, authenticated;

-- Keep the server-side watermark moving on every upsert conflict/update.
create or replace function public.set_sync_items_updated_at()
returns trigger
language plpgsql
as $body$
begin
  new.updated_at = now();
  return new;
end;
$body$;

drop trigger if exists sync_items_set_updated_at on public.sync_items;
create trigger sync_items_set_updated_at
  before update on public.sync_items
  for each row execute function public.set_sync_items_updated_at();

commit;
