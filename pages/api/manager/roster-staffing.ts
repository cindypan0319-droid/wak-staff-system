import type { NextApiRequest, NextApiResponse } from "next";
import { authorizeStoreRequest, serverSupabaseAdmin } from "../../../lib/server/storeAccess";
import { isRosterDate, melbourneDate } from "../../../lib/rosterCalendar";

const valid = (value: unknown) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return Object.keys(row).length === 2 && ["day", "night"].every(key => {
    const n = row[key];
    return n === null || (typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 99);
  });
};

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Cache-Control", "no-store");
  if (!["GET", "POST"].includes(req.method ?? "")) return res.status(405).json({ error: "Method not allowed." });
  const access = await authorizeStoreRequest(req);
  if (!access.allowed) return res.status(access.status).json({ error: "Please check your sign-in and store access." });
  if (!["OWNER", "MANAGER"].includes(access.role)) return res.status(403).json({ error: "Manager or Owner access is required." });
  if (req.method === "POST") {
    const { kind, date, expected, values } = req.body ?? {};
    if (!isRosterDate(date) || !["weekly", "date"].includes(kind) ||
      !(expected === null || (Number.isSafeInteger(expected) && expected > 0)) ||
      (kind === "weekly" && (date < melbourneDate() || !Array.isArray(values) ||
        values.length !== 7 || !values.every(valid))) ||
      (kind === "date" && values !== null && !valid(values))) {
      return res.status(400).json({ error: "Check the effective date and enter whole numbers from 0 to 99, or leave a value unset." });
    }
    const { error } = await serverSupabaseAdmin.rpc("wak_save_roster_staffing", {
      p_actor: access.actorId, p_kind: kind, p_date: date, p_values: values, p_expected: expected,
    });
    if (error) return error.message.includes("STAFFING_CONFLICT")
      ? res.status(409).json({ error: "These requirements changed elsewhere. Reload the rules before saving again." })
      : res.status(503).json({ error: "Unable to save staffing requirements." });
  }
  const rows = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await serverSupabaseAdmin.from("roster_staffing_changes")
      .select("id,kind,effective_date,weekly,override,changed_at,profiles!changed_by(full_name)")
      .eq("store_id", "MOOROOLBARK").order("id", { ascending: false }).range(offset, offset + 499);
    if (error) return res.status(503).json({ error: "Unable to load staffing requirements." });
    rows.push(...(data ?? []));
    if (!data || data.length < 500) break;
  }
  const seen = new Set<string>();
  return res.status(200).json({ changes: rows.flatMap(({ profiles, ...row }) => {
    const key = `${row.kind}:${row.effective_date}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const profile = (Array.isArray(profiles) ? profiles[0] : profiles) as { full_name?: string } | null;
    return [{ ...row, actor_name: profile?.full_name ?? null }];
  }) });
}
