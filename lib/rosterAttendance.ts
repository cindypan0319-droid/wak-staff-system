import { melbourneDate } from "./rosterCalendar";

export const ROSTER_ATTENDANCE_NOTE = "Confirmed worked as rostered; no device clock.";
export const ROSTER_ATTENDANCE_BATCH_LIMIT = 20;
export type RosterAttendanceShift = {
  id: number; staff_id: string; shift_start: string; shift_end: string;
  shift_status: string | null; parent_shift_id: number | null; covered_by_staff_id: string | null;
  break_minutes: number | null; hourly_rate: number | null;
};
export type RosterAttendanceSelection = Pick<RosterAttendanceShift,
  "id" | "staff_id" | "shift_start" | "shift_end" | "break_minutes" | "hourly_rate">;
export type RosterAttendanceResult = { id: number; status: "confirmed" | "failed"; message?: string };

export function rosterAttendanceIssue(shift: RosterAttendanceShift, hasCover: boolean, now = Date.now()) {
  const start = Date.parse(shift.shift_start), end = Date.parse(shift.shift_end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end || end > now) return "The shift has not finished.";
  if (!["SCHEDULED", "WORKED"].includes(shift.shift_status ?? "SCHEDULED") ||
    shift.parent_shift_id != null || shift.covered_by_staff_id != null || hasCover) return "Check the shift status or cover first.";
  if (melbourneDate(start) !== melbourneDate(end)) return "Review overnight work individually.";
  const minutes = shift.break_minutes ?? 0;
  if (!Number.isInteger(minutes) || minutes < 0 || minutes * 60000 >= end - start) return "Check the break before confirming.";
  if (shift.hourly_rate == null || !Number.isFinite(Number(shift.hourly_rate)) || Number(shift.hourly_rate) < 0) return "Check the roster pay rate before confirming.";
  return null;
}

export function sameRosterAttendance(shift: RosterAttendanceSelection, selected: RosterAttendanceSelection) {
  return shift.id === selected.id && shift.staff_id === selected.staff_id &&
    Date.parse(shift.shift_start) === Date.parse(selected.shift_start) &&
    Date.parse(shift.shift_end) === Date.parse(selected.shift_end) &&
    (shift.break_minutes ?? 0) === (selected.break_minutes ?? 0) && shift.hourly_rate === selected.hourly_rate;
}
