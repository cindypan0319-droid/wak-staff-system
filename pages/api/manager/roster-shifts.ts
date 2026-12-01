import type { NextApiRequest, NextApiResponse } from "next";
import { createClient } from "@supabase/supabase-js";
import { authorizeStoreRequest, serverSupabaseAdmin } from "../../../lib/server/storeAccess";
import { checkRosterOverlap, isRosterDate, rosterShiftTimes } from "../../../lib/rosterCalendar";
import { readRosterRows } from "../../../lib/rosterRows";
import { rosterRateColumn } from "../../../lib/rosterCreateRate";
import { rosterConflicts } from "../../../lib/server/rosterConflicts";

const store = "MOOROOLBARK"; // The existing WAK roster is explicitly scoped to this store.
const pending = new Set<string>();

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const editing = req.method === "PATCH";
  if (req.method !== "POST" && !editing) {
    res.setHeader("Allow", "POST, PATCH");
    return res.status(405).json({ error: "Method not allowed." });
  }
  const access = await authorizeStoreRequest(req);
  if (!access.allowed) return res.status(access.status).json({ error: "Please check your sign-in and store access." });
  if (access.role !== "MANAGER" && access.role !== "OWNER") {
    return res.status(403).json({ error: "Manager or Owner access is required." });
  }
  const { date, start, end, staffId, coverShiftId, shiftId, expected, confirmation } = req.body ?? {};
  if (!isRosterDate(date) || typeof start !== "string" || typeof end !== "string" ||
    typeof staffId !== "string" || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(staffId) ||
    (editing && (!Number.isSafeInteger(shiftId) || shiftId <= 0 || !expected ||
      !["staff_id", "shift_start", "shift_end"].every(key => typeof expected[key] === "string") || coverShiftId !== undefined))) {
    return res.status(400).json({ error: "Check the employee, date and shift times." });
  }
  const range = rosterShiftTimes(date, start, end);
  if (!range) return res.status(400).json({ error: "Use different start and end times. Ambiguous daylight-saving times are not accepted." });
  if (coverShiftId !== undefined && (!Number.isSafeInteger(coverShiftId) || coverShiftId <= 0)) {
    return res.status(400).json({ error: "Invalid parent shift." });
  }
  const locks = [`${store}:${staffId.toLowerCase()}`,
    ...(coverShiftId || editing ? [`${store}:shift:${coverShiftId ?? shiftId}`] : [])];
  if (locks.some(lock => pending.has(lock))) return res.status(409).json({ error: "A change to this roster is already being saved." });
  locks.forEach(lock => pending.add(lock));
  try {
    // Keep the caller's existing database policies in addition to the store/role check.
    const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
      global: { headers: { Authorization: req.headers.authorization! } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const rows = await readRosterRows(db, store, range.startISO, range.endISO);
    const existing = checkRosterOverlap(rows, staffId, range.startISO, range.endISO, editing ? shiftId : undefined);
    const duplicate = !editing && (existing.duplicate?.parent_shift_id ?? null) === (coverShiftId ?? null) ? existing.duplicate : undefined;
    const parent = coverShiftId ? rows.find(row => row.id === coverShiftId) : undefined;
    if (coverShiftId && (!parent || parent.parent_shift_id || parent.staff_id === staffId ||
      !["SCHEDULED", "COVERED"].includes(parent.shift_status ?? "SCHEDULED") ||
      Date.parse(range.startISO) < Date.parse(parent.shift_start) || Date.parse(range.endISO) > Date.parse(parent.shift_end))) {
      return res.status(409).json({ error: "A cover must use a different employee and stay within the original shift." });
    }
    if (duplicate && (!parent || parent.shift_status === "COVERED")) return res.status(200).json({ duplicate: true });
    if (existing.overlap && !duplicate) return res.status(409).json({ error: "This employee already has an overlapping shift." });
    let original;
    if (editing) {
      const result = await db.from("shifts").select("id,staff_id,shift_start,shift_end,shift_status,parent_shift_id")
        .eq("store_id", store).eq("id", shiftId).maybeSingle();
      if (result.error || !result.data) return res.status(404).json({ error: "Shift not found. Refresh the roster." });
      original = result.data;
      if (original.staff_id !== expected.staff_id || Date.parse(original.shift_start) !== Date.parse(expected.shift_start) ||
        Date.parse(original.shift_end) !== Date.parse(expected.shift_end)) {
        return res.status(409).json({ error: "This shift changed elsewhere. Reload before editing it." });
      }
      if (original.staff_id === staffId && Date.parse(original.shift_start) === Date.parse(range.startISO) &&
        Date.parse(original.shift_end) === Date.parse(range.endISO)) return res.status(200).json({ unchanged: true });
      const checks = await Promise.all([
        serverSupabaseAdmin.from("shifts").select("id").eq("store_id", store).eq("parent_shift_id", shiftId).limit(1),
        serverSupabaseAdmin.from("work_periods").select("id").eq("matched_shift_id", shiftId).eq("status", "READY").limit(1),
        serverSupabaseAdmin.from("work_period_versions").select("id").eq("matched_shift_id", shiftId)
          .in("change_source", ["MANAGER", "OWNER", "LEGACY_IMPORT"]).limit(1),
        serverSupabaseAdmin.from("time_clock").select("id").eq("shift_id", shiftId).not("adjusted_at", "is", null).limit(1),
      ]);
      if (checks.some(row => row.error)) return res.status(503).json({ error: "Attendance history could not be verified. The shift was not changed." });
      if (original.parent_shift_id || original.shift_status === "COVERED" || checks[0].data?.length) {
        return res.status(409).json({ error: "This shift has a cover relationship. Updating its time or staff here would invalidate the cover." });
      }
      if (checks.slice(1).some(row => row.data?.length)) {
        return res.status(409).json({ error: "This shift has reviewed attendance. Use Clock Adjustment for corrections; the roster and pay records were left unchanged." });
      }
    }
    if (!duplicate) {
      const conflicts = await rosterConflicts(db, store, staffId, range.startISO, range.endISO);
      if (conflicts.signature && conflicts.signature !== confirmation) {
        return res.status(409).json({ code: "UNAVAILABLE", error: "This shift overlaps unavailability.",
          details: conflicts.labels, signature: conflicts.signature });
      }
    }
    if (parent) {
      const otherCover = rows.some(row => row.parent_shift_id === parent.id && row.id !== duplicate?.id &&
        ["SCHEDULED", "WORKED"].includes(row.shift_status ?? "SCHEDULED") &&
        Date.parse(row.shift_start) < Date.parse(range.endISO) && Date.parse(row.shift_end) > Date.parse(range.startISO));
      if (otherCover) return res.status(409).json({ error: "Another cover already overlaps this part of the original shift." });
      const history = await Promise.all(["work_periods", "work_period_versions"].map(table =>
        db.from(table).select("id").eq("matched_shift_id", parent.id).limit(1)));
      if (history.some(result => result.error || result.data?.length)) {
        return res.status(409).json({ error: "Existing attendance history prevents this cover change." });
      }
    }
    const [profile, rate] = await Promise.all([
      db.from("profiles").select("is_active").eq("id", staffId).maybeSingle(),
      db.from("staff_pay_rates").select("weekday_rate,saturday_rate,sunday_rate,holiday_rate")
        .eq("staff_id", staffId).eq("store_id", store).maybeSingle(),
    ]);
    if (profile.error || rate.error) return res.status(503).json({ error: "Staff or store information could not be verified." });
    if ((!profile.data?.is_active && original?.staff_id !== staffId) || !rate.data) {
      return res.status(400).json({ error: "The employee is inactive or has no pay settings at this store." });
    }
    const hourlyRate = Number(rate.data[rosterRateColumn(date, "roster")] ?? 0);
    if (original) {
      const result = await db.from("shifts").update({
        staff_id: staffId, shift_start: range.startISO, shift_end: range.endISO,
        ...(original.staff_id !== staffId ? { hourly_rate: hourlyRate } : {}),
      }).eq("store_id", store).eq("id", shiftId).eq("staff_id", original.staff_id)
        .eq("shift_start", original.shift_start).eq("shift_end", original.shift_end).select("id").maybeSingle();
      if (result.error || !result.data) return res.status(409).json({ error: "Unable to save the shift. Refresh and try again." });
      return res.status(200).json({ updated: true });
    }
    if (!duplicate) {
      const { error } = await db.from("shifts").insert({
        store_id: store, staff_id: staffId, shift_start: range.startISO, shift_end: range.endISO,
        break_minutes: 0, hourly_rate: hourlyRate,
        shift_status: "SCHEDULED", created_by: access.actorId,
        ...(parent ? { parent_shift_id: parent.id } : {}),
      });
      if (error) return res.status(503).json({ error: "Unable to confirm the save. Refresh before retrying." });
    }
    if (parent && parent.shift_status !== "COVERED") {
      const update = db.from("shifts").update({
        shift_status: "COVERED", covered_by_staff_id: staffId,
        shift_status_updated_by: access.actorId, shift_status_updated_at: new Date().toISOString(),
      }).eq("store_id", store).eq("id", parent.id).eq("shift_start", parent.shift_start).eq("shift_end", parent.shift_end);
      const result = await (parent.shift_status == null ? update.is("shift_status", null) :
        update.eq("shift_status", parent.shift_status)).select("id").maybeSingle();
      if (result.error || !result.data) {
        return res.status(409).json({ error: "The cover was recorded but the original shift did not update. Refresh and retry the same cover; it will not create a duplicate." });
      }
    }
    return res.status(duplicate ? 200 : 201).json({ duplicate: false });
  } catch {
    return res.status(503).json({ error: "Unable to verify all roster checks or save the shift. Please try again." });
  } finally {
    locks.forEach(lock => pending.delete(lock));
  }
}
