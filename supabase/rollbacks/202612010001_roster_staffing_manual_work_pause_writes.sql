-- Non-destructive rollback lever: stop new writes while preserving payroll reads and history.
BEGIN;
REVOKE EXECUTE ON FUNCTION public.wak_save_roster_staffing(uuid,text,date,jsonb,bigint) FROM service_role;
REVOKE EXECUTE ON FUNCTION public.wak_save_manual_work(uuid,uuid,timestamptz,timestamptz,bigint,text,numeric,bigint,bigint) FROM service_role;
COMMIT;

-- Resume, after verification, by granting EXECUTE back to service_role on these two signatures.
-- Do not drop the table/view/column, remove records, or revert the payroll reader after manual approvals.
