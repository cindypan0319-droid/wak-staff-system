import { melbourneDate } from "./rosterCalendar";

type Clock = {
  id: number; staff_id: string; shift_id: number | null;
  clock_in_at: string | null; clock_out_at: string | null;
  adjusted_clock_in_at?: string | null; adjusted_clock_out_at?: string | null;
};
type Shift = { staff_id: string; shift_start: string; shift_end: string; covered_by_staff_id?: string | null };
type Actual = { staff_id: string; actual_start_at: string; actual_end_at: string };
const epoch = (value: string | null | undefined) => value ? Date.parse(value) : NaN;
const start = (c: Clock) => epoch(c.adjusted_clock_in_at ?? c.clock_in_at);
const end = (c: Clock) => epoch(c.adjusted_clock_out_at ?? c.clock_out_at);

export function unrosteredClocks<T extends Clock>(
  clocks: readonly T[], shifts: readonly Shift[], manual: readonly Actual[], claimed: ReadonlySet<number>,
  from: string, to: string,
) {
  return clocks.flatMap(clock => {
    const rawStart = epoch(clock.clock_in_at);
    if (!Number.isFinite(rawStart) || claimed.has(clock.id)) return [];
    const date = melbourneDate(rawStart);
    if (date < from || date > to) return [];
    const a = start(clock), b = end(clock);
    const valid = Number.isFinite(a) && Number.isFinite(b) && b > a;
    const overlaps = (left: number, right: number) => left < b && right > a;
    const blocked = !valid ? "Clock-out missing or time range invalid." :
      melbourneDate(a) !== date || melbourneDate(b) !== date ? "Crosses a Melbourne date boundary." :
      clock.shift_id != null || shifts.some(s => (s.staff_id === clock.staff_id || s.covered_by_staff_id === clock.staff_id) &&
        overlaps(epoch(s.shift_start), epoch(s.shift_end))) ? "Possible roster or cover match. Check it before adding hours." :
      clocks.some(other => other.id !== clock.id && other.staff_id === clock.staff_id &&
        (overlaps(start(other), Number.isFinite(end(other)) ? end(other) : Infinity) ||
          overlaps(epoch(other.clock_in_at), epoch(other.clock_out_at)))) ? "Another clock overlaps this time." :
      manual.some(row => row.staff_id === clock.staff_id &&
        overlaps(epoch(row.actual_start_at), epoch(row.actual_end_at))) ? "A manual work record overlaps this time." : null;
    return [{ clock, date, start: a, end: b, minutes: valid ? (b - a) / 60000 : 0, blocked }];
  });
}

export function confirmedClockEstimate(
  row: { minutes: number; blocked: string | null }, breakInput: string, rateInput: string,
) {
  if (row.blocked || !/^\d+$/.test(breakInput) || !/^\d+(?:\.\d{1,2})?$/.test(rateInput)) return null;
  const breakMinutes = Number(breakInput), rate = Number(rateInput);
  if (breakMinutes >= row.minutes || !Number.isFinite(rate) || rate <= 0 || rate >= 100000) return null;
  const payableMinutes = row.minutes - breakMinutes;
  // Compute the estimate from the unrounded elapsed minutes, then round currency once.
  return { hours: Math.round(payableMinutes * 100 / 60) / 100, rate,
    pay: Math.round(payableMinutes * rate * 100 / 60) / 100 };
}
