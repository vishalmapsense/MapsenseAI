-- ============================================================================
-- Migration: account_view_permissions (Admin-Assigned Read-Only Profile Access)
-- Run this in your Supabase Dashboard -> SQL Editor
-- ============================================================================

create table if not exists public.account_view_permissions (
  viewer_user_id uuid not null references auth.users(id) on delete cascade,
  target_user_id uuid not null references auth.users(id) on delete cascade,
  granted_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint account_view_permissions_pkey primary key (viewer_user_id, target_user_id),
  constraint account_view_permissions_no_self check (viewer_user_id <> target_user_id)
);

-- Index FK columns for fast reverse lookups and cascade deletes
create index if not exists idx_account_view_permissions_target_user_id
  on public.account_view_permissions (target_user_id);

create index if not exists idx_account_view_permissions_granted_by
  on public.account_view_permissions (granted_by)
  where granted_by is not null;

-- Expose read-only access for authenticated users (writes occur via server service_role)
grant usage on schema public to authenticated;
grant select on table public.account_view_permissions to authenticated;

alter table public.account_view_permissions enable row level security;

drop policy if exists "Users can view own granted profile permissions" on public.account_view_permissions;
create policy "Users can view own granted profile permissions"
  on public.account_view_permissions
  for select
  to authenticated
  using ((select auth.uid()) = viewer_user_id);

drop policy if exists "Admins can view all profile permissions" on public.account_view_permissions;
create policy "Admins can view all profile permissions"
  on public.account_view_permissions
  for select
  to authenticated
  using (
    coalesce(((select auth.jwt()) -> 'app_metadata' ->> 'role'), 'user') = 'admin'
  );

-- Allow authenticated viewers to read user_profiles rows for profiles explicitly granted to them
do $$
begin
  if to_regclass('public.user_profiles') is not null then
    drop policy if exists "Users can view granted target profiles" on public.user_profiles;
    create policy "Users can view granted target profiles"
      on public.user_profiles
      for select
      to authenticated
      using (
        exists (
          select 1
          from public.account_view_permissions p
          where p.viewer_user_id = (select auth.uid())
            and p.target_user_id = user_profiles.id
        )
      );
  end if;
end $$;

-- Backfill any temporary fallback assignments stored in auth.users.raw_app_meta_data
insert into public.account_view_permissions (viewer_user_id, target_user_id)
select
  u.id as viewer_user_id,
  target.id as target_user_id
from auth.users u
cross join lateral jsonb_array_elements_text(
  case
    when jsonb_typeof(u.raw_app_meta_data -> 'allowed_profile_ids') = 'array'
      then u.raw_app_meta_data -> 'allowed_profile_ids'
    else '[]'::jsonb
  end
) as raw_target(val)
join auth.users target
  on target.id::text = raw_target.val
 and target.id <> u.id
on conflict (viewer_user_id, target_user_id) do nothing;

notify pgrst, 'reload schema';
