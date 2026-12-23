-- AM Tracker + AM Reader: shared single-user cloud storage foundation.
-- Run in Supabase SQL Editor. Safe to run again.
create table if not exists public.sync_items (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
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

drop policy if exists "Users can read their own sync items" on public.sync_items;
create policy "Users can read their own sync items"
  on public.sync_items for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can insert their own sync items" on public.sync_items;
create policy "Users can insert their own sync items"
  on public.sync_items for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can update their own sync items" on public.sync_items;
create policy "Users can update their own sync items"
  on public.sync_items for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can delete their own sync items" on public.sync_items;
create policy "Users can delete their own sync items"
  on public.sync_items for delete to authenticated
  using ((select auth.uid()) = user_id);

grant select, insert, update, delete on public.sync_items to authenticated;
revoke all on public.sync_items from anon;

-- Publish changes to Realtime, but do not fail if already present.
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
