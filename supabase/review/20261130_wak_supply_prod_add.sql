-- ADDITIVE ONLY. Run in the existing WAK project after the read-only preflight and backup review.
-- Does not modify supplier_invoices, profiles, their RLS, triggers, the report RPCs, or existing buckets.
begin;
set local lock_timeout = '5s';
do $check$
begin
  if to_regclass('public.profiles') is null or to_regclass('public.supplier_invoices') is null
     or not exists (select 1 from information_schema.columns where table_schema='public' and table_name='supplier_invoices' and column_name='id' and data_type='bigint')
     or not exists (select 1 from information_schema.columns where table_schema='public' and table_name='supplier_invoices' and column_name='store_id' and data_type='text')
     or to_regprocedure('public.owner_invoice_series(date,date,text)') is null
  then raise exception 'Expected verified WAK schema; stop without applying'; end if;
  if exists(select 1 from storage.buckets where id='wak-supply-private-v1')
  then raise exception 'Procurement bucket already exists; stop and inspect'; end if;
end
$check$;

create table public.wak_supply_store_state (
  store_id text primary key check (store_id = 'MOOROOLBARK'),
  version bigint not null default 0 check (version >= 0),
  enabled boolean not null default true,
  manifest jsonb,
  imported_at timestamptz,
  updated_at timestamptz,
  updated_by uuid
);
insert into public.wak_supply_store_state(store_id) values ('MOOROOLBARK');

create table public.wak_supply_invoice_links (
  store_id text not null references public.wak_supply_store_state(store_id),
  document_id text not null,
  legacy_invoice_id bigint not null unique,
  legacy_snapshot jsonb not null,
  reconciliation_note text,
  linked_by uuid not null,
  linked_at timestamptz not null default now(),
  primary key (store_id, document_id)
);
-- No FK into supplier_invoices: it would change existing delete/edit behaviour.
-- A missing/changed legacy row is flagged at read time, never silently reposted.
alter table public.wak_supply_store_state enable row level security;
alter table public.wak_supply_invoice_links enable row level security;
revoke all on public.wak_supply_store_state, public.wak_supply_invoice_links from public, anon, authenticated, service_role;
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values ('wak-supply-private-v1','wak-supply-private-v1',false,12582912,array['image/jpeg','image/png','application/pdf','application/octet-stream']);
-- An existing or future permissive storage policy cannot expose this bucket to browser roles.
-- Other buckets evaluate true here, so their existing rules are unchanged.
create policy wak_supply_private_server_only on storage.objects as restrictive for all to anon,authenticated
  using (bucket_id is distinct from 'wak-supply-private-v1') with check (bucket_id is distinct from 'wak-supply-private-v1');

create function public.wak_supply_actor_role(p_actor uuid) returns text
language plpgsql stable security definer set search_path='' as $$
declare actor_role text;
begin
  select p.role::text into actor_role from public.profiles p
    where p.id=p_actor and p.is_active=true and p.role::text in ('OWNER','MANAGER');
  if actor_role is null then raise exception using errcode='42501',message='Supply access denied'; end if;
  return actor_role;
end $$;

create function public.wak_supply_legacy_snapshot(r public.supplier_invoices) returns jsonb
language sql stable set search_path='' as $$
  select jsonb_build_object('store',r.store_id,'supplier',r.supplier_name,'number',r.invoice_number,
    'date',r.invoice_date,'category',r.category,'amount',r.amount,'tax',r.tax)
$$;

create function public.wak_supply_read(p_actor uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare current_store public.wak_supply_store_state%rowtype; actor_role text; links jsonb;
begin
  actor_role := public.wak_supply_actor_role(p_actor);
  select * into strict current_store from public.wak_supply_store_state where enabled;
  if not exists(select 1 from storage.buckets b where b.id='wak-supply-private-v1' and b.public=false)
  then raise exception 'Procurement storage is not private or is missing'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('documentId',l.document_id,
    'invoiceId',l.legacy_invoice_id::text,'linkedAt',l.linked_at,
    'status',case when r.id is null then 'missing'
      when public.wak_supply_legacy_snapshot(r) is distinct from l.legacy_snapshot or exists(
        select 1 from public.supplier_invoices d where d.id<>r.id
          and (d.store_id=l.store_id or nullif(btrim(d.store_id),'') is null)
          and regexp_replace(lower(btrim(d.supplier_name)),'[[:space:]]+',' ','g')=regexp_replace(lower(btrim(r.supplier_name)),'[[:space:]]+',' ','g')
          and regexp_replace(lower(btrim(d.invoice_number)),'[[:space:]-]+','','g')=regexp_replace(lower(btrim(r.invoice_number)),'[[:space:]-]+','','g')
      ) then 'changed' else 'linked' end)), '[]'::jsonb)
    into links from public.wak_supply_invoice_links l
    left join public.supplier_invoices r on r.id=l.legacy_invoice_id
    where l.store_id=current_store.store_id;
  return jsonb_build_object('store',current_store.store_id,'version',current_store.version,'role',actor_role,
    'manifest',current_store.manifest,'links',links,'schema','wak-supply-prod-v1');
end $$;

create function public.wak_supply_save(p_actor uuid,p_expected bigint,p_manifest jsonb,p_import boolean,p_owner_required boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.wak_supply_store_state%rowtype; actor_role text; asset jsonb; doc jsonb; existing jsonb; ref record;
begin
  select * into strict s from public.wak_supply_store_state where enabled for update;
  actor_role := public.wak_supply_actor_role(p_actor);
  if (p_import or p_owner_required) and actor_role <> 'OWNER'
  then raise exception using errcode='42501',message='Owner access required'; end if;
  if s.version <> p_expected or (p_import and (s.version <> 0 or s.imported_at is not null))
  then raise exception using errcode='40001',message='Stale procurement version'; end if;
  if octet_length(p_manifest::text)>2097152 or jsonb_typeof(p_manifest->'state') is distinct from 'object'
    or jsonb_typeof(p_manifest->'assets') is distinct from 'array'
    or jsonb_typeof(p_manifest#>'{state,invoices}') is distinct from 'array' then
    raise exception using errcode='22023',message='Invalid procurement payload';
  end if;
  if p_manifest#>'{state,legacy}' is distinct from '[]'::jsonb or
     (p_import and p_manifest#>'{state,invoices}' is distinct from '[]'::jsonb)
  then raise exception using errcode='22023',message='Legacy costs and browser invoices are not importable'; end if;
  for doc in select value from jsonb_array_elements(p_manifest#>'{state,invoices}') loop
    if doc ? 'cost' or doc->>'source'='mock' or doc->>'store' is distinct from s.store_id
    then raise exception using errcode='22023',message='Unexpected invoice cost, source or store'; end if;
  end loop;
  for ref in select document_id from public.wak_supply_invoice_links where store_id=s.store_id loop
    select value into existing from jsonb_array_elements(s.manifest#>'{state,invoices}') where value->>'id'=ref.document_id;
    select value into doc from jsonb_array_elements(p_manifest#>'{state,invoices}') where value->>'id'=ref.document_id;
    if doc is null or
       (doc - array['audit','payment','lines','orderReview']) is distinct from (existing - array['audit','payment','lines','orderReview']) or
       (p_manifest#>array['state','invoicePhotos',ref.document_id]) is distinct from (s.manifest#>array['state','invoicePhotos',ref.document_id])
    then raise exception using errcode='22023',message='A linked invoice header or original was changed'; end if;
  end loop;
  for asset in select value from jsonb_array_elements(p_manifest->'assets') loop
    if not exists (select 1 from storage.objects o where o.bucket_id='wak-supply-private-v1'
      and o.name=s.store_id||'/'||(asset->>'id') and o.metadata->>'size'=asset->>'size'
      and o.metadata->>'mimetype'=asset->>'type')
    then raise exception using errcode='22023',message='A private file is missing or differs from its metadata'; end if;
  end loop;
  update public.wak_supply_store_state set version=s.version+1,
    manifest=jsonb_set(p_manifest,'{state,version}',to_jsonb(s.version+1)),updated_at=now(),updated_by=p_actor,
    imported_at=case when p_import then now() else imported_at end where store_id=s.store_id;
  return public.wak_supply_read(p_actor);
end $$;

create function public.wak_supply_link_invoice(p_actor uuid,p_expected bigint,p_document text,p_reason text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare s public.wak_supply_store_state%rowtype; doc jsonb; match_count bigint; matched_id bigint; old public.supplier_invoices%rowtype;
  supp text; invno text;
begin
  select * into strict s from public.wak_supply_store_state where enabled for update;
  if public.wak_supply_actor_role(p_actor)<>'OWNER' then raise exception using errcode='42501',message='Owner access required'; end if;
  if s.version<>p_expected then raise exception using errcode='40001',message='Stale procurement version'; end if;
  if exists (select 1 from public.wak_supply_invoice_links where store_id=s.store_id and document_id=p_document)
  then return public.wak_supply_read(p_actor); end if;
  select value into doc from jsonb_array_elements(s.manifest#>'{state,invoices}') where value->>'id'=p_document;
  if doc is null or doc->>'store' is distinct from s.store_id or doc->>'kind' is distinct from 'invoice'
    or doc->>'scan' is distinct from 'review' or coalesce(doc->>'source','') not in ('manual','pdf_text')
    or doc#>>'{recognition,provider}'='mock' or length(coalesce(p_reason,''))>500
    or doc->>'currency' is distinct from 'AUD' or doc->>'date' is null or doc->>'total' is null or doc->>'gst' is null
  then raise exception using errcode='22023',message='Save a reviewed real AUD invoice first'; end if;
  supp:=regexp_replace(lower(btrim(doc->>'supplier')),'[[:space:]]+',' ','g');
  invno:=regexp_replace(lower(btrim(doc->>'number')),'[[:space:]-]+','','g');
  if coalesce(supp,'')='' or coalesce(invno,'') in ('','__setup_supplier_category__')
  then raise exception using errcode='22023',message='Supplier and invoice number are required'; end if;
  select count(*),min(id) into match_count,matched_id from public.supplier_invoices i
    where (i.store_id=s.store_id or nullif(btrim(i.store_id),'') is null)
    and regexp_replace(lower(btrim(i.supplier_name)),'[[:space:]]+',' ','g')=supp
    and regexp_replace(lower(btrim(i.invoice_number)),'[[:space:]-]+','','g')=invno;
  if match_count<>1 then raise exception using errcode='22023',message='No unique existing invoice to link'; end if;
  select * into old from public.supplier_invoices where id=matched_id;
  if old.store_id is distinct from s.store_id or old.invoice_date is distinct from (doc->>'date')::date
    or old.amount is distinct from (doc->>'total')::numeric or old.tax is distinct from (doc->>'gst')::numeric
    or old.category is distinct from doc->>'category' then
    raise exception using errcode='22023',message='Existing invoice store, date, amount, GST or category differs';
  end if;
  insert into public.wak_supply_invoice_links(store_id,document_id,legacy_invoice_id,legacy_snapshot,linked_by,reconciliation_note)
    values(s.store_id,p_document,old.id,public.wak_supply_legacy_snapshot(old),p_actor,nullif(btrim(p_reason),''));
  update public.wak_supply_store_state set version=s.version+1, manifest=jsonb_set(s.manifest,'{state,version}',to_jsonb(s.version+1)),
    updated_at=now(),updated_by=p_actor where store_id=s.store_id;
  return public.wak_supply_read(p_actor);
end $$;

revoke all on function public.wak_supply_actor_role(uuid),public.wak_supply_legacy_snapshot(public.supplier_invoices),
  public.wak_supply_read(uuid),public.wak_supply_save(uuid,bigint,jsonb,boolean,boolean),
  public.wak_supply_link_invoice(uuid,bigint,text,text) from public,anon,authenticated,service_role;
grant execute on function public.wak_supply_read(uuid),public.wak_supply_save(uuid,bigint,jsonb,boolean,boolean),
  public.wak_supply_link_invoice(uuid,bigint,text,text) to service_role;
commit;
