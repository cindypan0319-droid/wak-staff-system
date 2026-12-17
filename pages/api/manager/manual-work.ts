import type { NextApiRequest, NextApiResponse } from "next";
import { authorizeStoreRequest, serverSupabaseAdmin } from "../../../lib/server/storeAccess";
import { isRosterDate, melbourneDate, rosterShiftTimes } from "../../../lib/rosterCalendar";
import { rosterRateColumn } from "../../../lib/rosterCreateRate";
import { confirmRosterAttendance, rosterSelections } from "../../../lib/server/confirmRosterAttendance";

const store = "MOOROOLBARK";
const validId = (id: unknown) => typeof id === "number" && Number.isSafeInteger(id) && id > 0;
const errors: Record<string, string> = {
  MANUAL_NOT_AUTHORIZED: "Manager or Owner access is required.",
  MANUAL_VERSION_CONFLICT: "This record changed. Refresh before reviewing it again.",
  MANUAL_CLOCK_OVERLAP: "A device or adjusted clock already overlaps this time. Review that clock instead.",
  MANUAL_ROSTER_OVERLAP: "This time overlaps a rostered shift. Open that shift's missing-clock action instead.",
  MANUAL_WORK_OVERLAP: "Another attendance record overlaps this time or already covers the shift.",
  MANUAL_SHIFT_MISMATCH: "The roster match changed. Review the existing roster and clock records first.",
  MANUAL_COVER_MISMATCH: "The cover no longer matches the roster, or the recorded times fall outside the cover shift. Refresh and check the shift.",
  MANUAL_INVALID_DETAILS: "Enter a completed time range within one Melbourne date and a reason.",
  MANUAL_BREAK_EXCEEDS_WORK: "The roster break is longer than this work period.",
  MANUAL_STAFF_NOT_IN_STORE: "This employee does not have a pay rate at this store.",
  MANUAL_NOT_FOUND: "The work record was not found.",
  ATTENDANCE_REVIEW_PAYABLE_OVERLAP: "An approved attendance record already covers this time.",
};

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed." });
  const access = await authorizeStoreRequest(req);
  if (!access.allowed) return res.status(access.status).json({ error: "Please check your sign-in and store access." });
  if (!["OWNER", "MANAGER"].includes(access.role)) return res.status(403).json({ error: "Manager or Owner access is required." });
  const body = req.body ?? {};
  if (body.action === "confirm_roster") {
    const selections = rosterSelections(body.shifts);
    if (!selections) return res.status(400).json({ error: "Select up to 20 different completed shifts." });
    return res.status(200).json({ results: await confirmRosterAttendance(access.actorId, selections) });
  }
  const args: Record<string, unknown> = {
    p_actor: access.actorId, p_staff: null, p_start: null, p_end: null, p_shift: null,
    p_note: null, p_rate: null, p_id: null, p_version: null,
  };
  if (body.action === "approve" && validId(body.id) && validId(body.version)) {
    Object.assign(args, { p_id: body.id, p_version: body.version });
  } else if (body.action === "add") {
    const { staffId, date, start, end, reason, shiftId = null } = body;
    if (!isRosterDate(date) || typeof staffId !== "string" || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(staffId) ||
      typeof start !== "string" || typeof end !== "string" || typeof reason !== "string" ||
      !reason.trim() || reason.length > 500 || (shiftId !== null && !validId(shiftId))) {
      return res.status(400).json({ error: "Enter the employee, work date, time range and reason." });
    }
    const range = rosterShiftTimes(date, start, end);
    if (!range || melbourneDate(Date.parse(range.endISO)) !== date || Date.parse(range.endISO) > Date.now()) {
      return res.status(400).json({ error: "Enter completed work within one Melbourne date. Split overnight work by date." });
    }
    const [profile, rates] = await Promise.all([
      serverSupabaseAdmin.from("profiles").select("id").eq("id", staffId).maybeSingle(),
      serverSupabaseAdmin.from("staff_pay_rates").select("weekday_rate,saturday_rate,sunday_rate,holiday_rate")
        .eq("staff_id", staffId).eq("store_id", store).maybeSingle(),
    ]);
    if (rates.error || profile.error) return res.status(503).json({ error: "Could not verify staff or pay settings." });
    if (!profile.data || !rates.data) return res.status(400).json({ error: "This employee has no pay settings at this store." });
    let rate: unknown = rates.data[rosterRateColumn(date, "clock")];
    if (shiftId !== null) {
      const result = await serverSupabaseAdmin.from("shifts").select("hourly_rate")
        .eq("id", shiftId).eq("store_id", store).eq("staff_id", staffId).maybeSingle();
      if (result.error || !result.data) return res.status(409).json({ error: "The roster shift could not be verified." });
      rate = result.data.hourly_rate ?? rate;
    }
    if (rate == null || !Number.isFinite(Number(rate)) || Number(rate) < 0) {
      return res.status(400).json({ error: "A valid pay rate is required for this work date." });
    }
    Object.assign(args, { p_staff: staffId, p_start: range.startISO, p_end: range.endISO,
      p_shift: shiftId, p_note: reason.trim(), p_rate: Number(rate) });
  } else return res.status(400).json({ error: "Invalid attendance request." });

  const result = await serverSupabaseAdmin.rpc("wak_save_manual_work", args);
  if (result.error) {
    const known = Object.keys(errors).find(key => result.error?.message.includes(key));
    return known
      ? res.status(known === "MANUAL_NOT_AUTHORIZED" ? 403 : 409).json({ error: errors[known] })
      : res.status(503).json({ error: "The work record could not be saved." });
  }
  return res.status(200).json({ id: result.data });
}
