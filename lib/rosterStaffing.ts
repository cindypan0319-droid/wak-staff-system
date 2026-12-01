import { defaultStaffing, rosterWeekday, shiftRosterDate, type StaffingTarget } from "./rosterCalendar";

export type StaffingChange = {
  id: number;
  kind: "weekly" | "date";
  effective_date: string;
  weekly: StaffingTarget[] | null;
  override: StaffingTarget | null;
  changed_at: string;
  actor_name?: string | null;
};
export const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const initialStaffing = Array.from({ length: 7 }, (_, n) => defaultStaffing(shiftRosterDate("2026-12-06", n)));

export function staffingForDate(changes: StaffingChange[], date: string) {
  let weekly: StaffingChange | undefined, exact: StaffingChange | undefined;
  for (const change of changes) {
    if (change.kind === "weekly" && change.effective_date <= date && (!weekly ||
      change.effective_date > weekly.effective_date || (change.effective_date === weekly.effective_date && change.id > weekly.id))) weekly = change;
    if (change.kind === "date" && change.effective_date === date && (!exact || change.id > exact.id)) exact = change;
  }
  return {
    target: exact?.override ?? weekly?.weekly?.[rosterWeekday(date)] ?? initialStaffing[rosterWeekday(date)],
    weekly, exact,
  };
}
