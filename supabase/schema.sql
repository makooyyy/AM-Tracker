-- AM Tracker + AM Reader: shared single-user cloud storage.
-- Firebase Auth is the identity provider; Firebase UID is a TEXT claim.
-- Run on a fresh Supabase project. For an existing UUID-based table, run
-- firebase-auth-migration.sql instead.
create table if not exists public.sync_items (
  user_id text not null default (auth.jwt()->>'sub'),
  kind text not null check (kind in (
    'title', 'awards', 'progress', 'profile', 'activity_log',
    'reader_title', 'reader_notification', 'settings', 'sync_meta'
  )),
  item_id text not null,
  payload jsonb not null default '{}'::jsonb,
  deleted boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (user_id, kind, item_id)
);

create index if not exists sync_items_user_updated_idx
  on public.sync_items (user_id, updated_at desc);
create index if not exists sync_items_user_kind_idx
  on public.sync_items (user_id, kind);

alter table public.sync_items enable row level security;
alter table public.sync_items force row level security;

-- Firebase ID tokens omit a role claim by default, so Supabase maps them to `anon`.
-- This is not anonymous table access: every policy below requires the exact Firebase
-- issuer, audience and subject. Requests with only the publishable key match nothing.
drop policy if exists "Users can read their own sync items" on public.sync_items;
create policy "Users can read their own sync items"
  on public.sync_items for select to anon, authenticated
  using (
    (select auth.jwt()->>'iss') = 'https://securetoken.google.com/am--tracker-41212'
    and (select auth.jwt()->>'aud') = 'am--tracker-41212'
    and (select auth.jwt()->>'sub') = user_id
  );

drop policy if exists "Users can insert their own sync items" on public.sync_items;
create policy "Users can insert their own sync items"
  on public.sync_items for insert to anon, authenticated
  with check (
    (select auth.jwt()->>'iss') = 'https://securetoken.google.com/am--tracker-41212'
    and (select auth.jwt()->>'aud') = 'am--tracker-41212'
    and (select auth.jwt()->>'sub') = user_id
  );

drop policy if exists "Users can update their own sync items" on public.sync_items;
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

drop policy if exists "Users can delete their own sync items" on public.sync_items;
create policy "Users can delete their own sync items"
  on public.sync_items for delete to anon, authenticated
  using (
    (select auth.jwt()->>'iss') = 'https://securetoken.google.com/am--tracker-41212'
    and (select auth.jwt()->>'aud') = 'am--tracker-41212'
    and (select auth.jwt()->>'sub') = user_id
  );

revoke all on public.sync_items from anon;
grant select, insert, update, delete on public.sync_items to anon, authenticated;

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'sync_items'
  ) then
    alter publication supabase_realtime add table public.sync_items;
  end if;
end $$;

alter table public.sync_items replica identity full;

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
