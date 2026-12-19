-- Emergency pause. Does not delete shifts, subscriptions, history or key material.
-- Already accepted push messages cannot be recalled.
begin;
set local lock_timeout = '5s';
alter table public.roster_weeks disable trigger wak_roster_publish_alerts;
alter table public.shifts disable trigger wak_roster_shift_alerts;
revoke execute on function public.wak_claim_roster_push(uuid,uuid) from service_role;
revoke all on public.wak_roster_notices,public.wak_roster_devices,public.wak_roster_keys,
  public.wak_roster_deliveries from service_role;
notify pgrst,'reload schema';
commit;
-- To resume, restore the service_role grants from the migration, enable only
-- these two triggers and run the verification. Do not replay old roster writes.
