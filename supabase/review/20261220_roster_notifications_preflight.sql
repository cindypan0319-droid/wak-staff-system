-- Read only. The first five checks must be true. pg_net is optional.
select
  (select count(*) = 5 from information_schema.columns where table_schema='public'
   and table_name='profiles' and ((column_name='id' and udt_name='uuid')
    or column_name in ('role','full_name','is_active','single_login_token'))) as profiles_ready,
  (select count(*) = 3 from information_schema.columns where table_schema='public'
   and table_name='roster_weeks' and (column_name='store_id'
     or (column_name='week_start' and udt_name='date') or (column_name='published' and udt_name='bool'))) as weeks_ready,
  (select count(*) = 7 from information_schema.columns where table_schema='public' and table_name='shifts'
   and (column_name in ('id','store_id','shift_status','parent_shift_id')
     or (column_name='staff_id' and udt_name='uuid')
     or (column_name in ('shift_start','shift_end') and udt_name='timestamptz'))) as shifts_ready,
  exists(select from pg_roles where rolname='service_role' and rolbypassrls)
    and to_regprocedure('pg_catalog.gen_random_uuid()') is not null as server_ready,
  to_regclass('public.wak_roster_notices') is null and to_regclass('public.wak_roster_devices') is null
    and to_regclass('public.wak_roster_deliveries') is null and to_regclass('public.wak_roster_keys') is null
    as new_tables_available,
  exists(select from pg_extension where extname='pg_net') as optional_pg_net;
