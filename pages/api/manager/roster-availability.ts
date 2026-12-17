import type { NextApiRequest, NextApiResponse } from "next";
import { authorizeStoreRequest, serverSupabaseAdmin as db } from "../../../lib/server/storeAccess";
import { availabilityConflicts, availabilityConflictKeys, availabilityRange, isLegacyLeave, availabilityTimes,
  MAX_AVAILABILITY_RANGE_DAYS } from "../../../lib/rosterAvailability";
import { effectiveRosterIntervals, isRosterDate, rosterWeekday, rosterWeekStart } from "../../../lib/rosterCalendar";
import { readRosterRows } from "../../../lib/rosterRows";

const store = "MOOROOLBARK";
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed." });
  const actor = await authorizeStoreRequest(req);
  if (!actor.allowed) return res.status(actor.status).json({ error: "Please check your sign-in and store access." });
  if (actor.role === "STAFF") return res.status(403).json({ error: "Manager or Owner access is required." });
  const { id = null, kind, staffId, date, endDate, mode, start, end, note, previous, acknowledged, previewOnly = false } = req.body ?? {};
  if (!["oneoff", "recurring"].includes(kind) || !["all", "specific", "range"].includes(mode) || !isRosterDate(date) ||
    typeof previewOnly !== "boolean" || (mode === "range" && kind !== "oneoff") || (previewOnly && mode !== "range") ||
    typeof staffId !== "string" || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(staffId) ||
    typeof note !== "string" || note.length > 500 || (kind === "oneoff" && isLegacyLeave(note)) ||
    (id !== null && (!Number.isSafeInteger(id) || id <= 0 || (!previewOnly && !previous))) ||
    (mode === "specific" && (![start, end].every(time => typeof time === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) || start === end))) {
    return res.status(400).json({ error: "Check the employee, date and times. Use the separate Leave tab for leave records." });
  }
  const bounds = mode === "range" ? availabilityRange(date, endDate) : availabilityTimes(date, mode, start, end);
  if (!bounds) return res.status(400).json({ error: mode === "range"
    ? `Choose a start and end date in order, up to ${MAX_AVAILABILITY_RANGE_DAYS} days including both dates.`
    : "The selected times are invalid in Melbourne." });
  const [employee, storeRate] = await Promise.all([
    db.from("profiles").select("is_active").eq("id", staffId).maybeSingle(),
    db.from("staff_pay_rates").select("staff_id").eq("store_id", store).eq("staff_id", staffId).limit(1),
  ]);
  if (employee.error || storeRate.error) return res.status(503).json({ error: "Unable to verify this employee. Your changes were not saved." });
  if (!employee.data || (!employee.data.is_active && id === null)) {
    return res.status(400).json({ error: "Choose an active employee to add unavailability." });
  }
  if (!storeRate.data?.length && id === null) {
    // A roster assignment already verifies the store. Do not require an existing
    // pay rate just to record availability, and do not allow unrelated profiles.
    const assigned = await db.from("shifts").select("id").eq("store_id", store).eq("staff_id", staffId).limit(1);
    if (assigned.error) return res.status(503).json({ error: "Unable to verify this employee’s store. Your changes were not saved." });
    if (!assigned.data?.length) return res.status(400).json({ error: "This employee is not assigned to this store. Check their employee settings." });
  }
  const table = kind === "recurring" ? "staff_unavailability_recurring" : "staff_unavailability";
  const range = kind === "recurring" ? {
    start_time: mode === "all" ? "00:00:00" : `${start}:00`,
    end_time: mode === "all" ? "24:00:00" : `${end}:00`,
    day_of_week: rosterWeekday(date),
  } : { start_at: bounds.startISO, end_at: bounds.endISO };
  const [rows, skip] = await Promise.all([
    readRosterRows(db, store, bounds.startISO, bounds.endISO, mode === "range" ? staffId : undefined).catch(() => null),
    kind === "recurring" && id !== null
      ? db.from("staff_unavailability_recurring_overrides").select("rule_id").eq("rule_id", id).eq("week_start", rosterWeekStart(date)).limit(1)
      : null,
  ]);
  if (!rows || skip?.error) return res.status(503).json({ error: "Unable to check for roster conflicts. Your changes were not saved. Try again." });
  const conflicts = skip?.data?.length ? [] : availabilityConflicts(effectiveRosterIntervals(rows), staffId, bounds.startISO, bounds.endISO);
  if (previewOnly) return res.status(200).json({ conflicts });
  const keys = availabilityConflictKeys(conflicts);
  if (keys.length && (!Array.isArray(acknowledged) || keys.length !== acknowledged.length ||
    keys.some((key, i) => key !== acknowledged[i]))) {
    return res.status(409).json({ conflicts });
  }
  if (id === null) {
    const result = await db.from(table).insert({ ...range, store_id: store, staff_id: staffId, reason: note.trim() || null,
      ...(kind === "oneoff" ? { created_by: actor.actorId } : {}) });
    if (result.error?.code === "23505") return res.status(409).json({ error: "An unavailability record already exists for that employee and period. Refresh to review it." });
    if (result.error) return res.status(503).json({ error: "Unable to save unavailability. Your changes were not saved. Try again." });
  } else {
    const fields = kind === "recurring" ? "start_time,end_time,day_of_week" : "start_at,end_at";
    const result = await db.from(table).select(`reason,${fields}`).eq("store_id", store).eq("staff_id", staffId).eq("id", id).maybeSingle();
    const record = result.data as Record<string, unknown> | null;
    if (result.error || !record || (kind === "oneoff" && isLegacyLeave(record.reason as string | null)) ||
      fields.split(",").some(key => record[key] !== previous[key]) || record.reason !== previous.reason) {
      return res.status(409).json({ error: "The unavailable record changed, or it belongs to Leave. Refresh before editing." });
    }
    let update = db.from(table).update({ ...range, reason: note.trim() || null }).eq("store_id", store).eq("staff_id", staffId).eq("id", id);
    for (const key of fields.split(",")) update = update.eq(key, record[key]);
    update = record.reason === null ? update.is("reason", null) : update.eq("reason", record.reason);
    const saved = await update.select("id").maybeSingle();
    if (saved.error || !saved.data) return res.status(409).json({ error: "Unable to save this version. Refresh before retrying." });
  }
  return res.status(200).json({ saved: true, conflictCount: new Set(conflicts.map(item => item.shiftId)).size });
}
