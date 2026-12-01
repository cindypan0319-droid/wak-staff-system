import { melbourneDate, melbourneTime, rosterBounds, rosterShiftTimes } from "./rosterCalendar";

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
  const date = melbourneDate(Date.parse(start)), bounds = rosterBounds(date, date);
  return Date.parse(start) === Date.parse(bounds.startISO) && Date.parse(end) === Date.parse(bounds.endISO);
}
export function unavailableLabel(start: string, end: string) {
  if (isAllDayWindow(start, end)) return "All day unavailable";
  const a = Date.parse(start), b = Date.parse(end);
  return `Unavailable ${melbourneTime(a)}–${melbourneTime(b)}${melbourneDate(a) !== melbourneDate(b) ? " (next day)" : ""}`;
}
