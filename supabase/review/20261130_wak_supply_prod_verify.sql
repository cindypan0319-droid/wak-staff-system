-- READ ONLY. Expected: one enabled MOOROOLBARK record and all six checks true.
select s.store_id,s.version,s.enabled,
       (select not b.public and b.file_size_limit=12582912 from storage.buckets b where b.id='wak-supply-private-v1') as private_bucket,
       exists(select 1 from pg_policies where schemaname='storage' and tablename='objects'
         and policyname='wak_supply_private_server_only' and permissive='RESTRICTIVE') as server_only_storage,
       (select bool_and(c.relrowsecurity) from pg_class c where c.oid in
        ('public.wak_supply_store_state'::regclass,'public.wak_supply_invoice_links'::regclass)) as rls_enabled,
       not (has_table_privilege('authenticated','public.wak_supply_store_state','select')
         or has_table_privilege('anon','public.wak_supply_store_state','select')
         or has_table_privilege('authenticated','public.wak_supply_invoice_links','select')) as client_tables_closed,
       not (has_function_privilege('authenticated','public.wak_supply_save(uuid,bigint,jsonb,boolean,boolean)','execute')
         or has_function_privilege('anon','public.wak_supply_read(uuid)','execute')
         or has_function_privilege('authenticated','public.wak_supply_link_invoice(uuid,bigint,text,text)','execute')) as client_rpc_closed,
       has_function_privilege('service_role','public.wak_supply_read(uuid)','execute')
         and to_regprocedure('public.owner_invoice_series(date,date,text)') is not null as server_read_and_legacy_report_present
from public.wak_supply_store_state s;
