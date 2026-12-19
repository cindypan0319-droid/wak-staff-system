-- Run the matching preflight first. First install only, before switching the app.
-- No changes to profiles, attendance, cash-up, payroll or store records.
begin;

create table public.wak_store_network_changes (
  id bigint generated always as identity primary key,
  store_id text not null check (store_id = 'MOOROOLBARK'),
  ip inet not null check (masklen(ip) = case family(ip) when 4 then 32 else 128 end),
  changed_at timestamptz not null default clock_timestamp(),
  changed_by uuid,
  approved_name text,
  requested_by uuid,
  requested_at timestamptz,
  request_id uuid unique,
  check ((changed_by is null and request_id is null and requested_by is null and requested_at is null)
      or (changed_by is not null and request_id is not null and requested_by is not null and requested_at is not null))
);

-- Preserve the previous application's single approved IP. Never seed a reported candidate.
insert into public.wak_store_network_changes(store_id, ip) values ('MOOROOLBARK', '144.139.237.2');

-- One short-lived request per signed-in person. No grant of access on submission.
create table public.wak_store_network_requests (
  actor uuid primary key,
  id uuid not null unique default gen_random_uuid(),
  code text not null unique default upper(left(gen_random_uuid()::text,8)),
  ip inet not null check (masklen(ip) = case family(ip) when 4 then 32 else 128 end),
  base_id bigint not null references public.wak_store_network_changes(id),
  created_at timestamptz not null default clock_timestamp()
);

alter table public.wak_store_network_changes enable row level security;
alter table public.wak_store_network_requests enable row level security;
revoke all on public.wak_store_network_changes, public.wak_store_network_requests
  from public, anon, authenticated, service_role;
revoke all on sequence public.wak_store_network_changes_id_seq from public, anon, authenticated, service_role;
grant select on public.wak_store_network_changes to service_role;

create function public.wak_request_store_network(p_actor uuid, p_ip inet)
returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
declare
  current_row public.wak_store_network_changes;
  ticket public.wak_store_network_requests;
begin
  -- The WAK server supplies both the authenticated actor and observed address.
  perform 1 from public.profiles where id=p_actor and is_active is true
    and role in ('STAFF','MANAGER','OWNER') for share;
  if not found then raise exception 'NETWORK_DENIED' using errcode='42501'; end if;
  if p_ip is null or masklen(p_ip) <> (case family(p_ip) when 4 then 32 else 128 end)
     or (family(p_ip)=4 and p_ip <<= any(array[
       '0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16','172.16.0.0/12',
       '192.0.0.0/24','192.0.2.0/24','192.88.99.0/24','192.168.0.0/16','198.18.0.0/15',
       '198.51.100.0/24','203.0.113.0/24','224.0.0.0/3']::inet[]))
     or (family(p_ip)=6 and (not (p_ip <<= '2000::/3'::inet)
         or p_ip <<= any(array['2001:db8::/32','2001::/23','2002::/16','3fff::/20']::inet[])))
  then raise exception 'NETWORK_ADDRESS_INVALID'; end if;

  perform pg_advisory_xact_lock(hashtextextended('wak-network|MOOROOLBARK',0));
  select * into strict current_row from public.wak_store_network_changes
    where store_id='MOOROOLBARK' order by id desc limit 1;
  if current_row.ip=p_ip then raise exception 'NETWORK_ALREADY_ACTIVE'; end if;

  delete from public.wak_store_network_requests
    where created_at <= clock_timestamp()-interval '15 minutes' or base_id <> current_row.id;
  select * into ticket from public.wak_store_network_requests where actor=p_actor;
  if not found or ticket.ip <> p_ip then
    delete from public.wak_store_network_requests where actor=p_actor;
    insert into public.wak_store_network_requests(actor,ip,base_id)
      values (p_actor,p_ip,current_row.id) returning * into ticket;
  end if;
  return jsonb_build_object('code',ticket.code,'expiresAt',ticket.created_at+interval '15 minutes');
end $$;

-- Preview by code; approval additionally requires the unique ID from that preview.
-- Neither step accepts a replacement IP. The reviewed record is bound to the
-- current configuration and the original requester must still have access.
create function public.wak_review_store_network(p_actor uuid, p_code text, p_request_id uuid)
returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
declare
  current_row public.wak_store_network_changes;
  ticket public.wak_store_network_requests;
  owner_name text;
  requester_name text;
  saved public.wak_store_network_changes;
begin
  select full_name into owner_name from public.profiles where id=p_actor
    and is_active is true and role='OWNER' for share;
  if not found then raise exception 'NETWORK_DENIED' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended('wak-network|MOOROOLBARK',0));
  select * into strict current_row from public.wak_store_network_changes
    where store_id='MOOROOLBARK' order by id desc limit 1;
  select * into ticket from public.wak_store_network_requests
    where code=p_code and base_id=current_row.id
    and created_at > clock_timestamp()-interval '15 minutes'
    and (p_request_id is null or id=p_request_id) for update;
  if not found then raise exception 'NETWORK_REQUEST_STALE'; end if;
  select full_name into requester_name from public.profiles where id=ticket.actor
    and is_active is true and role in ('STAFF','MANAGER','OWNER') for share;
  if not found then raise exception 'NETWORK_REQUEST_STALE'; end if;
  if p_request_id is null then
    return jsonb_build_object('requestId',ticket.id,'requestedBy',coalesce(nullif(trim(requester_name),''),'WAK user'),
      'requestedAt',ticket.created_at,'expiresAt',ticket.created_at+interval '15 minutes',
      'previousIp',host(current_row.ip),'ip',host(ticket.ip));
  end if;
  if ticket.created_at <= clock_timestamp()-interval '15 minutes' then
    raise exception 'NETWORK_REQUEST_STALE';
  end if;
  insert into public.wak_store_network_changes
    (store_id, ip, changed_by, approved_name, requested_by, requested_at, request_id)
    values (current_row.store_id,ticket.ip,p_actor,coalesce(nullif(trim(owner_name),''),'Owner'),
            ticket.actor,ticket.created_at,ticket.id) returning * into saved;
  -- All previous codes are now stale, including other devices' pending requests.
  delete from public.wak_store_network_requests where base_id=current_row.id;
  return jsonb_build_object('id',saved.id,'ip',host(saved.ip),'changed_at',saved.changed_at,
    'approved_name',saved.approved_name);
end $$;

revoke all on function public.wak_request_store_network(uuid,inet),
  public.wak_review_store_network(uuid,text,uuid) from public, anon, authenticated, service_role;
grant execute on function public.wak_request_store_network(uuid,inet),
  public.wak_review_store_network(uuid,text,uuid) to service_role;
notify pgrst, 'reload schema';
commit;
