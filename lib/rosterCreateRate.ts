// Retain the two existing pages' holiday calendars for their respective new shifts.
// This selects the configured snapshot rate only; it does not interpret worked time.
import { rosterWeekday, shiftRosterDate } from "./rosterCalendar";

function easter(year: number) {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451), n = h + l - 7 * m + 114;
  return `${year}-${String(Math.floor(n / 31)).padStart(2, "0")}-${String(n % 31 + 1).padStart(2, "0")}`;
}
export function rosterRateColumn(date: string, source: "roster" | "clock") {
  const year = Number(date.slice(0, 4));
  const nth = (month: string, day: number, n: number) => {
    const first = `${year}-${month}-01`;
    return shiftRosterDate(first, (day - rosterWeekday(first) + 7) % 7 + (n - 1) * 7);
  };
  const holidays = new Set([
    ...["01-01", "01-26", "04-25", "12-25", "12-26"].map(suffix => `${year}-${suffix}`),
    ...[-2, -1, 0, 1].map(delta => shiftRosterDate(easter(year), delta)),
    nth("03", 1, 2), nth("06", 1, 2), nth("11", 2, 1),
  ]);
  if (year === 2025) holidays.add("2025-09-26");
  if (source === "roster") {
    for (const suffix of ["01-01", "01-26", "12-25", "12-26"]) {
      const holiday = `${year}-${suffix}`;
      const day = rosterWeekday(holiday);
      if (day === 0 || day === 6) holidays.add(shiftRosterDate(holiday, (8 - day) % 7));
    }
  }
  if (holidays.has(date)) return "holiday_rate";
  const day = rosterWeekday(date);
  return day === 6 ? "saturday_rate" : day === 0 ? "sunday_rate" : "weekday_rate";
}
