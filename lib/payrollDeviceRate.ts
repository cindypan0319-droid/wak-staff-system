import { rosterWeekday } from "./rosterCalendar";

// Published Victorian dates, including substitute/additional holidays.
// https://business.vic.gov.au/business-information/public-holidays/victorian-public-holidays-2025
// https://business.vic.gov.au/business-information/public-holidays/victorian-public-holidays-2026
// https://business.vic.gov.au/business-information/public-holidays/victorian-public-holidays-2027
const holidays: Record<string, readonly string[]> = {
  "2025": ["01-01", "01-27", "03-10", "04-18", "04-19", "04-20", "04-21", "04-25", "06-09", "09-26", "11-04", "12-25", "12-26"],
  "2026": ["01-01", "01-26", "03-09", "04-03", "04-04", "04-05", "04-06", "04-25", "06-08", "09-25", "11-03", "12-25", "12-26", "12-28"],
  "2027": ["01-01", "01-26", "03-08", "03-26", "03-27", "03-28", "03-29", "04-25", "06-14", "11-02", "12-25", "12-26", "12-27", "12-28"],
};
type RateColumn = "weekday_rate" | "saturday_rate" | "sunday_rate" | "holiday_rate";
export type StaffPayrollRate = Record<RateColumn, number | null> & { staff_id: string; updated_at: string | null };
export type DevicePayDay = "WEEKDAY" | "SATURDAY" | "SUNDAY" | "PUBLIC_HOLIDAY" | "RATE_REVIEW";
const byDay: Record<Exclude<DevicePayDay, "RATE_REVIEW">, RateColumn> = {
  WEEKDAY: "weekday_rate", SATURDAY: "saturday_rate", SUNDAY: "sunday_rate", PUBLIC_HOLIDAY: "holiday_rate",
};

export function devicePayrollRate(date: string, start: number, rates: readonly StaffPayrollRate[]) {
  const year = date.slice(0, 4);
  const official = holidays[year];
  const weekday = rosterWeekday(date);
  // The 2027 Grand Final Friday has not been confirmed. Do not silently use a weekday rate.
  const day: DevicePayDay = official?.includes(date.slice(5)) ? "PUBLIC_HOLIDAY" :
    !official || !Number.isFinite(weekday) || (year === "2027" && weekday === 5) ? "RATE_REVIEW" :
    weekday === 6 ? "SATURDAY" : weekday === 0 ? "SUNDAY" : "WEEKDAY";
  if (day === "RATE_REVIEW") return { day, rate: null, issue: "Holiday calendar not verified for this date." };
  if (rates.length !== 1) return { day, rate: null, issue: rates.length ? "Conflicting rate settings." : "No pay rate set for this employee." };
  const row = rates[0], rate = row[byDay[day]];
  const changedAt = row.updated_at ? Date.parse(row.updated_at) : NaN;
  if (rate == null || !Number.isFinite(rate) || rate <= 0 || rate >= 100000) {
    return { day, rate: null, issue: "No valid rate set for this day type." };
  }
  if (!Number.isFinite(start) || !Number.isFinite(changedAt) || changedAt > start) {
    return { day, rate: null, issue: "Historical rate could not be verified." };
  }
  return { day, rate, issue: null };
}
