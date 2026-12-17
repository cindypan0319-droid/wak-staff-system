import { effectiveRosterIntervals, isRosterDate, melbourneDate, melbourneTime, rosterBounds, rosterDateSpan,
  rosterShiftTimes, shiftRosterDate } from "./rosterCalendar";

export type AvailabilityConflict = { shiftId: number; start: number; end: number };
export type AvailabilityMode = "all" | "specific" | "range";
export const MAX_AVAILABILITY_RANGE_DAYS = 366;

export function availabilityConflicts(
  roster: ReturnType<typeof effectiveRosterIntervals>, staffId: string, startISO: string, endISO: string,
): AvailabilityConflict[] {
  const from = Date.parse(startISO), to = Date.parse(endISO);
  if (!(from < to)) return [];
  return roster
    .filter(row => row.shift.staff_id === staffId && row.start < to && row.end > from)
    .map(row => ({ shiftId: row.shift.id, start: Math.max(row.start, from), end: Math.min(row.end, to) }))
    .sort((a, b) => a.start - b.start || a.end - b.end || a.shiftId - b.shiftId);
}

export const availabilityConflictKeys = (conflicts: AvailabilityConflict[]) =>
  conflicts.map(({ shiftId, start, end }) => `${shiftId}:${start}:${end}`);

export function workRangesOverlap(a: string, b: string, c: string, d: string) {
  return Date.parse(a) < Date.parse(d) && Date.parse(c) < Date.parse(b);
}
export function isLegacyLeave(reason: string | null | undefined) { return (reason ?? "").toLowerCase().includes("leave"); }
export function availabilityTimes(date: string, mode: "all" | "specific", start: string, end: string) {
  if (mode === "all" || (start === "00:00" && (end === "00:00" || end === "24:00"))) return rosterBounds(date, date);
  if (end === "24:00") {
    const startRange = rosterShiftTimes(date, start, "00:00");
    return startRange ? { startISO: startRange.startISO, endISO: rosterBounds(date, date).endISO } : null;
  }
  // Preserve the legacy rule that equal non-midnight times run until the next day.
  if (start === end && start) {
    const midnight = rosterBounds(date, date).endISO;
    const next = melbourneDate(Date.parse(midnight));
    const a = rosterShiftTimes(date, start, "00:00");
    const b = rosterShiftTimes(next, "00:00", end);
    return a && b ? { startISO: a.startISO, endISO: b.endISO } : null;
  }
  return rosterShiftTimes(date, start, end);
}
export function isAllDayWindow(start: string, end: string) {
  const dates = storedAllDayDates(start, end);
  return !!dates && dates.date === dates.endDate;
}
export function availabilityRange(date: unknown, endDate: unknown) {
  if (!isRosterDate(date) || !isRosterDate(endDate) || date > endDate ||
      rosterDateSpan(date, endDate) >= MAX_AVAILABILITY_RANGE_DAYS || !isRosterDate(shiftRosterDate(endDate, 1))) return null;
  return rosterBounds(date, endDate);
}
export function storedAllDayDates(start: string, end: string) {
  const from = Date.parse(start), to = Date.parse(end);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) return null;
  // The internal end is exclusive; the user edits the last included date.
  const date = melbourneDate(from), endDate = melbourneDate(to - 1);
  if (!isRosterDate(date) || !isRosterDate(endDate) || !isRosterDate(shiftRosterDate(endDate, 1))) return null;
  const bounds = rosterBounds(date, endDate);
  return from === Date.parse(bounds.startISO) && to === Date.parse(bounds.endISO) ? { date, endDate } : null;
}
const shortDate = new Intl.DateTimeFormat("en-AU", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
export function unavailableLabel(start: string, end: string) {
  const dates = storedAllDayDates(start, end);
  if (dates) return dates.date === dates.endDate ? "All day unavailable"
    : `Unavailable ${shortDate.format(Date.parse(dates.date))} – ${shortDate.format(Date.parse(dates.endDate))}`;
  const a = Date.parse(start), b = Date.parse(end);
  return `Unavailable ${melbourneTime(a)}–${melbourneTime(b)}${melbourneDate(a) !== melbourneDate(b) ? " (next day)" : ""}`;
}
