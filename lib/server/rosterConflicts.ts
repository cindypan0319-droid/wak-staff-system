import type { SupabaseClient } from "@supabase/supabase-js";
import { availabilityTimes, isLegacyLeave, unavailableLabel, workRangesOverlap } from "../rosterAvailability";
import { melbourneDate, rosterDateLabel, rosterWeekStart, rosterWeekday, shiftRosterDate } from "../rosterCalendar";

export async function rosterConflicts(db: SupabaseClient, store: string, staff: string, start: string, end: string) {
  const first = shiftRosterDate(melbourneDate(Date.parse(start)), -1);
  const last = melbourneDate(Date.parse(end));
  const candidateDates = [];
  for (let day = first; day <= last; day = shiftRosterDate(day, 1)) candidateDates.push(day);
  const [one, weekly, overrides] = await Promise.all([
    db.from("staff_unavailability").select("start_at,end_at,reason").eq("store_id", store).eq("staff_id", staff)
      .lt("start_at", end).gt("end_at", start),
    db.from("staff_unavailability_recurring").select("id,day_of_week,start_time,end_time").eq("store_id", store).eq("staff_id", staff),
    db.from("staff_unavailability_recurring_overrides").select("rule_id,week_start")
      .eq("store_id", store).in("week_start", [...new Set(candidateDates.map(rosterWeekStart))]),
  ]);
  if (one.error || weekly.error || overrides.error) throw new Error("Cannot confirm availability.");
  const intervals = (one.data ?? []).filter(row => !isLegacyLeave(row.reason))
    .map(row => ({ start: row.start_at, end: row.end_at }));
  const skipped = new Set((overrides.data ?? []).map(row => `${row.rule_id}:${row.week_start}`));
  for (const rule of weekly.data ?? []) {
    for (const date of candidateDates) {
      if (rosterWeekday(date) !== rule.day_of_week || skipped.has(`${rule.id}:${rosterWeekStart(date)}`)) continue;
      const bounds = availabilityTimes(date, "specific", String(rule.start_time).slice(0, 5), String(rule.end_time).slice(0, 5));
      if (!bounds) throw new Error("Cannot interpret availability at this daylight-saving boundary.");
      if (workRangesOverlap(start, end, bounds.startISO, bounds.endISO)) intervals.push({ start: bounds.startISO, end: bounds.endISO });
    }
  }
  const key = [...new Set(intervals.map(i => `${new Date(i.start).toISOString()}/${new Date(i.end).toISOString()}`))].sort();
  return { signature: key.join("|"), labels: key.map(i => {
    const [a, b] = i.split("/");
    return `${rosterDateLabel(melbourneDate(Date.parse(a)))} · ${unavailableLabel(a, b)}`;
  }) };
}
