import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
registerHooks({
  resolve(specifier, context, next) {
    if (/\/lib\/[^/]+\.ts$/.test(context.parentURL ?? "") && /^\.\/\w+$|^\.\/[\w-]+$/.test(specifier)) {
      try { return next(specifier, context); } catch (err) {
        if (err.code !== "ERR_MODULE_NOT_FOUND") throw err;
        return next(specifier + ".ts", context);
      }
    }
    return next(specifier, context);
  },
});
const { clockDates, rosterBounds, rosterShiftTimes } = await import("../lib/rosterCalendar.ts");
const { availabilityTimes, unavailableLabel, workRangesOverlap, isLegacyLeave } = await import("../lib/rosterAvailability.ts");
const { staffingForDate } = await import("../lib/rosterStaffing.ts");
const { manualPay, manualReplacesRoster } = await import("../lib/manualWork.ts");

test("Payroll Week always spans Thursday–Wednesday, including end date and year rollover", () => {
  assert.deepEqual(clockDates("2027-01-01", "week"), { start: "2026-12-31", end: "2027-01-06" });
  assert.deepEqual(clockDates("2026-10-04", "week"), { start: "2026-10-01", end: "2026-10-07" });
  const span = rosterBounds("2026-10-01", "2026-10-07");
  assert.equal((Date.parse(span.endISO) - Date.parse(span.startISO)) / 3600000, 167);
  assert.deepEqual(clockDates("2026-10-03", "custom", "2026-10-13"), { start: "2026-10-03", end: "2026-10-13" });
});
test("all-day unavailability uses Melbourne midnights, timed availability does not block adjacent Night", () => {
  const all = availabilityTimes("2026-10-04", "all", "", "");
  assert.equal(unavailableLabel(all.startISO, all.endISO), "All day unavailable");
  assert.equal((Date.parse(all.endISO) - Date.parse(all.startISO)) / 3600000, 23);
  assert.deepEqual(availabilityTimes("2026-10-04", "specific", "00:00", "24:00"), all);
  const period = availabilityTimes("2026-10-04", "specific", "10:30", "17:00");
  const night = rosterShiftTimes("2026-10-04", "17:00", "21:00");
  assert.equal(unavailableLabel(period.startISO, period.endISO), "Unavailable 10:30–17:00");
  assert.equal(workRangesOverlap(period.startISO, period.endISO, night.startISO, night.endISO), false);
  assert.ok(isLegacyLeave("Sick Leave | appointment"));
  assert.ok(!isLegacyLeave("Training"));
});
test("dated staffing changes never alter prior targets; date overrides, blank, 0 and cancellation remain distinct", () => {
  const rules = [
    { id: 1, kind: "weekly", effective_date: "2026-12-01", weekly: Array(7).fill({ day: 0, night: null }) },
    { id: 2, kind: "date", effective_date: "2026-12-05", override: { day: 1, night: 7 } },
    { id: 3, kind: "date", effective_date: "2026-12-05", override: null },
    { id: 4, kind: "weekly", effective_date: "2027-01-01", weekly: Array(7).fill({ day: 2, night: 3 }) },
  ];
  assert.deepEqual(staffingForDate(rules, "2026-11-20").target, { day: 1, night: 3 });
  assert.deepEqual(staffingForDate(rules.slice(0, 2), "2026-12-05").target, { day: 1, night: 7 });
  assert.deepEqual(staffingForDate(rules, "2026-12-05").target, { day: 0, night: null });
  assert.deepEqual(staffingForDate(rules, "2027-01-01").target, { day: 2, night: 3 });
});
test("manual work contributes only after approval; late clock supersedes rather than doubles its pay", () => {
  const row = { id: 1, staff_id: "a", status: "READY", manual_hourly_rate: 25, matched_shift_id: 7,
    actual_start_at: "2026-11-20T08:00:00Z", actual_end_at: "2026-11-20T10:00:00Z",
    payable_start_at: "2026-11-20T08:00:00Z", payable_end_at: "2026-11-20T10:00:00Z" };
  assert.deepEqual(manualPay([{ ...row, status: "NEEDS_REVIEW" }], []), []);
  assert.deepEqual(manualPay([row], []), [{ row, hours: 2, rate: 25, pay: 50 }]);
  assert.deepEqual(manualPay([row], [{ staff_id: "a", clock_in_at: "2026-11-20T09:00:00Z", clock_out_at: null }]), []);
  assert.equal(manualReplacesRoster(row, { id: 7, staff_id: "a", shift_start: row.actual_start_at, shift_end: row.actual_end_at }), true);
  assert.equal(manualReplacesRoster(row, { id: 8, staff_id: "b", shift_start: row.actual_start_at, shift_end: row.actual_end_at }), false);
});
