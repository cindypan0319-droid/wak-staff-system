-- Read-only verification. No test shifts, notification codes, or customer data.
with tables as (
  select oid,relrowsecurity from pg_class where relnamespace='public'::regnamespace and relname in
  ('wak_roster_notices','wak_roster_devices','wak_roster_keys','wak_roster_deliveries')
)
select (select count(*)=4 and bool_and(relrowsecurity) from tables) as tables_protected,
  (select bool_and(not has_table_privilege(r,oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE'))
     from tables cross join unnest(array['anon','authenticated']) r) as client_tables_closed,
  (select count(*)=8 and bool_and(not has_function_privilege(r,p.oid,'EXECUTE'))
     from pg_proc p cross join unnest(array['anon','authenticated']) r
     where pronamespace='public'::regnamespace and proname in
     ('wak_claim_roster_push','wak_enqueue_roster','wak_roster_shift_event','wak_roster_publication_event')) as client_rpc_closed,
  (select count(*)=2 from pg_trigger where tgenabled='O' and
    ((tgrelid='public.roster_weeks'::regclass and tgname='wak_roster_publish_alerts') or
     (tgrelid='public.shifts'::regclass and tgname='wak_roster_shift_alerts'))) as triggers_ready,
  has_function_privilege('service_role','public.wak_claim_roster_push(uuid,uuid)','EXECUTE')
    and has_column_privilege('service_role','public.wak_roster_notices','read_at','UPDATE')
    and has_table_privilege('service_role','public.wak_roster_keys','SELECT') as server_ready,
  exists(select from pg_extension where extname='pg_net') as optional_pg_net;
