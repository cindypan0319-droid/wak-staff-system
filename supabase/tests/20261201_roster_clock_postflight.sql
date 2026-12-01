BEGIN READ ONLY;
SELECT
  (SELECT relrowsecurity FROM pg_class WHERE oid=to_regclass('public.roster_staffing_changes')) AS staffing_rls_enabled,
  NOT has_table_privilege('authenticated','public.roster_staffing_changes','SELECT') AS staffing_server_only,
  NOT has_function_privilege('authenticated','public.wak_save_roster_staffing(uuid,text,date,jsonb,bigint)','EXECUTE') AS staffing_rpc_server_only,
  NOT has_function_privilege('authenticated',
    'public.wak_save_manual_work(uuid,uuid,timestamptz,timestamptz,bigint,text,numeric,bigint,bigint)','EXECUTE') AS manual_rpc_server_only,
  (SELECT coalesce(reloptions,'{}') @> ARRAY['security_invoker=true']
     FROM pg_class WHERE oid=to_regclass('public.wak_manual_work_records')) AS manual_view_uses_existing_rls,
  (SELECT count(*) FROM public.roster_staffing_changes) AS staffing_rows,
  (SELECT count(*) FROM public.work_periods WHERE source_type='MANUAL_NO_CLOCK' AND manual_hourly_rate IS NOT NULL) AS new_manual_rows;
COMMIT;
