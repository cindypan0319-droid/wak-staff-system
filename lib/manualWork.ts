import type { SupabaseClient } from "@supabase/supabase-js";
import { rosterBounds } from "./rosterCalendar";
import { ROSTER_ATTENDANCE_NOTE } from "./rosterAttendance";

export type ManualWork = {
  id: number; staff_id: string; status: "READY" | "NEEDS_REVIEW"; matched_shift_id: number | null;
  created_by: string; created_at: string; version_id: number; actual_start_at: string; actual_end_at: string;
  payable_start_at: string | null; payable_end_at: string | null; manual_hourly_rate: number | null;
  reason_note: string | null; reviewed_by: string | null; reviewed_at: string | null;
};
type ClockEvidence = {
  staff_id: string; clock_in_at: string | null; clock_out_at: string | null;
  adjusted_clock_in_at?: string | null; adjusted_clock_out_at?: string | null;
};
export async function loadManualWork(client: SupabaseClient, store: string, from: string, to: string) {
  const { startISO, endISO } = rosterBounds(from, to);
  const rows: ManualWork[] = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await client.from("wak_manual_work_records").select("*").eq("store_id", store)
      .gte("actual_start_at", startISO).lt("actual_start_at", endISO).order("actual_start_at").order("id").range(offset, offset + 499);
    if (error) throw new Error("Could not load manual work records.");
    rows.push(...(data as ManualWork[] ?? []));
    if (!data || data.length < 500) return rows;
  }
}
export async function changeManualWork<T = unknown>(client: SupabaseClient, input: object): Promise<T> {
  const { data } = await client.auth.getSession();
  if (!data.session?.access_token) throw new Error("Please sign in again.");
  const res = await fetch("/api/manager/manual-work", { method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session.access_token}` },
    body: JSON.stringify(input) });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error ?? "Could not save attendance.");
  return body as T;
}
const ms = (value: string | null | undefined) => value ? Date.parse(value) : NaN;
export function hasClockConflict(row: Pick<ManualWork, "staff_id" | "actual_start_at" | "actual_end_at">, clocks: ClockEvidence[]) {
  const start = ms(row.actual_start_at), end = ms(row.actual_end_at);
  return clocks.some(c => {
    if (c.staff_id !== row.staff_id) return false;
    const inAt = ms(c.adjusted_clock_in_at ?? c.clock_in_at), outAt = ms(c.adjusted_clock_out_at ?? c.clock_out_at);
    return (inAt < end && (outAt > start || (!Number.isFinite(outAt) && inAt >= start - 86400000))) ||
      (ms(c.clock_in_at) < end && ms(c.clock_out_at) > start);
  });
}
export function manualPay(rows: ManualWork[], clocks: ClockEvidence[]) {
  return rows.flatMap(row => {
    if (row.status !== "READY" || row.manual_hourly_rate == null || hasClockConflict(row, clocks)) return [];
    const minutes = (ms(row.payable_end_at) - ms(row.payable_start_at)) / 60000;
    if (!(minutes > 0)) return [];
    const hours = Math.round(minutes * 100 / 60) / 100;
    const rate = Number(row.manual_hourly_rate);
    return [{ row, hours, rate, pay: Math.round(hours * rate * 100) / 100 }];
  });
}
export function manualReplacesRoster(row: ManualWork, shift: { id: number; staff_id: string; shift_start: string; shift_end: string }) {
  return row.staff_id === shift.staff_id && (row.matched_shift_id === shift.id ||
    (ms(row.actual_start_at) < ms(shift.shift_end) && ms(shift.shift_start) < ms(row.actual_end_at)));
}

// A reviewed exact shift is a single attendance source, not an addition to a
// roster fallback or to a different non-overlapping clock picked by the legacy
// report's fuzzy matcher. manualPay has already excluded actual clock conflicts.
export function confirmedRosterReplaces(row: ManualWork, shift: { id: number; staff_id: string; shift_start: string; shift_end: string }) {
  return row.status === "READY" && row.reason_note === ROSTER_ATTENDANCE_NOTE &&
    row.staff_id === shift.staff_id && row.matched_shift_id === shift.id &&
    ms(row.actual_start_at) === ms(shift.shift_start) && ms(row.actual_end_at) === ms(shift.shift_end);
}
