import { createClient } from "@supabase/supabase-js";
import type { NextApiRequest, NextApiResponse } from "next";
import { attendanceStatuses, type AttendanceStatus } from "../../../lib/clockAttendanceReview";
import { hasClockConflict } from "../../../lib/manualWork";
import { reconcilePayrollAttendance } from "../../../lib/payrollAttendance";
import { melbourneDate } from "../../../lib/rosterCalendar";
import { readRosterRows } from "../../../lib/rosterRows";
import { readReviewClocks, readReviewLeave, readReviewManual } from "../../../lib/server/attendanceReviewEvidence";
import { authorizeStoreRequest, serverSupabaseAdmin } from "../../../lib/server/storeAccess";

const store = "MOOROOLBARK";
const isStatus = (value: unknown): value is AttendanceStatus => typeof value === "string" && Object.hasOwn(attendanceStatuses, value);

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "PATCH") return res.status(405).json({ error: "Method not allowed." });
  const access = await authorizeStoreRequest(req);
  if (!access.allowed) return res.status(access.status).json({ error: "Please check your sign-in and store access." });
  if (!["MANAGER", "OWNER"].includes(access.role)) return res.status(403).json({ error: "Manager or Owner access is required." });
  const { id, status, expected } = req.body ?? {};
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || !isStatus(status) ||
    !expected || !(expected.status === null || isStatus(expected.status)) ||
    ![expected.start, expected.end].every(value => typeof value === "string" && Number.isFinite(Date.parse(value))) ||
    typeof expected.staff !== "string" || !(expected.updated === null ||
      (typeof expected.updated === "string" && Number.isFinite(Date.parse(expected.updated))))) {
    return res.status(400).json({ error: "Check the shift and attendance status." });
  }
  try {
    const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
      global: { headers: { Authorization: req.headers.authorization! } }, auth: { persistSession: false, autoRefreshToken: false },
    });
    const selected = await db.from("shifts")
      .select("id,staff_id,shift_start,shift_end,shift_status,shift_status_updated_at,parent_shift_id,covered_by_staff_id")
      .eq("store_id", store).eq("id", id).maybeSingle();
    if (selected.error || !selected.data) return res.status(404).json({ error: "Could not find this roster shift." });
    const row = selected.data;
    if (row.staff_id !== expected.staff || Date.parse(row.shift_start) !== Date.parse(expected.start) ||
      Date.parse(row.shift_end) !== Date.parse(expected.end) || (row.shift_status ?? null) !== expected.status ||
      (row.shift_status_updated_at ?? null) !== expected.updated) {
      return res.status(409).json({ error: "This shift changed. Refresh and check it again." });
    }
    const current = row.shift_status ?? "SCHEDULED";
    if (!isStatus(current) || row.parent_shift_id != null || row.covered_by_staff_id != null) {
      return res.status(409).json({ error: "Use Roster for cover or leave changes." });
    }
    if (status === current) return res.status(200).json({ unchanged: true });
    if (status === "ABSENT" && Date.parse(row.shift_end) > Date.now()) {
      return res.status(409).json({ error: "Only an ended shift can be marked absent." });
    }
    const [children, reviewed, reviewedVersions, manual, clocks, leave] = await Promise.all([
      serverSupabaseAdmin.from("shifts").select("id").eq("store_id", store).eq("parent_shift_id", id).limit(1),
      serverSupabaseAdmin.from("work_periods").select("id").eq("matched_shift_id", id).eq("status", "READY").limit(1),
      serverSupabaseAdmin.from("work_period_versions").select("id").eq("matched_shift_id", id)
        .in("change_source", ["MANAGER", "OWNER", "LEGACY_IMPORT"]).limit(1),
      readReviewManual(store, row.staff_id, row.shift_start, row.shift_end, id),
      readReviewClocks(row.staff_id, row.shift_start, row.shift_end, id),
      readReviewLeave(store, row.staff_id, row.shift_start, row.shift_end),
    ]);
    if ([children, reviewed, reviewedVersions].some(result => result.error)) {
      return res.status(503).json({ error: "Attendance history could not be verified. No status was changed." });
    }
    if (children.data?.length || reviewed.data?.length || reviewedVersions.data?.length || manual || leave) {
      return res.status(409).json({ error: "This shift has cover, leave or attendance history. Review it before changing the status." });
    }
    const subject = { staff_id: row.staff_id, actual_start_at: row.shift_start, actual_end_at: row.shift_end };
    if (["ABSENT", "CANCELLED"].includes(status) && (clocks.some(clock => clock.shift_id === id) || hasClockConflict(subject, clocks))) {
      return res.status(409).json({ error: "A device clock exists for this shift. Review the clock instead." });
    }
    if (status === "WORKED") {
      const near = await readRosterRows(db, store, row.shift_start, row.shift_end);
      const candidates = reconcilePayrollAttendance(near.map(shift => shift.id === id ? { ...shift, shift_status: "SCHEDULED" } : shift),
        clocks, melbourneDate(Date.parse(row.shift_start) - 86400000), melbourneDate(Date.parse(row.shift_end) + 86400000)).devices;
      if (!candidates.some(clock => clock.shift?.id === id && clock.minutes > 0 && !clock.rateHeld)) {
        return res.status(409).json({ error: "No verified completed clock matches. Use Confirm as rostered or Different times instead." });
      }
    }
    let update = db.from("shifts").update({
      shift_status: status, shift_status_updated_by: access.actorId, shift_status_updated_at: new Date().toISOString(),
    }).eq("store_id", store).eq("id", id).eq("staff_id", row.staff_id)
      .eq("shift_start", row.shift_start).eq("shift_end", row.shift_end)
      .is("parent_shift_id", null).is("covered_by_staff_id", null);
    update = row.shift_status == null ? update.is("shift_status", null) : update.eq("shift_status", row.shift_status);
    update = row.shift_status_updated_at == null ? update.is("shift_status_updated_at", null) : update.eq("shift_status_updated_at", row.shift_status_updated_at);
    const written = await update.select("id").maybeSingle();
    if (written.error || !written.data) return res.status(409).json({ error: "The shift did not save. Refresh and try again." });
    return res.status(200).json({ updated: true });
  } catch {
    return res.status(503).json({ error: "Could not verify attendance or save the shift status. Refresh to check before retrying." });
  }
}
