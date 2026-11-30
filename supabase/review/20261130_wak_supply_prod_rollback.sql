-- Disable WAK_SUPPLY_ENABLED in the original app first. Preserve all tables, records and private files.
begin;
update public.wak_supply_store_state set enabled=false where store_id='MOOROOLBARK';
revoke execute on function public.wak_supply_read(uuid),public.wak_supply_save(uuid,bigint,jsonb,boolean,boolean),
  public.wak_supply_link_invoice(uuid,bigint,text,text) from service_role;
commit;
-- Leave the procurement bucket's client-deny policy in place so stored files stay private.
-- Existing supplier_invoices, reports, employee/attendance/payroll, other buckets and Auth stay untouched.
