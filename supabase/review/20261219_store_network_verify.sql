-- Read-only. On first install expect 1 change (the existing network), 0 requests,
-- and true for every permission check. Does not expose addresses or codes.
select
  (select count(*) from public.wak_store_network_changes) as network_versions,
  (select count(*) from public.wak_store_network_requests) as requests,
  (select bool_and(relrowsecurity) from pg_class
   where oid in ('public.wak_store_network_changes'::regclass,
                 'public.wak_store_network_requests'::regclass)) as rls_enabled,
  (select bool_and(not has_table_privilege(r,t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE'))
     from unnest(array['anon','authenticated']) r
     cross join unnest(array['public.wak_store_network_changes','public.wak_store_network_requests']) t)
   as client_tables_closed,
  (select bool_and(not has_function_privilege(r,f,'EXECUTE'))
     from unnest(array['anon','authenticated']) r
     cross join unnest(array['public.wak_request_store_network(uuid,inet)',
                             'public.wak_review_store_network(uuid,text,uuid)']) f)
   as client_rpc_closed,
  has_table_privilege('service_role','public.wak_store_network_changes','SELECT')
    and not has_table_privilege('service_role','public.wak_store_network_changes','INSERT,UPDATE,DELETE,TRUNCATE')
    and not has_table_privilege('service_role','public.wak_store_network_requests','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
    and has_function_privilege('service_role','public.wak_request_store_network(uuid,inet)','EXECUTE')
    and has_function_privilege('service_role','public.wak_review_store_network(uuid,text,uuid)','EXECUTE')
   as server_permissions_ready;
