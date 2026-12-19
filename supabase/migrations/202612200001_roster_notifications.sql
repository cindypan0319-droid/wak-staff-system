-- WAK Mooroolbark. Run once after the read-only checks. No backfill or test sends.
begin;
set local lock_timeout = '5s';

create table public.wak_roster_notices (
  id uuid primary key default gen_random_uuid(),
  store_id text not null default 'MOOROOLBARK' check (store_id='MOOROOLBARK'),
  week_start date not null check (extract(dow from week_start)=4),
  staff_id uuid not null,
  event text not null check (event in ('published','changed')),
  batch bigint not null default txid_current(),
  created_at timestamptz not null default clock_timestamp(),
  read_at timestamptz,
  withdrawn_at timestamptz,
  wake uuid not null default gen_random_uuid() unique,
  unique(store_id,week_start,staff_id,batch)
);
create index wak_roster_personal_feed on public.wak_roster_notices(staff_id,created_at desc)
  where withdrawn_at is null;
create index wak_roster_week_feed on public.wak_roster_notices(store_id,week_start,created_at desc);

-- Private sender material. Initialized once on the server, never in browser code.
create table public.wak_roster_keys (
  singleton boolean primary key default true check (singleton),
  public_key text not null,
  private_key text not null
);
create table public.wak_roster_devices (
  id uuid primary key default gen_random_uuid(),
  staff_id uuid not null,
  endpoint text not null unique check (length(endpoint) between 15 and 1800),
  p256dh text not null,
  auth_key text not null,
  enabled boolean not null default true,
  updated_at timestamptz not null default clock_timestamp()
);
create index wak_roster_devices_staff on public.wak_roster_devices(staff_id) where enabled;
create table public.wak_roster_deliveries (
  notice_id uuid not null references public.wak_roster_notices(id),
  device_id uuid not null references public.wak_roster_devices(id),
  attempts integer not null default 0,
  retry_at timestamptz not null default clock_timestamp(),
  accepted_at timestamptz,
  failed_at timestamptz,
  primary key(notice_id,device_id)
);
create index wak_roster_pending on public.wak_roster_deliveries(retry_at)
  where accepted_at is null and failed_at is null;

alter table public.wak_roster_notices enable row level security;
alter table public.wak_roster_keys enable row level security;
alter table public.wak_roster_devices enable row level security;
alter table public.wak_roster_deliveries enable row level security;
revoke all on public.wak_roster_notices, public.wak_roster_keys, public.wak_roster_devices,
  public.wak_roster_deliveries from public, anon, authenticated, service_role;
grant select,update(read_at) on public.wak_roster_notices to service_role;
grant select,insert on public.wak_roster_keys to service_role;
grant select,insert,update on public.wak_roster_devices to service_role;
grant select,update(accepted_at,failed_at,retry_at) on public.wak_roster_deliveries to service_role;

-- Coalesce multiple rows from the same statement/transaction for one person.
create function public.wak_enqueue_roster(p_staff uuid, p_week date, p_event text)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare n public.wak_roster_notices;
begin
  if not exists(select from public.profiles where id=p_staff and is_active is true
                and role in ('STAFF','MANAGER','OWNER')) then return; end if;
  if not exists(select from public.roster_weeks where store_id='MOOROOLBARK'
                and week_start=p_week and published is true) then return; end if;
  insert into public.wak_roster_notices(staff_id,week_start,event) values (p_staff,p_week,p_event)
    on conflict (store_id,week_start,staff_id,batch) do nothing returning * into n;
  if not found then return; end if;
  insert into public.wak_roster_deliveries(notice_id,device_id)
    select n.id,d.id from public.wak_roster_devices d where d.staff_id=p_staff and d.enabled;
  if not found then return; end if;
  -- Optional post-commit wake-up. No names, shifts, endpoints or static keys in the request.
  -- The app also drains the durable queue after edits and on manager review.
  if exists(select from pg_extension where extname='pg_net') then
    begin
      execute 'select net.http_post(url:=$1, body:=$2, timeout_milliseconds:=15000)'
        using 'https://wak-staff-system.vercel.app/api/roster-dispatch',jsonb_build_object('wake',n.wake);
    exception when others then
      raise warning 'WAK roster wake-up deferred (%)',sqlstate;
    end;
  end if;
end $$;

create function public.wak_roster_publication_event()
returns trigger language plpgsql security definer set search_path=pg_catalog as $$
declare employee uuid;
begin
  if tg_op <> 'INSERT' and old.store_id='MOOROOLBARK' and old.published is true then
    if tg_op <> 'DELETE' and new.published is true and new.week_start=old.week_start
      and new.store_id=old.store_id then return null; end if;
    update public.wak_roster_notices set withdrawn_at=clock_timestamp()
      where store_id=old.store_id and week_start=old.week_start and withdrawn_at is null;
  end if;
  if tg_op='DELETE' or new.store_id <> 'MOOROOLBARK' or new.published is not true then return null; end if;
  for employee in select distinct staff_id from public.shifts
      where store_id=new.store_id
        and shift_start >= (new.week_start::timestamp at time zone 'Australia/Melbourne')
        and shift_start < ((new.week_start+7)::timestamp at time zone 'Australia/Melbourne')
        and coalesce(shift_status::text,'SCHEDULED') in ('SCHEDULED','WORKED','COVERED')
  loop
    perform public.wak_enqueue_roster(employee,new.week_start,'published');
  end loop;
  return null;
end $$;

create function public.wak_roster_shift_event()
returns trigger language plpgsql security definer set search_path=pg_catalog as $$
declare
  item public.shifts;
  original public.shifts;
  local_day date;
  thu date;
  item_id bigint;
begin
  -- Payroll/rate edits and attendance-only flags are not changes to the plan.
  if tg_op='UPDATE' and
    (old.store_id,old.staff_id,old.shift_start,old.shift_end,old.parent_shift_id,
     coalesce(old.shift_status::text,'SCHEDULED')='CANCELLED') is not distinct from
    (new.store_id,new.staff_id,new.shift_start,new.shift_end,new.parent_shift_id,
     coalesce(new.shift_status::text,'SCHEDULED')='CANCELLED')
  then return null; end if;
  -- Visit both sides of a move. A reassignment notifies both employees.
  for item_id in 1..2 loop
    if item_id=1 then
      if tg_op='INSERT' then continue; end if;
      item:=old;
    else
      if tg_op='DELETE' then continue; end if;
      item:=new;
    end if;
    if item.store_id is distinct from 'MOOROOLBARK' or item.shift_status::text='CANCELLED' then continue; end if;
    local_day:=(item.shift_start at time zone 'Australia/Melbourne')::date;
    thu:=local_day-((extract(dow from local_day)::int+3)%7);
    perform public.wak_enqueue_roster(item.staff_id,thu,'changed');
    if item.parent_shift_id is not null then
      select * into original from public.shifts where store_id=item.store_id and id=item.parent_shift_id;
      if found then
        local_day:=(original.shift_start at time zone 'Australia/Melbourne')::date;
        perform public.wak_enqueue_roster(original.staff_id,local_day-((extract(dow from local_day)::int+3)%7),'changed');
      end if;
    end if;
  end loop;
  return null;
end $$;

-- Lease a device delivery once, even when a post-commit hook and the app both wake it.
create function public.wak_claim_roster_push(p_wake uuid, p_actor uuid)
returns table(notice_id uuid,device_id uuid,staff_id uuid,endpoint text,p256dh text,auth_key text,
              event text,attempts integer)
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if p_wake is null and not exists(select from public.profiles where id=p_actor
     and is_active is true and role in ('MANAGER','OWNER')) then
    raise exception 'Access denied' using errcode='42501';
  end if;
  return query
    with todo as (
      select j.notice_id,j.device_id,n.staff_id,d.endpoint,d.p256dh,d.auth_key,n.event
      from public.wak_roster_deliveries j
      join public.wak_roster_notices n on n.id=j.notice_id
      join public.wak_roster_devices d on d.id=j.device_id and d.staff_id=n.staff_id and d.enabled
      join public.profiles a on a.id=n.staff_id and a.is_active is true and a.role in ('STAFF','MANAGER','OWNER')
      where (p_wake is null or n.wake=p_wake) and n.withdrawn_at is null and n.read_at is null
        and n.created_at>now()-interval '24 hours'
        and j.accepted_at is null and j.failed_at is null and j.attempts<4 and j.retry_at<=clock_timestamp()
      order by j.retry_at,j.notice_id limit 30 for update of j skip locked
    )
    update public.wak_roster_deliveries j
      set attempts=j.attempts+1,retry_at=clock_timestamp()+interval '2 minutes'
      from todo t where j.notice_id=t.notice_id and j.device_id=t.device_id
      returning t.notice_id,t.device_id,t.staff_id,t.endpoint,t.p256dh,t.auth_key,t.event,j.attempts;
end $$;

revoke all on function public.wak_enqueue_roster(uuid,date,text), public.wak_roster_publication_event(),
  public.wak_roster_shift_event(), public.wak_claim_roster_push(uuid,uuid)
  from public,anon,authenticated,service_role;
grant execute on function public.wak_claim_roster_push(uuid,uuid) to service_role;
create trigger wak_roster_publish_alerts after insert or update or delete on public.roster_weeks
  for each row execute function public.wak_roster_publication_event();
create trigger wak_roster_shift_alerts after insert or delete or update of store_id,staff_id,shift_start,
  shift_end,shift_status,parent_shift_id on public.shifts
  for each row execute function public.wak_roster_shift_event();
notify pgrst,'reload schema';
commit;
