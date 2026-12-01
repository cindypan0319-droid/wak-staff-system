import { test } from "node:test";
import assert from "node:assert/strict";
import {
  rosterBounds, rosterShiftTimes, rosterInstant, rosterWeekStart, melbourneDate, melbourneTime, shiftRosterDate,
  defaultStaffing, staffingCoverage, effectiveRosterIntervals, checkRosterOverlap, shiftsPresets,
} from "../lib/rosterCalendar.ts";

const friday = "2026-12-04";
const saturday = "2026-12-05";
const sunday = "2026-12-06";
const slot = (id, staff, start, end, status = "SCHEDULED", parent = null, date = friday) => {
  const range = rosterShiftTimes(date, start, end);
  return { id, staff_id: staff, shift_start: range.startISO, shift_end: range.endISO,
    shift_status: status, parent_shift_id: parent };
};
const text = result => result.exceptions.map(x => [melbourneTime(x.start), melbourneTime(x.end), x.count]);

test("navigation crosses month/year and preserves Thursday week anchor", () => {
  assert.equal(shiftRosterDate("2026-12-31", 1), "2027-01-01");
  assert.equal(shiftRosterDate("2026-12-31", 7), "2027-01-07");
  assert.equal(rosterWeekStart("2027-01-03"), "2026-12-31");
  assert.equal(shiftRosterDate("2026-03-01", -1), "2026-02-28");
  assert.equal(shiftRosterDate("2028-03-01", -1), "2028-02-29");
  assert.equal(melbourneDate(Date.parse("2026-12-03T13:30:00Z")), friday);
});

test("Melbourne daylight savings changes UTC offset and day length", () => {
  assert.equal(rosterShiftTimes(friday, "10:30", "17:00").startISO, "2026-12-03T23:30:00.000Z");
  assert.equal(rosterShiftTimes("2026-06-05", "10:30", "17:00").startISO, "2026-06-05T00:30:00.000Z");
  for (const [d, hours] of [["2026-04-05", 25], ["2026-10-04", 23]]) {
    const { startISO, endISO } = rosterBounds(d, d);
    assert.equal((Date.parse(endISO) - Date.parse(startISO)) / 3600000, hours);
    assert.equal(rosterInstant(d, "02:30"), null);
  }
  assert.equal(rosterShiftTimes(friday, "18:00", "18:00"), null);
  assert.equal(rosterShiftTimes("2026-02-29", "17:00", "21:00"), null);
  assert.equal(melbourneDate(Date.parse(rosterShiftTimes(friday, "23:00", "01:00").endISO)), saturday);
});

test("fixed presets and weekly targets", () => {
  assert.deepEqual(shiftsPresets.map(p => [p.label, p.start, p.end]), [
    ["Day", "10:30", "17:00"], ["Night", "17:00", "21:00"], ["Full day", "10:30", "21:00"],
  ]);
  assert.deepEqual([friday, saturday, sunday, "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10"]
    .map(d => defaultStaffing(d).night), [3, 3, 2, 2, 2, 2, 2]);
});

test("full day joins both periods; contiguous and duplicate employee rows never double-count", () => {
  const rows = [slot(1, "A", "10:30", "21:00"), slot(2, "B", "17:00", "18:00"),
    slot(3, "B", "18:00", "21:00"), slot(4, "B", "18:00", "20:00"),
    slot(5, "C", "17:00", "21:00", "CANCELLED"), slot(6, "D", "17:00", "21:00", "DELETED")];
  const [day, night] = staffingCoverage(friday, rows);
  assert.deepEqual([day.min, day.max, night.min, night.max], [1, 1, 2, 2]);
  assert.equal(night.needed, 3);
  const adjacent = staffingCoverage(friday, [slot(1, "A", "10:30", "17:00"), slot(2, "A", "17:00", "21:00")]);
  assert.deepEqual(adjacent.map(p => p.min), [1, 1]);
});

test("partial coverage reports exact gaps and surplus intervals", () => {
  const rows = [slot(1, "A", "10:30", "21:00"), slot(2, "B", "17:00", "21:00"),
    slot(3, "C", "17:00", "18:00"), slot(4, "C", "19:00", "21:00"), slot(5, "D", "19:00", "19:30")];
  const [, night] = staffingCoverage(friday, rows);
  assert.deepEqual(text(night), [["18:00", "19:00", 2], ["19:00", "19:30", 4]]);
  assert.deepEqual(staffingCoverage(friday, rows, { day: 2, night: 4 }).map(p => p.needed), [2, 4]);
});

test("cover children replace parent only for their own half-open intervals", () => {
  const parent = slot(1, "A", "10:30", "21:00", "COVERED");
  const rows = [parent, slot(2, "B", "17:30", "19:00", "SCHEDULED", 1),
    slot(3, "C", "19:00", "20:00", "WORKED", 1), slot(4, "D", "20:00", "21:00", "CANCELLED", 1)];
  assert.deepEqual(effectiveRosterIntervals(rows).filter(r => r.shift.id === 1)
    .map(r => [melbourneTime(r.start), melbourneTime(r.end)]), [["10:30", "17:30"], ["20:00", "21:00"]]);
  assert.deepEqual(staffingCoverage(friday, rows, { day: 1, night: 1 }).map(p => p.exceptions), [[], []]);
  assert.deepEqual(effectiveRosterIntervals([parent]), []);
  assert.equal(effectiveRosterIntervals([parent, slot(5, "B", "10:30", "21:00", "SCHEDULED", 1)])
    .some(row => row.shift.id === 1), false);
});

test("duplicate retry, overlap, editing own shift and 17:00 handoff", () => {
  const rows = [slot(1, "A", "10:30", "17:00"), slot(2, "A", "17:00", "21:00", "CANCELLED")];
  const check = (start, end, ignore) => {
    const range = rosterShiftTimes(friday, start, end);
    return checkRosterOverlap(rows, "A", range.startISO, range.endISO, ignore);
  };
  assert.equal(check("10:30", "17:00").duplicate.id, 1);
  assert.equal(check("17:00", "21:00").overlap, false);
  assert.equal(check("16:30", "18:00").overlap, true);
  assert.equal(check("10:30", "17:00", 1).overlap, false);
});
