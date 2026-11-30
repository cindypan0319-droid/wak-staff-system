-- WAK existing production project. Discovery only: no writes and no business rows.
-- Run the whole SELECT in Supabase SQL Editor and share the result after redacting secrets, if any.
with targets as (
  select c.oid, n.nspname as schema_name, c.relname as name, c.relkind as kind,
         c.relrowsecurity as rls, c.relforcerowsecurity as forced_rls
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r','p','v','m')
    and (
      (n.nspname = 'public' and (
        c.relname ~* '(store|branch|location|membership|profile|supplier|invoice|procurement|wak_supply|^wak_test_)'
        or c.relname in ('v_owner_daily_breakdown','v_owner_invoice_series','employee_locations')))
      or (n.nspname = 'storage' and c.relname in ('buckets','objects'))
    )
), functions as (
  select p.oid, n.nspname as schema_name, p.proname as name,
    pg_get_function_identity_arguments(p.oid) as arguments,
    pg_get_function_result(p.oid) as result_type,
    p.prosecdef as security_definer,
    array(select entry from unnest(p.proconfig) entry where entry like 'search_path=%') as search_path_settings
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.prokind = 'f'
    and p.proname ~* '(store|location|branch|membership|supplier|invoice|wak_supply|^wak_test_)'
)
select jsonb_pretty(jsonb_build_object(
  'relations', coalesce((select jsonb_agg(to_jsonb(t) - 'oid' order by t.schema_name,t.name) from targets t), '[]'::jsonb),
  'columns', coalesce((
    select jsonb_agg(jsonb_build_object('schema',c.table_schema,'table',c.table_name,'column',c.column_name,
      'type',c.data_type,'udt',c.udt_name,'nullable',c.is_nullable,'generated',c.is_generated,
      'has_default',c.column_default is not null) order by c.table_schema,c.table_name,c.ordinal_position)
    from information_schema.columns c join targets t on (c.table_schema,c.table_name) = (t.schema_name,t.name)
  ), '[]'::jsonb),
  'constraints', coalesce((
    select jsonb_agg(jsonb_build_object('table',k.conrelid::regclass::text,'name',k.conname,
      'definition',pg_get_constraintdef(k.oid,true)) order by k.conrelid::regclass::text,k.conname)
    from pg_constraint k
    where k.conrelid in (select oid from targets)
       or (k.contype = 'f' and k.confrelid in (select oid from targets where schema_name = 'public'))
  ), '[]'::jsonb),
  'indexes', coalesce((
    select jsonb_agg(to_jsonb(i) - 'tablespace' order by i.schemaname,i.tablename,i.indexname)
    from pg_indexes i join targets t on (i.schemaname,i.tablename) = (t.schema_name,t.name)
  ), '[]'::jsonb),
  'policies', coalesce((
    select jsonb_agg(to_jsonb(p) order by p.schemaname,p.tablename,p.policyname)
    from pg_policies p join targets t on (p.schemaname,p.tablename) = (t.schema_name,t.name)
  ), '[]'::jsonb),
  'table_grants', coalesce((
    select jsonb_agg(jsonb_build_object('schema',g.table_schema,'table',g.table_name,'role',g.grantee,'privilege',g.privilege_type)
      order by g.table_schema,g.table_name,g.grantee,g.privilege_type)
    from information_schema.table_privileges g join targets t on (g.table_schema,g.table_name) = (t.schema_name,t.name)
    where g.grantee in ('PUBLIC','anon','authenticated','service_role')
  ), '[]'::jsonb),
  'triggers', coalesce((
    select jsonb_agg(jsonb_build_object('table',tg.tgrelid::regclass::text,'name',tg.tgname,
      'enabled',tg.tgenabled,'definition',pg_get_triggerdef(tg.oid,true)) order by tg.tgrelid::regclass::text,tg.tgname)
    from pg_trigger tg where not tg.tgisinternal and tg.tgrelid in (select oid from targets where schema_name = 'public')
  ), '[]'::jsonb),
  'routines', coalesce((select jsonb_agg(to_jsonb(f) - 'oid' order by f.schema_name,f.name,f.arguments) from functions f), '[]'::jsonb),
  'invoice_routine_definitions', coalesce((
    select jsonb_agg(jsonb_build_object('signature', f.oid::regprocedure::text, 'definition', pg_get_functiondef(f.oid))
      order by f.name,f.arguments)
    from functions f where f.name in ('owner_invoices_list','owner_invoices_stats','owner_invoice_series')
  ), '[]'::jsonb),
  'invoice_views', coalesce((
    select jsonb_agg(jsonb_build_object('name',t.name,'definition',pg_get_viewdef(t.oid,true)) order by t.name)
    from targets t where t.schema_name = 'public' and t.kind in ('v','m')
      and (t.name ~* '(invoice|supplier)' or t.name = 'v_owner_daily_breakdown')
  ), '[]'::jsonb)
)) as wak_supply_schema_review;
