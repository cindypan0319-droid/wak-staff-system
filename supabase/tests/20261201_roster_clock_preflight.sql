BEGIN READ ONLY;
SELECT
  to_regclass('public.work_periods') IS NOT NULL AS has_work_periods,
  to_regclass('public.work_period_versions') IS NOT NULL AS has_work_versions,
  to_regclass('public.payroll_periods') IS NOT NULL AS has_payroll_periods,
  to_regprocedure('public.wak_review_work_period(bigint,bigint,uuid,bigint,timestamptz,timestamptz,timestamptz,timestamptz,text,text)')
    IS NOT NULL AS has_review_rpc,
  NOT EXISTS (
    SELECT 1 FROM (VALUES
      ('shifts','store_id'), ('shifts','parent_shift_id'), ('shifts','break_minutes'),
      ('time_clock','adjusted_clock_in_at'), ('time_clock','adjusted_clock_out_at'), ('time_clock','adjusted_at'),
      ('staff_pay_rates','store_id'), ('staff_pay_rates','holiday_rate'),
      ('staff_unavailability','created_by'), ('staff_unavailability_recurring','start_time'),
      ('staff_unavailability_recurring','end_time'), ('staff_unavailability_recurring_overrides','week_start')
    ) v(table_name,column_name)
    WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c
      WHERE c.table_schema='public' AND c.table_name=v.table_name AND c.column_name=v.column_name)
  ) AS has_expected_legacy_columns,
  current_setting('server_version_num')::int >= 150000 AS supports_security_invoker,
  to_regclass('public.roster_staffing_changes') IS NOT NULL AS staffing_already_exists,
  to_regclass('public.wak_manual_work_records') IS NOT NULL AS manual_view_already_exists;

SELECT conname,pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid=to_regclass('public.staff_unavailability_recurring') AND contype='c'
ORDER BY conname;
COMMIT;
