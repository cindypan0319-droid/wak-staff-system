import type { NextApiRequest, NextApiResponse } from "next";
import { authorizeStoreRequest, serverSupabaseAdmin as db } from "../../../lib/server/storeAccess";
import { isLegacyLeave, availabilityTimes } from "../../../lib/rosterAvailability";
import { isRosterDate, rosterWeekday } from "../../../lib/rosterCalendar";

const store = "MOOROOLBARK";
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed." });
  const actor = await authorizeStoreRequest(req);
  if (!actor.allowed) return res.status(actor.status).json({ error: "Please check your sign-in and store access." });
  if (actor.role === "STAFF") return res.status(403).json({ error: "Manager or Owner access is required." });
  const { id = null, kind, staffId, date, mode, start, end, note, previous } = req.body ?? {};
  if (!["oneoff", "recurring"].includes(kind) || !["all", "specific"].includes(mode) || !isRosterDate(date) ||
    typeof staffId !== "string" || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(staffId) ||
    typeof note !== "string" || note.length > 500 || (kind === "oneoff" && isLegacyLeave(note)) ||
    (id !== null && (!Number.isSafeInteger(id) || id <= 0 || !previous)) ||
    (mode === "specific" && (![start, end].every(time => typeof time === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) || start === end))) {
    return res.status(400).json({ error: "Check the employee, date and times. Use the separate Leave tab for leave records." });
  }
  const bounds = availabilityTimes(date, mode, start, end);
  if (!bounds) return res.status(400).json({ error: "The selected times are invalid in Melbourne." });
  const [employee, roster] = await Promise.all([
    db.from("profiles").select("is_active").eq("id", staffId).maybeSingle(),
    db.from("staff_pay_rates").select("staff_id").eq("store_id", store).eq("staff_id", staffId).maybeSingle(),
  ]);
  if (employee.error || roster.error) return res.status(503).json({ error: "Unable to verify this employee." });
  if (!employee.data || (!employee.data.is_active && id === null) || !roster.data) {
    return res.status(400).json({ error: "This employee is not available for this store." });
  }
  const table = kind === "recurring" ? "staff_unavailability_recurring" : "staff_unavailability";
  const range = kind === "recurring" ? {
    start_time: mode === "all" ? "00:00:00" : `${start}:00`,
    end_time: mode === "all" ? "24:00:00" : `${end}:00`,
    day_of_week: rosterWeekday(date),
  } : { start_at: bounds.startISO, end_at: bounds.endISO };
  if (id === null) {
    const result = await db.from(table).insert({ ...range, store_id: store, staff_id: staffId, reason: note.trim() || null,
      ...(kind === "oneoff" ? { created_by: actor.actorId } : {}) });
    if (result.error) return res.status(503).json({ error: "Unable to save unavailability." });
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
  return res.status(200).json({ saved: true });
}
