import { serverSupabaseAdmin as db } from "./storeAccess";
import {
  rosterAttendanceIssue, sameRosterAttendance, ROSTER_ATTENDANCE_NOTE, ROSTER_ATTENDANCE_BATCH_LIMIT,
  type RosterAttendanceSelection, type RosterAttendanceResult,
} from "../rosterAttendance";

const store = "MOOROOLBARK";
const fields = "id,staff_id,shift_start,shift_end,shift_status,parent_shift_id,covered_by_staff_id,break_minutes,hourly_rate";

export function rosterSelections(value: unknown): RosterAttendanceSelection[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > ROSTER_ATTENDANCE_BATCH_LIMIT) return null;
  const ids = new Set<number>();
  for (const row of value) {
    if (!row || typeof row !== "object" || !Number.isSafeInteger(row.id) || row.id < 1 || ids.has(row.id) ||
      typeof row.staff_id !== "string" || typeof row.shift_start !== "string" || typeof row.shift_end !== "string" ||
      !Number.isFinite(Date.parse(row.shift_start)) || !Number.isFinite(Date.parse(row.shift_end)) ||
      !(row.break_minutes === null || Number.isInteger(row.break_minutes)) ||
      !(row.hourly_rate === null || Number.isFinite(row.hourly_rate))) return null;
    ids.add(row.id);
  }
  return value;
}

async function verifyShift(selection: RosterAttendanceSelection) {
  const [roster, covers] = await Promise.all([
    db.from("shifts").select(fields).eq("store_id", store).eq("id", selection.id).maybeSingle(),
    db.from("shifts").select("id,shift_status").eq("store_id", store).eq("parent_shift_id", selection.id),
  ]);
  if (roster.error || covers.error) throw new Error("Could not check the latest roster.");
  if (!roster.data || !sameRosterAttendance(roster.data, selection)) throw new Error("The roster changed. Refresh and check the times again.");
  const issue = rosterAttendanceIssue(roster.data,
    (covers.data ?? []).some(c => !["CANCELLED", "ABSENT", "SICK"].includes(c.shift_status ?? "")));
  if (issue) throw new Error(issue);
  const leave = await db.from("staff_unavailability").select("reason").eq("store_id", store)
    .eq("staff_id", roster.data.staff_id).lt("start_at", roster.data.shift_end).gt("end_at", roster.data.shift_start);
  if (leave.error) throw new Error("Could not verify leave.");
  if (leave.data?.some(row => /annual leave|sick leave/i.test(row.reason ?? ""))) throw new Error("This shift overlaps leave. Review it individually.");
  return roster.data;
}

const readWork = (id: number) => db.from("wak_manual_work_records")
  .select("id,version_id,status,staff_id,matched_shift_id,actual_start_at,actual_end_at,reason_note,manual_hourly_rate")
  .eq("store_id", store).eq("id", id).maybeSingle();

function message(error: { message: string }) {
  if (error.message.includes("MANUAL_CLOCK_OVERLAP")) return "A device clock overlaps this shift. Review that clock instead.";
  if (error.message.includes("OVERLAP")) return "Overlapping roster or attendance. Review this shift individually.";
  if (error.message.includes("VERSION_CONFLICT")) return "The attendance changed. Refresh before trying again.";
  return "Could not verify or approve attendance. Review this shift individually.";
}

export async function confirmRosterAttendance(actor: string, selections: RosterAttendanceSelection[]) {
  const results: RosterAttendanceResult[] = [];
  for (const selection of selections) {
    let prepared = false;
    try {
      const shift = await verifyShift(selection);
      const rate = shift.hourly_rate;
      const args = { p_actor: actor, p_staff: shift.staff_id, p_start: shift.shift_start, p_end: shift.shift_end,
        p_shift: shift.id, p_note: ROSTER_ATTENDANCE_NOTE, p_rate: rate, p_id: null, p_version: null };
      // The existing RPC locks by employee and deduplicates by employee, exact times and matched shift.
      const staged = await db.rpc("wak_save_manual_work", args);
      if (staged.error) throw new Error(message(staged.error));
      const work = await readWork(staged.data);
      if (work.error || !work.data) throw new Error("Attendance status could not be read. Refresh before trying again.");
      const row = work.data;
      if (row.reason_note !== ROSTER_ATTENDANCE_NOTE || row.staff_id !== shift.staff_id || row.matched_shift_id !== shift.id ||
        Date.parse(row.actual_start_at) !== Date.parse(shift.shift_start) || Date.parse(row.actual_end_at) !== Date.parse(shift.shift_end) ||
        row.manual_hourly_rate == null || Number(row.manual_hourly_rate) !== Number(rate))
        throw new Error("Another manual record exists. Review it separately.");
      if (row.status !== "READY") {
        prepared = true;
        await verifyShift(selection);
        const approval = await db.rpc("wak_save_manual_work", { ...args, p_id: row.id, p_version: row.version_id });
        if (approval.error) {
          const latest = await readWork(row.id);
          if (latest.error || latest.data?.status !== "READY" || latest.data?.reason_note !== ROSTER_ATTENDANCE_NOTE) {
            throw new Error(message(approval.error));
          }
        }
      }
      results.push({ id: shift.id, status: "confirmed" });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Could not confirm attendance.";
      results.push({ id: selection.id, status: "failed",
        message: prepared ? `${detail} Check Attendance Records; this may still be awaiting approval.` : detail });
    }
  }
  return results;
}
