import { melbourneDate, melbourneTime, rosterShiftTimes, type RosterShift } from "./rosterCalendar";
import type { PayrollClock } from "./payrollAttendance";

export const attendanceStatuses = { SCHEDULED: "Scheduled", WORKED: "Worked", ABSENT: "Absent", CANCELLED: "Cancelled" } as const;
export type AttendanceStatus = keyof typeof attendanceStatuses;
export const reviewClockFields = "id,staff_id,shift_id,clock_in_at,clock_out_at,adjusted_clock_in_at,adjusted_clock_out_at";
const MINUTE = 60000;

export function clockReviewBounds(clock: PayrollClock) {
  return {
    start: Date.parse(clock.adjusted_clock_in_at ?? clock.clock_in_at ?? ""),
    end: Date.parse(clock.adjusted_clock_out_at ?? clock.clock_out_at ?? ""),
  };
}

export function clockReviewAlerts(clock: PayrollClock, now = Date.now()) {
  const { start, end } = clockReviewBounds(clock);
  if (Number.isFinite(start) && clock.clock_out_at == null && clock.adjusted_clock_out_at == null) return ["Missing clock-out"];
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end > now) return ["Check clock times"];
  const rawStart = Date.parse(clock.clock_in_at ?? ""), rawEnd = Date.parse(clock.clock_out_at ?? "");
  const hasRawPair = Number.isFinite(rawStart) && Number.isFinite(rawEnd) && rawEnd > rawStart;
  return [
    ...(melbourneDate(start) !== melbourneDate(end) ||
      (hasRawPair && melbourneDate(rawStart) !== melbourneDate(rawEnd)) ? ["Crosses midnight"] : []),
    ...(end - start > 12 * 60 * MINUTE || (hasRawPair && rawEnd - rawStart > 12 * 60 * MINUTE) ? ["Long shift · over 12 hours"] : []),
  ];
}

export function actualCoverWindow(clock: PayrollClock, original: RosterShift, now = Date.now()) {
  const { start, end } = clockReviewBounds(clock);
  if (clock.shift_id != null || original.staff_id === clock.staff_id || original.parent_shift_id ||
    !["SCHEDULED", "COVERED"].includes(original.shift_status ?? "SCHEDULED") ||
    !Number.isFinite(start) || !Number.isFinite(end) || end <= start || end > now ||
    melbourneDate(start) !== melbourneDate(end)) return null;
  // The roster form saves whole minutes. Round inward so cover never extends
  // beyond either the device record or the original assignment.
  const from = Math.ceil(Math.max(start, Date.parse(original.shift_start)) / MINUTE) * MINUTE;
  const to = Math.floor(Math.min(end, Date.parse(original.shift_end)) / MINUTE) * MINUTE;
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return null;
  const date = melbourneDate(from), startTime = melbourneTime(from), endTime = melbourneTime(to);
  const range = rosterShiftTimes(date, startTime, endTime);
  if (!range || Date.parse(range.startISO) !== from || Date.parse(range.endISO) !== to) return null;
  return { date, start: startTime, end: endTime };
}
