-- ============================================================================
-- Migration: user_profiles + Admin Role Sync
-- Run this in your Supabase Dashboard -> SQL Editor
-- ============================================================================

create schema if not exists private;

create table if not exists public.user_profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  full_name text,
  avatar_url text,
  role text not null default 'user' check (role in ('admin', 'user')),
  is_suspended boolean not null default false,
  banned_until timestamptz,
  joined_at timestamptz not null default now(),
  last_sign_in_at timestamptz,
  updated_at timestamptz not null default now()
);

-- Indexes for admin pagination, filtering, and search
create index if not exists idx_user_profiles_joined_at
  on public.user_profiles (joined_at desc);

create index if not exists idx_user_profiles_role
  on public.user_profiles (role);

create index if not exists idx_user_profiles_suspended
  on public.user_profiles (is_suspended);

create index if not exists idx_user_profiles_email_lower
  on public.user_profiles (lower(email));

-- Expose read-only access for authenticated users (writes occur via server service_role / auth trigger)
grant usage on schema public to authenticated;
grant select on table public.user_profiles to authenticated;

alter table public.user_profiles enable row level security;

drop policy if exists "Users can view own profile" on public.user_profiles;
create policy "Users can view own profile"
  on public.user_profiles
  for select
  to authenticated
  using ((select auth.uid()) = id);

drop policy if exists "Admins can view all profiles" on public.user_profiles;
create policy "Admins can view all profiles"
  on public.user_profiles
  for select
  to authenticated
  using (
    coalesce(((select auth.jwt()) -> 'app_metadata' ->> 'role'), 'user') = 'admin'
  );

-- Security-definer trigger kept inside private (unexposed) schema
create or replace function private.sync_user_profile_from_auth()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  derived_role text;
  derived_name text;
  derived_avatar text;
  is_banned boolean;
begin
  derived_role := case
    when lower(coalesce(new.email, '')) = 'vishal@mapsense.in' then 'admin'
    when coalesce(new.raw_app_meta_data ->> 'role', 'user') = 'admin' then 'admin'
    else 'user'
  end;

  derived_name := coalesce(
    nullif(trim(new.raw_user_meta_data ->> 'full_name'), ''),
    nullif(trim(new.raw_user_meta_data ->> 'name'), ''),
    split_part(coalesce(new.email, ''), '@', 1)
  );

  derived_avatar := coalesce(
    nullif(trim(new.raw_user_meta_data ->> 'avatar_url'), ''),
    nullif(trim(new.raw_user_meta_data ->> 'picture'), '')
  );

  is_banned := (
    coalesce((new.raw_app_meta_data ->> 'suspended')::boolean, false)
    or (new.banned_until is not null and new.banned_until > now())
  );

  insert into public.user_profiles (
    id,
    email,
    full_name,
    avatar_url,
    role,
    is_suspended,
    banned_until,
    joined_at,
    last_sign_in_at,
    updated_at
  )
  values (
    new.id,
    coalesce(new.email, ''),
    derived_name,
    derived_avatar,
    derived_role,
    is_banned,
    new.banned_until,
    coalesce(new.created_at, now()),
    new.last_sign_in_at,
    now()
  )
  on conflict (id) do update set
    email = excluded.email,
    full_name = excluded.full_name,
    avatar_url = excluded.avatar_url,
    role = excluded.role,
    is_suspended = excluded.is_suspended,
    banned_until = excluded.banned_until,
    last_sign_in_at = excluded.last_sign_in_at,
    updated_at = now();

  return new;
end;
$$;

drop trigger if exists on_auth_user_upsert_sync_profile on auth.users;
create trigger on_auth_user_upsert_sync_profile
  after insert or update on auth.users
  for each row
  execute function private.sync_user_profile_from_auth();

-- Mark bootstrap admin in auth.users.app_metadata so JWT carries role = 'admin'
update auth.users
set raw_app_meta_data = jsonb_set(
  coalesce(raw_app_meta_data, '{}'::jsonb),
  '{role}',
  '"admin"',
  true
)
where lower(coalesce(email, '')) = 'vishal@mapsense.in';

-- Backfill all existing auth.users into public.user_profiles
insert into public.user_profiles (
  id,
  email,
  full_name,
  avatar_url,
  role,
  is_suspended,
  banned_until,
  joined_at,
  last_sign_in_at,
  updated_at
)
select
  u.id,
  coalesce(u.email, ''),
  coalesce(
    nullif(trim(u.raw_user_meta_data ->> 'full_name'), ''),
    nullif(trim(u.raw_user_meta_data ->> 'name'), ''),
    split_part(coalesce(u.email, ''), '@', 1)
  ),
  coalesce(
    nullif(trim(u.raw_user_meta_data ->> 'avatar_url'), ''),
    nullif(trim(u.raw_user_meta_data ->> 'picture'), '')
  ),
  case
    when lower(coalesce(u.email, '')) = 'vishal@mapsense.in' then 'admin'
    when coalesce(u.raw_app_meta_data ->> 'role', 'user') = 'admin' then 'admin'
    else 'user'
  end,
  (
    coalesce((u.raw_app_meta_data ->> 'suspended')::boolean, false)
    or (u.banned_until is not null and u.banned_until > now())
  ),
  u.banned_until,
  coalesce(u.created_at, now()),
  u.last_sign_in_at,
  now()
from auth.users u
on conflict (id) do update set
  email = excluded.email,
  full_name = excluded.full_name,
  avatar_url = excluded.avatar_url,
  role = excluded.role,
  is_suspended = excluded.is_suspended,
  banned_until = excluded.banned_until,
  last_sign_in_at = excluded.last_sign_in_at,
  updated_at = now();
