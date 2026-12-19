-- Read-only. Expect TRUE for all six checks before first installation.
select
  (select count(*) = 5 from information_schema.columns
   where table_schema='public' and table_name='profiles'
   and ((column_name='id' and udt_name='uuid') or (column_name='is_active' and udt_name='bool')
        or column_name in ('role','full_name','single_login_token'))) as profiles_ready,
  exists(select 1 from public.profiles where role='OWNER' and is_active is true) as active_owner,
  (select count(*)=3 from pg_roles where rolname in ('anon','authenticated','service_role')
   and (rolname <> 'service_role' or rolbypassrls)) as roles_ready,
  to_regprocedure('pg_catalog.gen_random_uuid()') is not null as uuid_ready,
  to_regclass('public.wak_store_network_changes') is null
    and to_regclass('public.wak_store_network_requests') is null as tables_available,
  not exists(select 1 from pg_proc where pronamespace='public'::regnamespace
    and proname in ('wak_request_store_network','wak_review_store_network')) as functions_available;
