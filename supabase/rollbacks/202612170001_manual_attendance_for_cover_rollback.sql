-- Restore the old validation for future saves. Leave all attendance and pay records intact.
-- This only changes the existing function; it does not write business rows or change its grants.
BEGIN;

DO $migration$
DECLARE
  target regprocedure := to_regprocedure(
    'public.wak_save_manual_work(uuid,uuid,timestamp with time zone,timestamp with time zone,bigint,text,numeric,bigint,bigint)');
  body text;
  original text := $old$
      AND s.shift_start<p_end AND s.shift_end>p_start AND s.parent_shift_id IS NULL
    FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'MANUAL_SHIFT_MISMATCH'; END IF;
$old$;
  revised text := $new$
      AND s.shift_start<p_end AND s.shift_end>p_start
    FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'MANUAL_SHIFT_MISMATCH'; END IF;
    -- A rostered cover is an existing child shift, not a second attendance source.
    IF EXISTS (SELECT 1 FROM public.shifts child WHERE child.id=p_shift AND child.parent_shift_id IS NOT NULL) THEN
      PERFORM 1 FROM public.shifts child JOIN public.shifts original ON original.id=child.parent_shift_id
      WHERE child.id=p_shift AND original.store_id=child.store_id AND original.staff_id<>child.staff_id
        AND original.parent_shift_id IS NULL AND original.shift_status='COVERED'
        AND original.shift_start<=child.shift_start AND original.shift_end>=child.shift_end
        AND child.shift_start<=p_start AND child.shift_end>=p_end
      FOR SHARE OF original;
      IF NOT FOUND THEN RAISE EXCEPTION 'MANUAL_COVER_MISMATCH'; END IF;
    END IF;
$new$;
BEGIN
  IF target IS NULL THEN
    RAISE EXCEPTION 'Expected WAK manual attendance function is missing. No change was made.';
  END IF;
  IF NOT has_function_privilege('service_role', target, 'EXECUTE')
     OR has_function_privilege('anon', target, 'EXECUTE')
     OR has_function_privilege('authenticated', target, 'EXECUTE') THEN
    RAISE EXCEPTION 'Unexpected access grants on the WAK manual attendance function. No change was made.';
  END IF;
  body := pg_get_functiondef(target);
  IF array_length(string_to_array(body, original), 1)=2 THEN RETURN; END IF;
  IF array_length(string_to_array(body, revised), 1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'WAK manual attendance validation differs from the expected version. No change was made.';
  END IF;
  EXECUTE replace(body, revised, original);
END
$migration$;

COMMIT;

SELECT NOT (position('MANUAL_COVER_MISMATCH' IN pg_get_functiondef(
  'public.wak_save_manual_work(uuid,uuid,timestamp with time zone,timestamp with time zone,bigint,text,numeric,bigint,bigint)'::regprocedure)) > 0)
  AS previous_manual_attendance_restored;
