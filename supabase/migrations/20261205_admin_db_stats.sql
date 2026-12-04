-- ============================================================================
-- Migration: Admin Database & Storage Size Stats RPC
-- Run this in your Supabase Dashboard -> SQL Editor
-- ============================================================================

create schema if not exists private;

-- Keep private schema hidden from public API roles; allow server-only service_role
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to service_role;

create or replace function private.get_database_stats_internal()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  total_db_bytes bigint := 0;
  app_tables_bytes bigint := 0;
  auth_bytes bigint := 0;
  storage_meta_bytes bigint := 0;
  storage_objects_bytes bigint := 0;
  tables_json jsonb := '[]'::jsonb;
  buckets_json jsonb := '[]'::jsonb;
begin
  select pg_catalog.pg_database_size(pg_catalog.current_database())
  into total_db_bytes;

  select
    coalesce(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'tableName', t.table_name,
          'totalBytes', t.total_bytes,
          'tableBytes', t.table_bytes,
          'indexBytes', t.index_bytes,
          'rowCount', t.row_count
        )
        order by t.total_bytes desc, t.table_name asc
      ),
      '[]'::jsonb
    ),
    coalesce(sum(t.total_bytes), 0)::bigint
  into tables_json, app_tables_bytes
  from (
    select
      c.relname::text as table_name,
      pg_catalog.pg_total_relation_size(c.oid)::bigint as total_bytes,
      pg_catalog.pg_table_size(c.oid)::bigint as table_bytes,
      pg_catalog.pg_indexes_size(c.oid)::bigint as index_bytes,
      greatest(pg_catalog.pg_stat_get_live_tuples(c.oid), 0)::bigint as row_count
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind = 'r'
  ) t;

  select coalesce(sum(pg_catalog.pg_total_relation_size(c.oid)), 0)::bigint
  into auth_bytes
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'auth'
    and c.relkind = 'r';

  select coalesce(sum(pg_catalog.pg_total_relation_size(c.oid)), 0)::bigint
  into storage_meta_bytes
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'storage'
    and c.relkind = 'r';

  if pg_catalog.to_regclass('storage.buckets') is not null
     and pg_catalog.to_regclass('storage.objects') is not null then
    select
      coalesce(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'bucketId', b.bucket_id,
            'fileCount', b.file_count,
            'bytes', b.bytes
          )
          order by b.bytes desc, b.bucket_id asc
        ),
        '[]'::jsonb
      ),
      coalesce(sum(b.bytes), 0)::bigint
    into buckets_json, storage_objects_bytes
    from (
      select
        bk.id::text as bucket_id,
        count(o.id)::bigint as file_count,
        coalesce(
          sum(
            case
              when (o.metadata ->> 'size') ~ '^[0-9]+$'
                then (o.metadata ->> 'size')::bigint
              else 0
            end
          ),
          0
        )::bigint as bytes
      from storage.buckets bk
      left join storage.objects o on o.bucket_id = bk.id
      group by bk.id
    ) b;
  end if;

  return pg_catalog.jsonb_build_object(
    'totalDatabaseBytes', total_db_bytes,
    'appTablesBytes', app_tables_bytes,
    'authBytes', auth_bytes,
    'storageMetaBytes', storage_meta_bytes,
    'storageBytes', storage_objects_bytes,
    'tables', tables_json,
    'storageBuckets', buckets_json,
    'measuredAt', pg_catalog.now()
  );
end;
$$;

-- Public PostgREST entry point: SECURITY INVOKER + strict service_role-only grant
create or replace function public.admin_get_database_stats()
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if current_user not in ('service_role', 'postgres', 'supabase_admin') then
    raise exception 'Forbidden: service_role required' using errcode = '42501';
  end if;

  return private.get_database_stats_internal();
end;
$$;

revoke all on function private.get_database_stats_internal() from public, anon, authenticated;
grant execute on function private.get_database_stats_internal() to service_role;

revoke all on function public.admin_get_database_stats() from public, anon, authenticated;
grant execute on function public.admin_get_database_stats() to service_role;

notify pgrst, 'reload schema';
