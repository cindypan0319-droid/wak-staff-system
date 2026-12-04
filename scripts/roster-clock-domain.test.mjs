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
const { manualPay, manualReplacesRoster, confirmedRosterReplaces } = await import("../lib/manualWork.ts");
const { rosterAttendanceIssue, sameRosterAttendance, ROSTER_ATTENDANCE_NOTE } = await import("../lib/rosterAttendance.ts");
const { unrosteredClocks, confirmedClockEstimate } = await import("../lib/deviceClockReview.ts");
const { devicePayrollRate } = await import("../lib/payrollDeviceRate.ts");

test("three unrostered device clocks survive review without invented roster work, including Friday versus Saturday", () => {
  const clocks = [
    { id: 1, staff_id: "a", clock_in_at: "2026-11-27T06:01:00Z", clock_out_at: "2026-11-27T10:03:00Z", shift_id: null },
    { id: 2, staff_id: "b", clock_in_at: "2026-11-27T23:44:00Z", clock_out_at: "2026-11-28T06:01:00Z", shift_id: null },
    { id: 3, staff_id: "c", clock_in_at: "2026-11-28T06:00:00Z", clock_out_at: "2026-11-28T10:00:00Z", shift_id: null },
  ];
  const get = (from, to) => unrosteredClocks(clocks, [], [], new Set(), from, to);
  const friday = get("2026-11-27", "2026-11-27");
  const saturday = get("2026-11-28", "2026-11-28");
  assert.deepEqual(friday.map(x => x.minutes), [242]);
  assert.deepEqual(saturday.map(x => x.minutes), [377, 240]);
  assert.equal(confirmedClockEstimate(friday[0], -1, 30), null);
  assert.deepEqual(confirmedClockEstimate(friday[0], 0, null), { hours: 4.03, rate: null, pay: null });
  assert.deepEqual(confirmedClockEstimate(friday[0], 0, 30), { hours: 4.03, rate: 30, pay: 121 });
  assert.equal(confirmedClockEstimate({ minutes: 2.2 / 60, blocked: null }, 0, 30), null);
});

test("device clock estimates block overlaps, linked/consumed clocks and open records", () => {
  const base = { id: 1, staff_id: "a", clock_in_at: "2026-11-27T06:00:00Z", clock_out_at: "2026-11-27T10:00:00Z", shift_id: null };
  const scan = (clocks, shifts = [], manual = [], claimed = new Set()) =>
    unrosteredClocks(clocks, shifts, manual, claimed, "2026-11-27", "2026-11-27");
  assert.deepEqual(scan([base], [], [], new Set([base.id])), []);
  assert.match(scan([{ ...base, shift_id: 9 }])[0].blocked, /roster/);
  assert.equal(scan([base], [{ ...base, shift_start: base.clock_out_at, shift_end: "2026-11-27T11:00:00Z" }])[0].blocked, null);
  assert.match(scan([base], [{ ...base, shift_start: base.clock_in_at, shift_end: base.clock_out_at }])[0].blocked, /roster/);
  assert.match(scan([base], [], [{ ...base, actual_start_at: base.clock_in_at, actual_end_at: base.clock_out_at }])[0].blocked, /manual/);
  assert.match(scan([base, { ...base, id: 2 }])[0].blocked, /overlap/);
  assert.match(scan([{ ...base, clock_out_at: null }])[0].blocked, /Clock-out/);
  assert.equal(confirmedClockEstimate(scan([base, { ...base, id: 2 }])[0], 0, 30), null);
});

test("unrostered estimates use existing dated payroll settings, never today's rate for an earlier clock", () => {
  const rate = { staff_id: "a", updated_at: "2026-01-01T00:00:00Z",
    weekday_rate: 25, saturday_rate: 30, sunday_rate: 35, holiday_rate: 45 };
  const on = (date, rates = [rate]) => devicePayrollRate(date, Date.parse(date + "T06:00:00Z"), rates);
  assert.equal(on("2026-11-27").rate, 25);
  assert.equal(on("2026-11-28").rate, 30);
  assert.equal(on("2026-11-29").rate, 35);
  assert.equal(on("2026-09-25").rate, 45);
  assert.equal(on("2026-12-28").rate, 45);
  assert.equal(on("2025-01-26", [{ ...rate, updated_at: "2025-01-01T00:00:00Z" }]).day, "SUNDAY");
  assert.equal(on("2026-11-28", [{ ...rate, updated_at: "2026-12-01T00:00:00Z" }]).rate, null);
  assert.equal(on("2026-11-28", [{ ...rate, updated_at: null }]).rate, null);
  assert.equal(on("2026-11-28", [{ ...rate, saturday_rate: 0 }]).rate, null);
  assert.equal(on("2026-11-28", []).rate, null);
  assert.equal(on("2026-11-28", [rate, { ...rate, saturday_rate: 35 }]).rate, null);
  assert.equal(on("2027-09-24").day, "RATE_REVIEW");
});

test("quick confirmation uses only a completed simple roster and snapshots breaks and pay rate", () => {
  const shift = { id: 7, staff_id: "a", shift_start: "2026-11-27T06:00:00Z", shift_end: "2026-11-27T10:00:00Z",
    parent_shift_id: null, covered_by_staff_id: null, shift_status: "SCHEDULED", break_minutes: 15, hourly_rate: 24 };
  const now = Date.parse("2026-11-27T10:00:00Z");
  assert.equal(rosterAttendanceIssue(shift, false, now), null);
  assert.match(rosterAttendanceIssue(shift, false, now - 1), /not finished/);
  assert.match(rosterAttendanceIssue(shift, true, now), /cover/);
  assert.match(rosterAttendanceIssue({ ...shift, shift_status: "CANCELLED" }, false, now), /status/);
  assert.match(rosterAttendanceIssue({ ...shift, hourly_rate: null }, false, now), /pay rate/);
  assert.equal(sameRosterAttendance(shift, { ...shift, break_minutes: 0 }), false);
  const row = { staff_id: "a", matched_shift_id: 7, actual_start_at: shift.shift_start, actual_end_at: shift.shift_end,
    status: "READY", reason_note: ROSTER_ATTENDANCE_NOTE };
  assert.equal(confirmedRosterReplaces(row, shift), true);
  assert.equal(confirmedRosterReplaces({ ...row, status: "NEEDS_REVIEW" }, shift), false);
  assert.equal(confirmedRosterReplaces({ ...row, reason_note: "wrong type" }, shift), false);
});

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
