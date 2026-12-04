import { effectiveRosterIntervals, melbourneDate, type RosterShift } from "./rosterCalendar";

export type PayrollClock = {
  id: number; staff_id: string; shift_id: number | null;
  clock_in_at: string | null; clock_out_at: string | null;
  adjusted_clock_in_at?: string | null; adjusted_clock_out_at?: string | null;
};
type PayrollShift = RosterShift & { break_minutes?: number | null };
const DAY = 86400000;
const timestamp = (value: string | null | undefined) => value ? Date.parse(value) : NaN;
const intersects = (a: number, b: number, c: number, d: number) => a < d && c < b;
const localDay = (n: number) => Number.isFinite(n) ? melbourneDate(n) : "";
function drift(label: string, clockTime: number, rosterTime: number) {
  const delta = clockTime - rosterTime;
  if (!Number.isFinite(delta) || Math.abs(delta) <= 15 * 60000) return null;
  const seconds = Math.round(Math.abs(delta) / 1000);
  const duration = `${Math.floor(seconds / 60)} min${seconds % 60 ? ` ${seconds % 60}s` : ""}`;
  return `${label} ${duration} ${delta < 0 ? "early" : "late"}`;
}

export function reconcilePayrollAttendance<S extends PayrollShift, C extends PayrollClock>(
  shifts: readonly S[], clocks: readonly C[], from: string, to: string, now = Date.now(),
) {
  const shiftById = new Map(shifts.map(shift => [shift.id, shift]));
  const intervals = effectiveRosterIntervals([...shifts]);
  const byStaff = new Map<string, typeof intervals>();
  for (const span of intervals) {
    const list = byStaff.get(span.shift.staff_id) ?? [];
    list.push(span);
    byStaff.set(span.shift.staff_id, list);
  }
  const devices = [...new Map(clocks.map(clock => [clock.id, clock])).values()].sort((a, b) => a.id - b.id).map(clock => {
    const start = timestamp(clock.adjusted_clock_in_at ?? clock.clock_in_at);
    const end = timestamp(clock.adjusted_clock_out_at ?? clock.clock_out_at);
    const date = localDay(Number.isFinite(start) ? start : end);
    const complete = Number.isFinite(start) && Number.isFinite(end) && start < end && end <= now;
    const open = Number.isFinite(start) && clock.adjusted_clock_out_at == null && clock.clock_out_at == null;
    const openEnd = Math.min(start + DAY, now);
    const overlapEnd = complete ? end : open ? openEnd : start;
    const own = byStaff.get(clock.staff_id) ?? [];
    const candidates = own.filter(span => complete || open
      ? intersects(start, overlapEnd, span.start, span.end)
      : Number.isFinite(start) && span.start <= start && start < span.end);
    const linked = clock.shift_id == null ? null : shiftById.get(clock.shift_id);
    const linkedCandidates = candidates.filter(span => span.shift.id === clock.shift_id);
    const invalidLink = clock.shift_id != null && (linked?.staff_id !== clock.staff_id || linkedCandidates.length !== 1);
    // An explicit same-employee link can disambiguate the intended shift. An
    // unmatched link cannot be replaced with a nearby shift by guessing.
    const match = invalidLink ? null : linkedCandidates[0] ?? (candidates.length === 1 ? candidates[0] : null);
    return { clock, start, end, date, complete, open, openEnd, candidates, linked,
      invalidLink, match };
  });

  const occupiedShiftIds = new Set<number>();
  const clocksPerShift = new Map<number, number>();
  const byEmployee = new Map<string, typeof devices>();
  for (const row of devices) {
    for (const span of row.candidates) occupiedShiftIds.add(span.shift.id);
    if (row.linked?.staff_id === row.clock.staff_id) occupiedShiftIds.add(row.linked.id);
    const list = byEmployee.get(row.clock.staff_id) ?? [];
    list.push(row);
    byEmployee.set(row.clock.staff_id, list);
    if (row.match && row.complete && !list.some(other => other !== row &&
      other.complete && other.start === row.start && other.end === row.end)) {
      const id = row.match.shift.id;
      clocksPerShift.set(id, (clocksPerShift.get(id) ?? 0) + 1);
    }
  }

  return {
    occupiedShiftIds,
    devices: devices.filter(row => row.date >= from && row.date <= to).map(row => {
      const { clock, start, end, complete, open, match, candidates } = row;
      const shift = match ? shiftById.get(match.shift.id) : undefined;
      const rawMinutes = complete ? (end - start) / 60000 : 0;
      const issues: string[] = [];
      const employeeClocks = byEmployee.get(clock.staff_id) ?? [];
      const matchingCopies = employeeClocks.filter(other => other !== row && other.complete &&
        other.start === start && other.end === end);
      const priorDuplicate = complete && matchingCopies.some(other => other.clock.id < clock.id);
      const overlaps = complete && employeeClocks.some(other => other !== row &&
        (other.complete && !(other.start === start && other.end === end) &&
          intersects(start, end, other.start, other.end) ||
        other.open && other.start >= start - DAY && intersects(start, end, other.start, other.openEnd)));
      const inactiveRoster = !match && complete && shifts.some(s => s.staff_id === clock.staff_id &&
        ["ABSENT", "SICK", "CANCELLED", "COVERED"].includes((s.shift_status ?? "").toUpperCase()) &&
        intersects(start, end, timestamp(s.shift_start), timestamp(s.shift_end)));

      if (!complete) issues.push(open ? "Missing clock-out" : "Incomplete or invalid clock times");
      if (row.invalidLink) issues.push("Roster link does not match this clock");
      else if (candidates.length > 1) issues.push("Clock overlaps more than one roster block");
      else if (!shift) issues.push(inactiveRoster ? "Clock conflicts with roster status" : "No matching roster");
      if (priorDuplicate || (complete && matchingCopies.length > 0)) issues.push(overlaps ? "Duplicate clock" : "Duplicate clock — time counted once");
      if (overlaps) issues.push("Overlapping clocks — check before counting");
      const overnight = complete && localDay(start) !== localDay(end);
      if (overnight) issues.push("Clock crosses midnight — check the rate split");
      if (rawMinutes > 0 && rawMinutes < 1) issues.push("Clock lasted less than one minute");
      const joined = !!shift && (clocksPerShift.get(shift.id) ?? 0) > 1;
      if (joined) issues.push("Multiple clocks for this roster shift");
      const partial = !!(shift && match && (match.start !== timestamp(shift.shift_start) || match.end !== timestamp(shift.shift_end)));
      if (partial) issues.push("Partial cover — check the roster break and clock match");
      if (match) {
        const inDelta = drift("Clock-in", Number.isFinite(timestamp(clock.clock_in_at)) ? timestamp(clock.clock_in_at) : start, match.start);
        const outDelta = drift("Clock-out", Number.isFinite(timestamp(clock.clock_out_at)) ? timestamp(clock.clock_out_at) : end, match.end);
        if (inDelta) issues.push(inDelta);
        if (outDelta) issues.push(outDelta);
      }
      const plannedBreak = shift?.break_minutes ?? 0;
      const badBreak = complete && (!Number.isFinite(plannedBreak) || plannedBreak < 0 || plannedBreak >= rawMinutes);
      if (badBreak) issues.push("Roster break needs review");
      const held = !complete || priorDuplicate || overlaps || rawMinutes < 1;
      const rateHeld = row.invalidLink || candidates.length > 1 || inactiveRoster || overnight || partial ||
        badBreak || (joined && plannedBreak > 0);
      return {
        clock, date: row.date, start, end, shift, rosterStart: match?.start, rosterEnd: match?.end,
        rawMinutes, minutes: held ? 0 : Math.max(0, rawMinutes - (rateHeld ? 0 : plannedBreak)),
        rateHeld, issues,
      };
    }),
  };
}
