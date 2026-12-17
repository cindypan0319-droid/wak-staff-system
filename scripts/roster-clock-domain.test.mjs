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
const { clockDates, effectiveRosterIntervals, rosterBounds, rosterShiftTimes } = await import("../lib/rosterCalendar.ts");
const { availabilityConflicts, availabilityRange, availabilityTimes, storedAllDayDates, unavailableLabel,
  workRangesOverlap, isLegacyLeave } = await import("../lib/rosterAvailability.ts");
const { staffingForDate } = await import("../lib/rosterStaffing.ts");
const { manualPay, manualReplacesRoster, confirmedRosterReplaces } = await import("../lib/manualWork.ts");
const { rosterAttendanceIssue, sameRosterAttendance, ROSTER_ATTENDANCE_NOTE } = await import("../lib/rosterAttendance.ts");
const { reconcilePayrollAttendance } = await import("../lib/payrollAttendance.ts");
const { actualCoverWindow, clockReviewAlerts } = await import("../lib/clockAttendanceReview.ts");
const { devicePayrollRate } = await import("../lib/payrollDeviceRate.ts");

test("three weeks of unavailability includes both days and uses Melbourne midnights across daylight saving", () => {
  const dates = { date: "2026-09-27", endDate: "2026-10-17" };
  const range = availabilityRange(dates.date, dates.endDate);
  assert.deepEqual(range, { startISO: "2026-09-26T14:00:00.000Z", endISO: "2026-10-17T13:00:00.000Z" });
  assert.deepEqual(storedAllDayDates(range.startISO, range.endISO), dates);
  assert.match(unavailableLabel(range.startISO, range.endISO), /^Unavailable 27 Sept? 2026 – 17 Oct 2026$/);
  assert.equal(workRangesOverlap(range.startISO, range.endISO, range.endISO, "2026-10-17T14:00Z"), false);
  assert.equal(availabilityRange("2026-10-17", "2026-10-16"), null);
  assert.equal(availabilityRange("2026-10-17", "2027-10-18"), null);
  assert.equal(availabilityRange("2026-10-17", "2026-02-30"), null);
  assert.deepEqual(availabilityRange("2026-10-17", "2026-10-17"), rosterBounds("2026-10-17", "2026-10-17"));
  const overnight = rosterShiftTimes("2026-10-17", "17:00", "02:00");
  assert.equal(storedAllDayDates(overnight.startISO, overnight.endISO), null);
});

test("unavailability conflicts report only actual roster segments, including overnight and partial cover", () => {
  const date = "2026-11-20";
  const rows = [
    { id: 1, staff_id: "original", shift_status: "COVERED", shift_start: "2026-11-20T06:00Z", shift_end: "2026-11-20T14:00Z" },
    { id: 2, staff_id: "cover", parent_shift_id: 1, shift_start: "2026-11-20T07:00Z", shift_end: "2026-11-20T09:00Z" },
    { id: 3, staff_id: "cover", shift_status: "CANCELLED", shift_start: "2026-11-20T09:00Z", shift_end: "2026-11-20T11:00Z" },
  ];
  const intervals = effectiveRosterIntervals(rows);
  const match = (staff, start, end) => {
    const bounds = availabilityTimes(date, "specific", start, end);
    return availabilityConflicts(intervals, staff, bounds.startISO, bounds.endISO);
  };
  assert.deepEqual(match("original", "18:00", "20:00"), []);
  assert.deepEqual(match("cover", "20:00", "22:00"), []);
  assert.deepEqual(match("cover", "16:00", "21:00"), [{
    shiftId: 2, start: Date.parse("2026-11-20T07:00Z"), end: Date.parse("2026-11-20T09:00Z"),
  }]);
  assert.deepEqual(match("original", "23:30", "02:00"), [{
    shiftId: 1, start: Date.parse("2026-11-20T12:30Z"), end: Date.parse("2026-11-20T14:00Z"),
  }]);
});

test("three unrostered device clocks count automatically, including Friday versus Saturday in Melbourne", () => {
  const clocks = [
    { id: 1, staff_id: "a", clock_in_at: "2026-11-27T06:01:00Z", clock_out_at: "2026-11-27T10:03:00Z", shift_id: null },
    { id: 2, staff_id: "b", clock_in_at: "2026-11-27T23:44:00Z", clock_out_at: "2026-11-28T06:01:00Z", shift_id: null },
    { id: 3, staff_id: "c", clock_in_at: "2026-11-28T06:00:00Z", clock_out_at: "2026-11-28T10:00:00Z", shift_id: null },
  ];
  const get = (from, to) => reconcilePayrollAttendance([], clocks, from, to, Date.parse("2026-12-05")).devices;
  const friday = get("2026-11-27", "2026-11-27");
  const saturday = get("2026-11-28", "2026-11-28");
  assert.deepEqual(friday.map(x => x.minutes), [242]);
  assert.deepEqual(saturday.map(x => x.minutes), [377, 240]);
  assert.ok([...friday, ...saturday].every(row => row.issues.includes("No matching roster") && !row.rateHeld));
});

const clockFixture = { id: 1, staff_id: "a", clock_in_at: "2026-11-27T06:00:00Z", clock_out_at: "2026-11-27T10:00:00Z", shift_id: null };
const shiftFixture = { id: 9, staff_id: "a", shift_start: "2026-11-27T06:00:00Z", shift_end: "2026-11-27T10:00:00Z", break_minutes: 15 };
const checkClocks = (clocks, shifts = []) => reconcilePayrollAttendance(shifts, clocks, "2026-11-27", "2026-11-27", Date.parse("2026-12-05"));

test("actual cover uses only the overlap and never invents a match for open or linked clocks", () => {
  const now = Date.parse("2026-12-05");
  const original = { ...shiftFixture, staff_id: "another-staff" };
  const clock = { ...clockFixture, clock_in_at: "2026-11-27T05:00:00Z", clock_out_at: "2026-11-27T09:00:07Z" };
  assert.deepEqual(actualCoverWindow(clock, original, now), { date: "2026-11-27", start: "17:00", end: "20:00" });
  assert.equal(actualCoverWindow(clock, shiftFixture, now), null);
  assert.equal(actualCoverWindow({ ...clock, shift_id: 10 }, original, now), null);
  assert.equal(actualCoverWindow({ ...clock, clock_out_at: null }, original, now), null);
  assert.equal(actualCoverWindow(clock, { ...original, shift_status: "CANCELLED" }, now), null);
});

test("clock adjustment restores midnight and >12 hour alerts, including raw times after a correction", () => {
  const now = Date.parse("2026-12-05");
  const overnight = { ...clockFixture, clock_in_at: "2026-11-27T04:00:00Z", clock_out_at: "2026-11-27T17:00:00Z",
    adjusted_clock_out_at: "2026-11-27T10:00:00Z" };
  assert.deepEqual(clockReviewAlerts(overnight, now), ["Crosses midnight", "Long shift · over 12 hours"]);
  assert.deepEqual(clockReviewAlerts({ ...overnight, clock_out_at: "2026-11-27T16:00:00Z" }, now), ["Crosses midnight"]);
  assert.deepEqual(clockReviewAlerts({ ...clockFixture, clock_out_at: null }, now), ["Missing clock-out"]);
});

test("clock-to-roster flags only differences beyond 15 minutes on each side and uses adjusted hours", () => {
  const atBoundary = { ...clockFixture, clock_in_at: "2026-11-27T05:45:00Z", clock_out_at: "2026-11-27T09:45:00Z" };
  assert.deepEqual(checkClocks([atBoundary], [shiftFixture]).devices[0].issues, []);
  const corrected = { ...atBoundary, clock_in_at: "2026-11-27T05:44:59Z", clock_out_at: "2026-11-27T10:16:00Z",
    adjusted_clock_in_at: clockFixture.clock_in_at };
  const row = checkClocks([corrected], [shiftFixture]).devices[0];
  assert.deepEqual(row.issues, ["Clock-in 15 min 1s early", "Clock-out 16 min late"]);
  assert.equal(row.minutes, 241);
  assert.equal(row.rateHeld, false);
});

test("overlapping roster never duplicates a single clock and unrelated nearby shifts are not matched", () => {
  const adjacent = { ...shiftFixture, id: 10, shift_start: shiftFixture.shift_end, shift_end: "2026-11-27T11:00:00Z" };
  const separate = checkClocks([clockFixture], [adjacent]);
  assert.deepEqual(separate.devices[0].issues, ["No matching roster"]);
  assert.equal(separate.occupiedShiftIds.size, 0);
  const span = { ...clockFixture, clock_out_at: adjacent.shift_end };
  const matches = checkClocks([span], [shiftFixture, adjacent]);
  assert.deepEqual([...matches.occupiedShiftIds], [9, 10]);
  assert.equal(matches.devices.length, 1);
  assert.equal(matches.devices[0].minutes, 300);
  assert.equal(matches.devices[0].rateHeld, true);
  assert.ok(matches.devices[0].issues.includes("Clock overlaps more than one roster block"));
  const otherEmployee = checkClocks([{ ...clockFixture, shift_id: 9 }], [{ ...shiftFixture, staff_id: "b" }]);
  assert.ok(otherEmployee.devices[0].issues.includes("Roster link does not match this clock"));
  assert.equal(otherEmployee.devices[0].rateHeld, true);
});

test("duplicate clocks count once, conflicting clocks are flagged, and open or accidental short clocks do not add hours", () => {
  const copy = { ...clockFixture, id: 2 };
  const duplicate = checkClocks([clockFixture, copy], [shiftFixture]);
  assert.deepEqual(duplicate.devices.map(row => row.minutes), [225, 0]);
  assert.ok(duplicate.devices.every(row => row.issues.includes("Duplicate clock — time counted once")));
  const overlap = { ...copy, clock_in_at: "2026-11-27T07:00:00Z" };
  assert.deepEqual(checkClocks([clockFixture, overlap]).devices.map(row => row.minutes), [0, 0]);
  const open = checkClocks([{ ...clockFixture, clock_out_at: null }], [shiftFixture]);
  assert.equal(open.devices[0].minutes, 0);
  assert.ok(open.devices[0].issues.includes("Missing clock-out"));
  assert.equal(open.occupiedShiftIds.has(9), true);
  const short = checkClocks([{ ...clockFixture, clock_out_at: "2026-11-27T06:00:02.2Z" }]).devices[0];
  assert.equal(short.minutes, 0);
  assert.ok(short.issues.includes("Clock lasted less than one minute"));
});

test("split attendance counts distinct clocked time without subtracting the roster break twice", () => {
  const split = [
    { ...clockFixture, clock_out_at: "2026-11-27T08:00:00Z" },
    { ...clockFixture, id: 2, clock_in_at: "2026-11-27T08:30:00Z" },
  ];
  const result = checkClocks(split, [shiftFixture]);
  assert.equal(result.occupiedShiftIds.size, 1);
  assert.deepEqual(result.devices.map(row => row.minutes), [120, 90]);
  assert.ok(result.devices.every(row => row.rateHeld && row.issues.includes("Multiple clocks for this roster shift")));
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
