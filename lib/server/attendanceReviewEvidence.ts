import { reviewClockFields } from "../clockAttendanceReview";
import type { PayrollClock } from "../payrollAttendance";
import { isLegacyLeave } from "../rosterAvailability";
import { serverSupabaseAdmin as db } from "./storeAccess";

export async function readReviewClocks(staff: string, start: string, end: string, shiftId?: number) {
  const from = new Date(Date.parse(start) - 86400000).toISOString();
  const dates = `clock_in_at.lt.${end},adjusted_clock_in_at.lt.${end}`;
  const possibleEnd = `clock_out_at.gt.${start},adjusted_clock_out_at.gt.${start},and(clock_out_at.is.null,clock_in_at.gte.${from})`;
  const queries = [
    db.from("time_clock").select(reviewClockFields).eq("staff_id", staff).or(`and(or(${dates}),or(${possibleEnd}))`).limit(1000),
    ...(shiftId == null ? [] : [db.from("time_clock").select(reviewClockFields).eq("shift_id", shiftId).limit(1000)]),
  ];
  const results = await Promise.all(queries);
  if (results.some(result => result.error || (result.data?.length ?? 0) >= 1000)) throw new Error("Device clocks could not be verified.");
  return [...new Map(results.flatMap(result => (result.data ?? []).map(clock => [clock.id, clock as PayrollClock] as const))).values()];
}

export async function readReviewManual(store: string, staff: string, start: string, end: string, shiftId: number) {
  const result = await db.from("wak_manual_work_records").select("id,status,matched_shift_id,actual_start_at,actual_end_at")
    .eq("store_id", store).eq("staff_id", staff)
    .or(`matched_shift_id.eq.${shiftId},and(actual_start_at.lt.${end},actual_end_at.gt.${start})`).limit(1);
  if (result.error) throw new Error("Manual attendance could not be verified.");
  return (result.data?.length ?? 0) > 0;
}

export async function readReviewLeave(store: string, staff: string, start: string, end: string) {
  const result = await db.from("staff_unavailability").select("reason").eq("store_id", store)
    .eq("staff_id", staff).lt("start_at", end).gt("end_at", start);
  if (result.error) throw new Error("Leave could not be verified.");
  return !!result.data?.some(row => isLegacyLeave(row.reason));
}
