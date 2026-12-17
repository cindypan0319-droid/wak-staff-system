import type { SupabaseClient } from "@supabase/supabase-js";
import type { RosterShift } from "./rosterCalendar";

const fields = "id, staff_id, shift_start, shift_end, shift_status, parent_shift_id, cover_note, covered_by_staff_id";
export type RosterRow = RosterShift & { cover_note: string | null; covered_by_staff_id: string | null };

export async function readRosterRows(client: SupabaseClient, store: string, start: string, end: string, staffId?: string) {
  const rows: RosterRow[] = [];
  const batchSize = 500;
  for (let offset = 0; ; offset += batchSize) {
    let query = client.from("shifts").select(fields).eq("store_id", store)
      .lt("shift_start", end).gt("shift_end", start).order("shift_start").order("id");
    if (staffId) query = query.eq("staff_id", staffId).range(offset, offset + batchSize - 1);
    const base = await query;
    if (base.error) throw new Error("无法读取排班。");
    const page = (base.data ?? []) as RosterRow[];
    rows.push(...page);
    if (!staffId || page.length < batchSize) break;
  }
  const parents = rows.filter(row => row.shift_status === "COVERED").map(row => row.id);
  if (!parents.length) return rows;
  // A parent in this window can have a partial cover outside the window.
  for (let i = 0; i < parents.length; i += 50) {
    const children = await client.from("shifts").select(fields).eq("store_id", store)
      .in("parent_shift_id", parents.slice(i, i + 50));
    if (children.error) throw new Error("无法读取替班。");
    const ids = new Set(rows.map(row => row.id));
    for (const row of children.data as RosterRow[]) if (!ids.has(row.id)) rows.push(row);
  }
  return rows;
}
