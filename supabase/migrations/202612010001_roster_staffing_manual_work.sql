BEGIN;
SET LOCAL lock_timeout = '5s';

-- Contract check before making any change. Do not apply this against a different project.
DO $$
BEGIN
  IF to_regclass('public.work_periods') IS NULL OR to_regclass('public.work_period_versions') IS NULL
     OR to_regclass('public.payroll_periods') IS NULL OR to_regclass('public.staff_pay_rates') IS NULL
     OR to_regclass('public.shifts') IS NULL OR to_regclass('public.time_clock') IS NULL
     OR to_regprocedure('public.wak_review_work_period(bigint,bigint,uuid,bigint,timestamptz,timestamptz,timestamptz,timestamptz,text,text)') IS NULL THEN
    RAISE EXCEPTION 'WAK roster/clock prerequisites missing; stop before applying';
  END IF;
END $$;

CREATE TABLE public.roster_staffing_changes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  store_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('weekly','date')),
  effective_date date NOT NULL,
  weekly jsonb,
  override jsonb,
  changed_by uuid NOT NULL REFERENCES public.profiles(id),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((kind='weekly' AND weekly IS NOT NULL AND override IS NULL) OR (kind='date' AND weekly IS NULL))
);
CREATE INDEX roster_staffing_lookup ON public.roster_staffing_changes(store_id,kind,effective_date DESC,id DESC);
ALTER TABLE public.roster_staffing_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.roster_staffing_changes FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.roster_staffing_changes TO service_role;

CREATE FUNCTION public.wak_save_roster_staffing(
  p_actor uuid, p_kind text, p_date date, p_values jsonb, p_expected bigint
) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
  v_item jsonb;
  v_value jsonb;
  v_key text;
  v_previous bigint;
  v_id bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id=p_actor AND is_active IS TRUE AND role IN ('MANAGER','OWNER')) THEN
    RAISE EXCEPTION 'STAFFING_NOT_AUTHORIZED';
  END IF;
  IF p_date IS NULL OR p_kind IS NULL OR p_kind NOT IN ('weekly','date') OR (p_kind='weekly' AND
     p_date < (clock_timestamp() AT TIME ZONE 'Australia/Melbourne')::date) THEN
    RAISE EXCEPTION 'STAFFING_INVALID_DATE';
  END IF;
  IF p_kind='weekly' THEN
    IF coalesce(jsonb_typeof(p_values),'') <> 'array' OR jsonb_array_length(p_values) <> 7 THEN
      RAISE EXCEPTION 'STAFFING_INVALID_VALUES';
    END IF;
  ELSIF p_values IS NOT NULL AND jsonb_typeof(p_values) <> 'object' THEN
    RAISE EXCEPTION 'STAFFING_INVALID_VALUES';
  END IF;
  FOR v_item IN SELECT value FROM jsonb_array_elements(CASE WHEN p_kind='weekly' THEN p_values
    WHEN p_values IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(p_values) END)
  LOOP
    IF jsonb_typeof(v_item) <> 'object' OR NOT (v_item ?& ARRAY['day','night']) OR v_item - 'day' - 'night' <> '{}' THEN
      RAISE EXCEPTION 'STAFFING_INVALID_VALUES';
    END IF;
    FOREACH v_key IN ARRAY ARRAY['day','night'] LOOP
      v_value:=v_item->v_key;
      IF v_value <> 'null'::jsonb AND (jsonb_typeof(v_value)<>'number' OR v_value::text !~ '^(0|[1-9][0-9]?)$') THEN
        RAISE EXCEPTION 'STAFFING_INVALID_VALUES';
      END IF;
    END LOOP;
  END LOOP;

  PERFORM pg_advisory_xact_lock(hashtextextended('roster-staffing|MOOROOLBARK',0));
  SELECT id INTO v_previous FROM public.roster_staffing_changes
    WHERE store_id='MOOROOLBARK' AND kind=p_kind AND effective_date=p_date ORDER BY id DESC LIMIT 1;
  IF v_previous IS DISTINCT FROM p_expected THEN RAISE EXCEPTION 'STAFFING_CONFLICT'; END IF;
  INSERT INTO public.roster_staffing_changes(store_id,kind,effective_date,weekly,override,changed_by)
  VALUES ('MOOROOLBARK',p_kind,p_date,CASE WHEN p_kind='weekly' THEN p_values END,
    CASE WHEN p_kind='date' THEN p_values END,p_actor) RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.wak_save_roster_staffing(uuid,text,date,jsonb,bigint) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wak_save_roster_staffing(uuid,text,date,jsonb,bigint) TO service_role;

-- Only new manual records use this snapshot. No change to existing payroll/attendance values.
ALTER TABLE public.work_periods ADD COLUMN manual_hourly_rate numeric;
ALTER TABLE public.work_periods ADD CONSTRAINT manual_work_rate_scope CHECK (
  manual_hourly_rate IS NULL OR (source_type='MANUAL_NO_CLOCK' AND manual_hourly_rate >= 0 AND manual_hourly_rate < 100000)
);

CREATE VIEW public.wak_manual_work_records WITH (security_invoker=true) AS
SELECT w.id,w.staff_id,w.store_id,w.status,w.matched_shift_id,w.created_by,w.created_at,w.manual_hourly_rate,
       v.id AS version_id,v.actual_start_at,v.actual_end_at,v.payable_start_at,v.payable_end_at,
       v.reason_note,v.created_by AS reviewed_by,v.created_at AS reviewed_at
FROM public.work_periods w
JOIN public.work_period_versions v ON v.id=w.current_version_id AND v.work_period_id=w.id
WHERE w.source_type='MANUAL_NO_CLOCK' AND w.status<>'VOIDED' AND v.disposition='ACTIVE';
REVOKE ALL ON public.wak_manual_work_records FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.wak_manual_work_records TO authenticated,service_role;

CREATE FUNCTION public.wak_save_manual_work(
  p_actor uuid, p_staff uuid, p_start timestamptz, p_end timestamptz,
  p_shift bigint, p_note text, p_rate numeric, p_id bigint, p_version bigint
) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
  v_role text;
  v_day date;
  v_week date;
  v_period bigint;
  v_id bigint;
  v_version bigint;
  v_existing public.wak_manual_work_records%ROWTYPE;
  v_break integer := 0;
  v_pay_end timestamptz;
BEGIN
  SELECT role INTO v_role FROM public.profiles WHERE id=p_actor AND is_active IS TRUE AND role IN ('MANAGER','OWNER');
  IF v_role IS NULL THEN RAISE EXCEPTION 'MANUAL_NOT_AUTHORIZED'; END IF;
  IF p_id IS NOT NULL THEN
    SELECT * INTO v_existing FROM public.wak_manual_work_records WHERE id=p_id AND store_id='MOOROOLBARK';
    IF NOT FOUND THEN RAISE EXCEPTION 'MANUAL_NOT_FOUND'; END IF;
    p_staff:=v_existing.staff_id; p_start:=v_existing.actual_start_at; p_end:=v_existing.actual_end_at;
    p_shift:=v_existing.matched_shift_id; p_note:=v_existing.reason_note; p_rate:=v_existing.manual_hourly_rate;
    IF p_version IS DISTINCT FROM v_existing.version_id THEN RAISE EXCEPTION 'MANUAL_VERSION_CONFLICT'; END IF;
  END IF;
  IF p_start IS NULL OR p_end IS NULL OR p_start>=p_end OR p_end>clock_timestamp()
     OR (p_start AT TIME ZONE 'Australia/Melbourne')::date <> (p_end AT TIME ZONE 'Australia/Melbourne')::date
     OR p_note IS NULL OR length(btrim(p_note)) NOT BETWEEN 1 AND 500 OR p_rate IS NULL THEN
    RAISE EXCEPTION 'MANUAL_INVALID_DETAILS';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.staff_pay_rates WHERE staff_id=p_staff AND store_id='MOOROOLBARK') THEN
    RAISE EXCEPTION 'MANUAL_STAFF_NOT_IN_STORE';
  END IF;
  -- Use the existing review lock for this employee. Take row lock first on approve,
  -- matching wak_review_work_period's order (row, then advisory lock).
  IF p_id IS NOT NULL THEN
    PERFORM 1 FROM public.work_periods WHERE id=p_id AND current_version_id=p_version FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'MANUAL_VERSION_CONFLICT'; END IF;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('attendance-review|'||p_staff::text,0));
  IF p_shift IS NOT NULL THEN
    SELECT coalesce(s.break_minutes,0) INTO v_break FROM public.shifts s
    WHERE s.id=p_shift AND s.store_id='MOOROOLBARK' AND s.staff_id=p_staff
      AND coalesce(s.shift_status,'SCHEDULED') IN ('SCHEDULED','WORKED')
      AND s.shift_start<p_end AND s.shift_end>p_start AND s.parent_shift_id IS NULL
    FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'MANUAL_SHIFT_MISMATCH'; END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM public.shifts s WHERE s.store_id='MOOROOLBARK' AND s.staff_id=p_staff
    AND (p_shift IS NULL OR s.id<>p_shift) AND coalesce(s.shift_status,'SCHEDULED') IN ('SCHEDULED','WORKED','COVERED')
    AND s.shift_start<p_end AND s.shift_end>p_start) THEN
    RAISE EXCEPTION 'MANUAL_ROSTER_OVERLAP';
  END IF;
  -- An open clock is also a conflict; a manual record must not stand in for it.
  IF EXISTS (SELECT 1 FROM public.time_clock c WHERE c.staff_id=p_staff
    AND ((coalesce(c.adjusted_clock_in_at,c.clock_in_at)<p_end AND
       (coalesce(c.adjusted_clock_out_at,c.clock_out_at)>p_start OR
        (coalesce(c.adjusted_clock_out_at,c.clock_out_at) IS NULL AND
         coalesce(c.adjusted_clock_in_at,c.clock_in_at)>=p_start-interval '24 hours')))
      OR (c.clock_in_at<p_end AND c.clock_out_at>p_start))) THEN
    RAISE EXCEPTION 'MANUAL_CLOCK_OVERLAP';
  END IF;
  IF p_id IS NULL THEN
    SELECT id INTO v_id FROM public.wak_manual_work_records
      WHERE store_id='MOOROOLBARK' AND staff_id=p_staff AND actual_start_at=p_start AND actual_end_at=p_end
        AND matched_shift_id IS NOT DISTINCT FROM p_shift;
    IF FOUND THEN RETURN v_id; END IF;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.work_periods w JOIN public.work_period_versions v
      ON v.id=w.current_version_id AND v.work_period_id=w.id
    WHERE w.staff_id=p_staff AND w.status<>'VOIDED' AND v.disposition='ACTIVE'
      AND (p_id IS NULL OR w.id<>p_id)
      AND ((v.actual_start_at<p_end AND v.actual_end_at>p_start) OR (p_shift IS NOT NULL AND w.matched_shift_id=p_shift))
  ) THEN RAISE EXCEPTION 'MANUAL_WORK_OVERLAP'; END IF;

  v_pay_end:=p_end-make_interval(mins=>v_break);
  IF v_pay_end<=p_start THEN RAISE EXCEPTION 'MANUAL_BREAK_EXCEEDS_WORK'; END IF;
  IF p_id IS NOT NULL THEN
    PERFORM public.wak_review_work_period(p_id,p_version,p_actor,p_shift,p_start,p_end,p_start,v_pay_end,'OTHER',btrim(p_note));
    RETURN p_id;
  END IF;
  v_day:=(p_start AT TIME ZONE 'Australia/Melbourne')::date;
  v_week:=v_day-((extract(dow from v_day)::integer+3)%7);
  INSERT INTO public.payroll_periods(store_id,week_start,week_end) VALUES('MOOROOLBARK',v_week,v_week+6)
    ON CONFLICT(store_id,week_start) DO NOTHING;
  SELECT id INTO v_period FROM public.payroll_periods WHERE store_id='MOOROOLBARK' AND week_start=v_week;
  INSERT INTO public.work_periods(store_id,staff_id,payroll_period_id,source_type,matched_shift_id,created_by,manual_hourly_rate)
    VALUES('MOOROOLBARK',p_staff,v_period,'MANUAL_NO_CLOCK',p_shift,p_actor,p_rate) RETURNING id INTO v_id;
  INSERT INTO public.work_period_versions(work_period_id,version_number,matched_shift_id,actual_start_at,
    actual_end_at,reason_code,reason_note,change_source,created_by)
    VALUES(v_id,1,p_shift,p_start,p_end,'OTHER',btrim(p_note),v_role,p_actor) RETURNING id INTO v_version;
  UPDATE public.work_periods SET current_version_id=v_version WHERE id=v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.wak_save_manual_work(uuid,uuid,timestamptz,timestamptz,bigint,text,numeric,bigint,bigint)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wak_save_manual_work(uuid,uuid,timestamptz,timestamptz,bigint,text,numeric,bigint,bigint) TO service_role;

COMMIT;
