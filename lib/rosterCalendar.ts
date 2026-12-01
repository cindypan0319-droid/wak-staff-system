export const ROSTER_TZ = "Australia/Melbourne";
export const shiftsPresets = [
  { label: "Day", start: "10:30", end: "17:00" },
  { label: "Night", start: "17:00", end: "21:00" },
  { label: "Full day", start: "10:30", end: "21:00" },
] as const;

const dateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: ROSTER_TZ, year: "numeric", month: "2-digit", day: "2-digit",
});
const timeFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: ROSTER_TZ, hourCycle: "h23", hour: "2-digit", minute: "2-digit",
});
const labelFormatter = new Intl.DateTimeFormat("en-AU", {
  timeZone: "UTC", year: "numeric", month: "long", day: "numeric", weekday: "long",
});
const shortWeekdayFormatter = new Intl.DateTimeFormat("en-AU", { timeZone: "UTC", weekday: "short" });

export function melbourneDate(d: Date | number = new Date()) {
  const parts = Object.fromEntries(dateFormatter.formatToParts(d).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
export function melbourneTime(d: Date | number) { return timeFormatter.format(d); }
export function rosterDateLabel(date: string) { return labelFormatter.format(Date.parse(date)); }
export function rosterWeekdayLabel(date: string) { return shortWeekdayFormatter.format(Date.parse(date)); }
export function isRosterDate(s: unknown): s is string {
  if (typeof s !== "string" || !/^(20\d\d)-\d\d-\d\d$/.test(s)) return false;
  const n = Date.parse(s);
  return Number.isFinite(n) && new Date(n).toISOString().slice(0, 10) === s;
}
export function shiftRosterDate(date: string, days: number) {
  return new Date(Date.parse(date) + days * 86400000).toISOString().slice(0, 10);
}
export function rosterWeekday(date: string) { return new Date(date).getUTCDay(); }
export function rosterWeekStart(date: string) { return shiftRosterDate(date, -((rosterWeekday(date) + 3) % 7)); }
export function rosterDateSpan(from: string, to: string) { return (Date.parse(to) - Date.parse(from)) / 86400000; }
export type ClockDateMode = "day" | "week" | "custom";
export function clockDates(date: string, mode: ClockDateMode, end = date) {
  if (mode === "week") {
    const start = rosterWeekStart(date);
    return { start, end: shiftRosterDate(start, 6) };
  }
  return { start: date, end: mode === "custom" ? end : date };
}
export function rosterInstant(date: string, time: string) {
  if (!isRosterDate(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return null;
  const wall = Date.parse(`${date}T${time}:00Z`);
  const matches = [10, 11].map(offset => wall - offset * 3600000)
    .filter(instant => melbourneDate(instant) === date && melbourneTime(instant) === time);
  // Explicitly reject wall times with no instant or two instants on the DST transition.
  return matches.length === 1 ? matches[0] : null;
}
export function rosterBounds(from: string, to: string) {
  return {
    startISO: new Date(rosterInstant(from, "00:00")!).toISOString(),
    endISO: new Date(rosterInstant(shiftRosterDate(to, 1), "00:00")!).toISOString(),
  };
}
export function rosterShiftTimes(date: string, start: string, end: string) {
  if (!isRosterDate(date) || start === end) return null;
  const startMs = rosterInstant(date, start);
  const endMs = rosterInstant(end < start ? shiftRosterDate(date, 1) : date, end);
  if (startMs === null || endMs === null || endMs <= startMs) return null;
  return { startISO: new Date(startMs).toISOString(), endISO: new Date(endMs).toISOString() };
}

export type RosterShift = {
  id: number;
  staff_id: string;
  shift_start: string;
  shift_end: string;
  shift_status?: string | null;
  parent_shift_id?: number | null;
};
export type StaffingTarget = { day: number | null; night: number | null };
type WorkInterval = { shift: RosterShift; start: number; end: number };
function active(shift: RosterShift) {
  return ["SCHEDULED", "WORKED"].includes((shift.shift_status ?? "SCHEDULED").toUpperCase());
}
export function effectiveRosterIntervals(shifts: RosterShift[]): WorkInterval[] {
  const rows = shifts.map(shift => ({ shift, start: Date.parse(shift.shift_start), end: Date.parse(shift.shift_end) }))
    .filter(row => row.start < row.end);
  const working = rows.filter(row => active(row.shift));
  const byParent = new Map<number, WorkInterval[]>();
  for (const child of working) {
    if (child.shift.parent_shift_id == null || child.shift.parent_shift_id === child.shift.id) continue;
    const list = byParent.get(child.shift.parent_shift_id) ?? [];
    list.push(child);
    byParent.set(child.shift.parent_shift_id, list);
  }
  const result = [...working];
  for (const parent of rows) {
    if (parent.shift.shift_status?.toUpperCase() !== "COVERED") continue;
    const covered = (byParent.get(parent.shift.id) ?? [])
      .filter(child => child.start < parent.end && child.end > parent.start)
      .sort((a, b) => a.start - b.start);
    if (!covered.length) continue;
    let cursor = parent.start;
    for (const child of covered) {
      if (child.start > cursor) result.push({ shift: parent.shift, start: cursor, end: child.start });
      cursor = Math.max(cursor, Math.min(parent.end, child.end));
    }
    if (cursor < parent.end) result.push({ shift: parent.shift, start: cursor, end: parent.end });
  }
  return result;
}

export function checkRosterOverlap(shifts: RosterShift[], staffId: string, startISO: string, endISO: string, ignore?: number) {
  const start = Date.parse(startISO), end = Date.parse(endISO);
  const matches = effectiveRosterIntervals(shifts).filter(row =>
    row.shift.id !== ignore && row.shift.staff_id === staffId && row.start < end && row.end > start);
  const exact = matches.find(row => active(row.shift) && row.start === start && row.end === end);
  return { duplicate: matches.length === 1 ? exact?.shift : undefined, overlap: matches.length > 0 };
}

export function defaultStaffing(date: string): StaffingTarget {
  return { day: 1, night: [5, 6].includes(rosterWeekday(date)) ? 3 : 2 };
}
export function staffingCoverage(date: string, shifts: RosterShift[], targets = defaultStaffing(date)) {
  const intervals = effectiveRosterIntervals(shifts);
  return shiftsPresets.slice(0, 2).map(({ label, start: wallStart, end: wallEnd }, index) => {
    const start = rosterInstant(date, wallStart)!, end = rosterInstant(date, wallEnd)!;
    const needed = index === 0 ? targets.day : targets.night;
    const applicable = intervals.filter(i => i.start < end && i.end > start);
    const boundaries = [...new Set([start, end, ...applicable.flatMap(i => [
      Math.max(start, i.start), Math.min(end, i.end),
    ])])].sort((a, b) => a - b);
    const slices: { start: number; end: number; count: number }[] = [];
    for (let i = 0; i + 1 < boundaries.length; i++) {
      const left = boundaries[i], right = boundaries[i + 1];
      const count = new Set(applicable.filter(r => r.start < right && r.end > left).map(r => r.shift.staff_id)).size;
      const last = slices.at(-1);
      if (last?.count === count) last.end = right;
      else slices.push({ start: left, end: right, count });
    }
    return { label, needed, min: Math.min(...slices.map(i => i.count)), max: Math.max(...slices.map(i => i.count)),
      exceptions: needed === null ? [] : slices.filter(i => i.count !== needed) };
  });
}
