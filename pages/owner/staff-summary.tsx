import { useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "../../lib/supabaseClient";
import { hasClockConflict, loadManualWork, manualPay, manualReplacesRoster, type ManualWork } from "../../lib/manualWork";
import { clockDates, isRosterDate, melbourneDate, melbourneTime, rosterBounds, rosterDateLabel, rosterWeekday, shiftRosterDate } from "../../lib/rosterCalendar";
import { rosterRateColumn } from "../../lib/rosterCreateRate";
import { readCurrentProfile, readCurrentUser } from "../../lib/authGuard";
import { devicePayrollRate, type StaffPayrollRate } from "../../lib/payrollDeviceRate";
import { reconcilePayrollAttendance, type PayrollClock } from "../../lib/payrollAttendance";

type ShiftStatus =
  | "SCHEDULED"
  | "WORKED"
  | "ABSENT"
  | "SICK"
  | "CANCELLED"
  | "COVERED";

type Shift = {
  id: number;
  staff_id: string;
  shift_start: string;
  shift_end: string;
  break_minutes?: number | null;
  hourly_rate?: number | null;
  shift_status?: ShiftStatus | null;
  covered_by_staff_id?: string | null;
  parent_shift_id?: number | null;
};

type TimeClock = PayrollClock;

type Profile = {
  id: string;
  full_name: string | null;
  role?: string | null;
  is_active?: boolean | null;
};

type LeaveRecord = {
  id: number;
  staff_id: string;
  start_at: string;
  end_at: string;
  reason: string | null;
};

async function readPayrollPages<T>(
  request: (start: number, end: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
) {
  const rows: T[] = [];
  const size = 500;
  for (let offset = 0; ; offset += size) {
    const { data, error } = await request(offset, offset + size - 1);
    if (error) return { data: null, error };
    rows.push(...(data ?? []));
    if (!data || data.length < size) return { data: rows, error: null };
  }
}

type DayType =
  | "WEEKDAY"
  | "SATURDAY"
  | "SUNDAY"
  | "PUBLIC_HOLIDAY"
  | "RATE_REVIEW"
  | "SICK_LEAVE"
  | "ANNUAL_LEAVE";
type PayrollSource = "CLOCK" | "MANUAL" | "LEAVE" | "ROSTER";
type PayrollLine = {
  staffId: string; dayType: DayType; source: PayrollSource; payrollHours: number; rate: number | null; pay: number | null;
};
type AttendanceIssue = {
  key: string; staffId: string; date: string; actual?: string; roster?: string; detail?: string; labels: string[];
};

const WAK_BLUE = "#1E5A9E";
const WAK_RED = "#ED1C24";
const WAK_BG = "#F5F6F8";
const CARD_BG = "#FFFFFF";
const BORDER = "#E5E7EB";
const TEXT = "#111827";
const MUTED = "#6B7280";

function money(n: number | null | undefined) {
  if (n === null || n === undefined || Number.isNaN(n)) return "-";
  return n.toLocaleString("en-AU", { style: "currency", currency: "AUD" });
}

function round2(n: number) {
  return Math.round(n * 100) / 100;
}

function minutesBetween(aISO: string | null | undefined, bISO: string | null | undefined) {
  if (!aISO || !bISO) return null;
  const a = new Date(aISO).getTime();
  const b = new Date(bISO).getTime();
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.max(0, Math.round((b - a) / 60000));
}

function isClockInsideSelectedLocalDates(clock: TimeClock, fromDate: string, toDate: string) {
  const basis = clock.clock_in_at ?? clock.adjusted_clock_in_at ?? clock.clock_out_at ?? null;
  if (!basis) return false;

  const date = new Date(basis);
  if (Number.isNaN(date.getTime())) return false;

  const localISO = melbourneDate(date);
  return localISO >= fromDate && localISO <= toDate;
}

function toISODate(d: Date) {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function getDayTypeByISO(iso: string): "WEEKDAY" | "SATURDAY" | "SUNDAY" {
  const d = new Date(iso);
  const day = d.getDay();
  if (day === 0) return "SUNDAY";
  if (day === 6) return "SATURDAY";
  return "WEEKDAY";
}

function getLeaveCategory(reason: string | null): "ANNUAL_LEAVE" | "SICK_LEAVE" | null {
  const text = (reason ?? "").toLowerCase();
  if (text.includes("annual leave")) return "ANNUAL_LEAVE";
  if (text.includes("sick leave")) return "SICK_LEAVE";
  return null;
}

function easterSunday(year: number) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(year, month - 1, day);
}

function nthWeekdayOfMonth(year: number, month0: number, weekday: number, nth: number) {
  const d = new Date(year, month0, 1);
  const diff = (weekday - d.getDay() + 7) % 7;
  d.setDate(1 + diff + (nth - 1) * 7);
  return d;
}

function firstWeekdayOfMonth(year: number, month0: number, weekday: number) {
  return nthWeekdayOfMonth(year, month0, weekday, 1);
}

function addDaysDate(d: Date, days: number) {
  const x = new Date(d);
  x.setDate(x.getDate() + days);
  return x;
}

function victoriaPublicHolidays(year: number) {
  const easter = easterSunday(year);
  const holidays: { date: string; label: string }[] = [];

  holidays.push({ date: toISODate(new Date(year, 0, 1)), label: "New Year's Day" });
  holidays.push({ date: toISODate(new Date(year, 0, 26)), label: "Australia Day" });
  holidays.push({ date: toISODate(nthWeekdayOfMonth(year, 2, 1, 2)), label: "Labour Day" });
  holidays.push({ date: toISODate(addDaysDate(easter, -2)), label: "Good Friday" });
  holidays.push({ date: toISODate(addDaysDate(easter, -1)), label: "Saturday before Easter Sunday" });
  holidays.push({ date: toISODate(easter), label: "Easter Sunday" });
  holidays.push({ date: toISODate(addDaysDate(easter, 1)), label: "Easter Monday" });
  holidays.push({ date: toISODate(new Date(year, 3, 25)), label: "ANZAC Day" });
  holidays.push({ date: toISODate(nthWeekdayOfMonth(year, 5, 1, 2)), label: "King's Birthday" });
  holidays.push({ date: toISODate(firstWeekdayOfMonth(year, 10, 2)), label: "Melbourne Cup" });
  holidays.push({ date: toISODate(new Date(year, 11, 25)), label: "Christmas Day" });
  holidays.push({ date: toISODate(new Date(year, 11, 26)), label: "Boxing Day" });

  const aflGrandFinalEveOverrides: Record<number, string> = {
    2025: "2025-09-26",
    // 2026: "2026-09-25",
  };

  if (aflGrandFinalEveOverrides[year]) {
    holidays.push({
      date: aflGrandFinalEveOverrides[year],
      label: "Friday before AFL Grand Final",
    });
  }

  return holidays.sort((a, b) => a.date.localeCompare(b.date));
}

function isVictoriaPublicHolidayISO(dateISO: string) {
  const d = new Date(dateISO);
  const list = victoriaPublicHolidays(d.getFullYear());
  const dayOnly = toISODate(d);
  return list.some((h) => h.date === dayOnly);
}

function normalizeShiftStatus(v: any): ShiftStatus {
  const s = String(v ?? "SCHEDULED").toUpperCase();
  if (s === "WORKED" || s === "ABSENT" || s === "SICK" || s === "CANCELLED" || s === "COVERED") {
    return s as ShiftStatus;
  }
  return "SCHEDULED";
}

function isNoHourStatus(status: ShiftStatus | null | undefined) {
  return status === "ABSENT" || status === "COVERED" || status === "SICK" || status === "CANCELLED";
}

function actionButton(
  label: string,
  onClick: () => void,
  options?: { primary?: boolean; danger?: boolean; disabled?: boolean }
) {
  const primary = options?.primary;
  const danger = options?.danger;
  const disabled = options?.disabled;

  let bg = "#fff";
  let borderColor = BORDER;
  let textColor = TEXT;

  if (primary) {
    bg = WAK_BLUE;
    borderColor = WAK_BLUE;
    textColor = "#fff";
  }

  if (danger) {
    bg = WAK_RED;
    borderColor = WAK_RED;
    textColor = "#fff";
  }

  if (disabled) {
    bg = "#D1D5DB";
    borderColor = "#D1D5DB";
    textColor = "#fff";
  }

  return (
    <button
      onClick={onClick}
      disabled={disabled}
      style={{
        padding: "12px 16px",
        minHeight: 44,
        borderRadius: 12,
        border: `1px solid ${borderColor}`,
        background: bg,
        color: textColor,
        fontWeight: 800,
        fontSize: 14,
        cursor: disabled ? "not-allowed" : "pointer",
        boxShadow: primary || danger ? "0 8px 18px rgba(0,0,0,0.10)" : "none",
        whiteSpace: "nowrap",
      }}
    >
      {label}
    </button>
  );
}

function inputStyle(width?: number | string) {
  return {
    width: width ?? "100%",
    maxWidth: "100%",
    boxSizing: "border-box" as const,
    padding: "10px 12px",
    borderRadius: 10,
    border: "1px solid #D1D5DB",
    fontSize: 14,
    background: "#fff",
    color: TEXT,
  };
}

function dayTypeLabel(dayType: DayType) {
  if (dayType === "SATURDAY") return "Saturday";
  if (dayType === "SUNDAY") return "Sunday";
  if (dayType === "PUBLIC_HOLIDAY") return "Public Holiday";
  if (dayType === "SICK_LEAVE") return "Sick Leave";
  if (dayType === "ANNUAL_LEAVE") return "Annual Leave";
  if (dayType === "RATE_REVIEW") return "Needs rate review";
  return "Weekday";
}

function showAttendanceTime(start: number, end: number) {
  const label = (time: number) => Number.isFinite(time) ? melbourneTime(time) : "—";
  return `${label(start)}–${label(end)}`;
}

function shiftDayType(shift: Shift): DayType {
  const day = melbourneDate(Date.parse(shift.shift_start));
  const date = `${day}T12:00:00`;
  return isVictoriaPublicHolidayISO(date) ? "PUBLIC_HOLIDAY" : getDayTypeByISO(date);
}

export default function OwnerStaffSummaryPage() {
  const [authLoading, setAuthLoading] = useState(true);
  const [authError, setAuthError] = useState("");
  const [viewerRole, setViewerRole] = useState<string | null>(null);

  const isOwner = viewerRole === "OWNER";
  const [manualWork, setManualWork] = useState<ManualWork[]>([]);
  const [loadedRange, setLoadedRange] = useState<{ from: string; to: string; manualAvailable: boolean }>();

  async function loadPermission() {
    setAuthLoading(true);
    setAuthError("");

    const userResult = await readCurrentUser();
    if (userResult.status === "read_error") {
      setAuthError("Could not verify your session. Please retry.");
      setAuthLoading(false);
      return;
    }

    if (userResult.status === "unauthenticated") {
      window.location.href = "/";
      return;
    }

    const profileResult = await readCurrentProfile(userResult.user.id);
    if (profileResult.status === "read_error") {
      setAuthError("Could not verify your role. Please retry.");
      setAuthLoading(false);
      return;
    }

    setViewerRole(profileResult.status === "loaded" ? profileResult.profile.role : null);
    setAuthLoading(false);
  }

  useEffect(() => {
    loadPermission();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [{ start: fromDate, end: toDate }, setDates] = useState(() => clockDates(melbourneDate(), "week"));
  const [selectedStaffId, setSelectedStaffId] = useState<string>("ALL");
  const currentReport = loadedRange?.from === fromDate && loadedRange?.to === toDate;

  const [loading, setLoading] = useState(false);
  const requestId = useRef(0);
  const [msg, setMsg] = useState("");

  const [shifts, setShifts] = useState<Shift[]>([]);
  const [clocks, setClocks] = useState<TimeClock[]>([]);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [payRates, setPayRates] = useState<StaffPayrollRate[]>([]);
  const [leaveRows, setLeaveRows] = useState<LeaveRecord[]>([]);

  const nameById = useMemo(() => {
    const map: Record<string, string> = {};
    for (const p of profiles) {
      if (p?.id) map[p.id] = p.full_name ?? p.id;
    }
    return map;
  }, [profiles]);

  const weekdayRateByStaff = useMemo(() => {
    const map: Record<string, number> = {};
    for (const r of payRates) {
      if (r.weekday_rate != null && Number.isFinite(r.weekday_rate)) map[r.staff_id] = r.weekday_rate;
    }
    return map;
  }, [payRates]);

  function staffLabel(staffId: string) {
    return nameById[staffId] ?? staffId;
  }

  function isStaffActive(staffId: string) {
    return profiles.find((profile) => profile.id === staffId)?.is_active === true;
  }

  async function fetchData(from = fromDate, to = toDate) {
    if (!isOwner) return;
    if (!isRosterDate(from) || !isRosterDate(to) || from > to) {
      setMsg("Select a valid start and end date.");
      return;
    }

    const id = ++requestId.current;
    setLoading(true);
    setMsg("");
    setLoadedRange(undefined);

    try {
      const { startISO, endISO } = rosterBounds(from, to);

      const clockWindowStart = new Date(Date.parse(startISO) - 86400000).toISOString();
      const clockWindowEnd = new Date(Date.parse(endISO) + 86400000).toISOString();

      const [shiftRes, clockRes, profileRes, rateRes, leaveRes, manual] = await Promise.all([
        readPayrollPages((first, last) => supabase
          .from("shifts")
          .select("*")
          .lt("shift_start", clockWindowEnd)
          .gt("shift_end", clockWindowStart)
          .order("shift_start", { ascending: true }).order("id")
          .range(first, last)),

        readPayrollPages((first, last) => supabase
          .from("time_clock")
          .select("*")
          .or(`and(clock_in_at.gte.${clockWindowStart},clock_in_at.lt.${clockWindowEnd}),and(adjusted_clock_in_at.gte.${clockWindowStart},adjusted_clock_in_at.lt.${clockWindowEnd})`)
          .order("clock_in_at", { ascending: true }).order("id")
          .range(first, last)),

        supabase.from("profiles").select("id,full_name,role,is_active").order("full_name", { ascending: true }),

        supabase.from("staff_pay_rates").select("staff_id, weekday_rate, saturday_rate, sunday_rate, holiday_rate, updated_at")
          .eq("store_id", "MOOROOLBARK"),

        supabase
          .from("staff_unavailability")
          .select("id, staff_id, start_at, end_at, reason")
          .lt("start_at", endISO)
          .gt("end_at", startISO)
          .order("start_at", { ascending: true }),
        loadManualWork(supabase, "MOOROOLBARK", shiftRosterDate(from, -1), shiftRosterDate(to, 1)).catch(() => null),
      ]);

      if (id !== requestId.current) return;
      if (shiftRes.error) return setMsg("Error fetching shifts: " + shiftRes.error.message);
      if (clockRes.error) return setMsg("Error fetching time_clock: " + clockRes.error.message);
      if (profileRes.error) return setMsg("Error fetching profiles: " + profileRes.error.message);
      if (leaveRes.error) return setMsg("Error fetching leave: " + leaveRes.error.message);

      setShifts((shiftRes.data ?? []) as any);
      setClocks((clockRes.data ?? []) as any);
      setProfiles((profileRes.data ?? []) as any);
      setPayRates((rateRes.data ?? []) as any);
      setLeaveRows((leaveRes.data ?? []) as any);
      setManualWork(manual ?? []);
      setLoadedRange({ from, to, manualAvailable: manual !== null });
      if (!manual || rateRes.error) setMsg([
        !manual ? "Manual work is unavailable. Payroll totals may be incomplete." : "",
        rateRes.error ? "Pay settings are unavailable. Hours are still shown; check amounts before paying." : "",
      ].filter(Boolean).join(" "));
    } catch (e: any) {
      if (id === requestId.current) setMsg("Error: " + (e?.message ?? String(e)));
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }

  useEffect(() => {
    if (!authLoading && isOwner) {
      const params = new URLSearchParams(window.location.search);
      const from = params.get("from"), to = params.get("to");
      if (isRosterDate(from) && isRosterDate(to) && from <= to) {
        setDates({ start: from, end: to });
        void fetchData(from, to);
      } else void fetchData();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authLoading, viewerRole]);

  function goToPayrollWeek(anchor: string, offset = 0) {
    const next = clockDates(shiftRosterDate(anchor, offset), "week");
    setDates(next);
    void fetchData(next.start, next.end);
  }

  const report = useMemo(() => {
    const lines: PayrollLine[] = [];
    const issues: AttendanceIssue[] = [];
    if (!loadedRange) return { lines, issues };
    const { from, to } = loadedRange;
    const applies = (id: string) => selectedStaffId === "ALL" || id === selectedStaffId;
    const dateOf = (value: string) => melbourneDate(Date.parse(value));
    const inRange = (date: string) => date >= from && date <= to;
    const leaveFor = (staffId: string, start: number, end: number) => leaveRows.find(leave =>
      leave.staff_id === staffId && getLeaveCategory(leave.reason) !== null &&
      start < Date.parse(leave.end_at) && Date.parse(leave.start_at) < end);
    const ratesByStaff = new Map<string, StaffPayrollRate[]>();
    for (const rate of payRates) ratesByStaff.set(rate.staff_id, [...(ratesByStaff.get(rate.staff_id) ?? []), rate]);
    const attendance = reconcilePayrollAttendance(shifts, clocks, from, to);
    for (const row of attendance.devices) {
      const staffId = row.clock.staff_id;
      if (!applies(staffId)) continue;
      const rateInfo = devicePayrollRate(row.date, row.start, ratesByStaff.get(staffId) ?? []);
      const labels = [...row.issues];
      const leaveConflict = !!leaveFor(staffId, row.start, row.end);
      if (leaveConflict) labels.push("Clock overlaps recorded leave");
      const payrollHours = round2((row.shift && !row.rateHeld ? Math.round(row.minutes) : row.minutes) / 60);
      const savedRate = row.shift?.hourly_rate;
      const hasShiftRate = savedRate != null && Number.isFinite(Number(savedRate)) && Number(savedRate) >= 0;
      const rate = row.rateHeld || leaveConflict ? null : hasShiftRate ? Number(savedRate) : rateInfo.rate;
      if (payrollHours > 0) {
        if (rate === null) labels.push(row.rateHeld || leaveConflict ? "Pay needs review" : rateInfo.issue ?? "Pay rate needs review");
        const dayType = hasShiftRate && row.shift && !row.rateHeld ? shiftDayType(row.shift) : rateInfo.day;
        lines.push({ staffId, dayType, source: "CLOCK", payrollHours, rate,
          // Follow the existing rounded-hours convention for rostered clocks.
          pay: rate === null ? null : round2((hasShiftRate ? payrollHours : row.minutes / 60) * rate) });
      }
      if (labels.length) issues.push({
        key: `clock-${row.clock.id}`, staffId, date: row.date, labels,
        actual: row.clock.adjusted_clock_in_at || row.clock.adjusted_clock_out_at
          ? `${showAttendanceTime(Date.parse(row.clock.clock_in_at ?? ""), Date.parse(row.clock.clock_out_at ?? ""))} / Adjusted ${showAttendanceTime(row.start, row.end)}`
          : showAttendanceTime(row.start, row.end),
        roster: row.rosterStart === undefined || row.rosterEnd === undefined
          ? undefined : showAttendanceTime(row.rosterStart, row.rosterEnd),
        detail: payrollHours > 0
          ? `${payrollHours.toFixed(2)}h included${!row.shift ? " before any unpaid break" : ""}${rate === null ? " · Pay pending" : ""}`
          : "Not added to totals pending review",
      });
    }

    const approved = manualPay(manualWork, clocks);
    const approvedById = new Map(approved.map(result => [result.row.id, result]));
    for (const row of manualWork) {
      const staffId = row.staff_id, date = dateOf(row.actual_start_at);
      if (!applies(staffId) || !inRange(date)) continue;
      const start = Date.parse(row.actual_start_at), end = Date.parse(row.actual_end_at);
      const verified = approvedById.get(row.id);
      const leaveConflict = !!leaveFor(staffId, start, end);
      if (verified && !leaveConflict) {
        const weekday = rosterWeekday(date);
        const dayType: DayType = rosterRateColumn(date, "clock") === "holiday_rate" ? "PUBLIC_HOLIDAY" :
          weekday === 6 ? "SATURDAY" : weekday === 0 ? "SUNDAY" : "WEEKDAY";
        lines.push({ staffId, dayType, source: "MANUAL", payrollHours: verified.hours, rate: verified.rate, pay: verified.pay });
        if (row.matched_shift_id != null) issues.push({
          key: `manual-${row.id}`, staffId, date, labels: ["No device clock — attendance confirmed manually"],
          actual: showAttendanceTime(start, end), detail: `${verified.hours.toFixed(2)}h included`,
        });
      } else {
        issues.push({ key: `manual-${row.id}`, staffId, date,
          labels: [hasClockConflict(row, clocks) ? "Manual record overlaps a device clock" :
            leaveConflict ? "Manual record overlaps recorded leave" :
            row.status === "NEEDS_REVIEW" ? "Manual attendance awaiting approval" : "Approved manual pay could not be verified"],
          actual: showAttendanceTime(start, end), detail: "Not added to totals pending review",
        });
      }
    }

    const now = Date.now();
    for (const shift of shifts) {
      const staffId = shift.staff_id, date = dateOf(shift.shift_start);
      if (!applies(staffId) || !inRange(date) || isNoHourStatus(normalizeShiftStatus(shift.shift_status))) continue;
      const start = Date.parse(shift.shift_start), end = Date.parse(shift.shift_end);
      const rosterMinutes = minutesBetween(shift.shift_start, shift.shift_end);
      if (rosterMinutes == null || end > now || attendance.occupiedShiftIds.has(shift.id)) continue;
      const leave = leaveFor(staffId, start, end);
      // A manual record or a clock is evidence for this shift. Do not also add
      // the roster duration, even when the evidence is still awaiting review.
      if (!leave && manualWork.some(row => manualReplacesRoster(row, shift))) continue;
      const rosterConflict = shifts.some(other => other.id !== shift.id && other.staff_id === staffId &&
        !isNoHourStatus(normalizeShiftStatus(other.shift_status)) &&
        start < Date.parse(other.shift_end) && Date.parse(other.shift_start) < end);
      if (!leave && (rosterConflict || shift.covered_by_staff_id != null)) {
        issues.push({ key: `shift-${shift.id}`, staffId, date, labels: ["Rostered — no clock", "Overlapping roster or cover needs review"],
          roster: showAttendanceTime(start, end), detail: "Not added to totals pending review" });
        continue;
      }
      const payrollHours = round2(Math.max(0, rosterMinutes - (shift.break_minutes ?? 0)) / 60);
      const savedRate = shift.hourly_rate ?? null;
      const rate = leave ? weekdayRateByStaff[staffId] ?? null : savedRate;
      const dayType = leave ? getLeaveCategory(leave.reason) ?? "SICK_LEAVE" : shiftDayType(shift);
      lines.push({ staffId, dayType, source: leave ? "LEAVE" : "ROSTER", payrollHours, rate,
        pay: rate === null ? null : round2(payrollHours * Number(rate)) });
      if (!leave) issues.push({
        key: `shift-${shift.id}`, staffId, date, labels: [shift.parent_shift_id != null ? "Rostered cover — no clock" : "Rostered — no clock"],
        roster: showAttendanceTime(start, end), detail: `${payrollHours.toFixed(2)}h roster estimate only · Attendance not verified`,
      });
    }
    issues.sort((a, b) => a.date.localeCompare(b.date) || a.staffId.localeCompare(b.staffId) || a.key.localeCompare(b.key));
    return { lines, issues };
  }, [loadedRange, selectedStaffId, shifts, clocks, manualWork, payRates, leaveRows, weekdayRateByStaff]);
  const visibleRows = report.lines;
  const ratePending = visibleRows.some(row => row.payrollHours > 0 && row.pay == null);
  const hasKnownPay = visibleRows.some(row => row.payrollHours > 0 && row.pay != null);
  const estimatedRosterHours = visibleRows.reduce((sum, row) => sum + (row.source === "ROSTER" ? row.payrollHours : 0), 0);
  const recordedWorkHours = visibleRows.reduce((sum, row) => sum + (row.source === "CLOCK" || row.source === "MANUAL" ? row.payrollHours : 0), 0);

  const overallSummary = useMemo(() => {
    let totalHours = 0;
    let totalPay = 0;

    for (const r of visibleRows) {
      totalHours += Number(r.payrollHours ?? 0);
      totalPay += Number(r.pay ?? 0);
    }

    return {
      totalHours: round2(totalHours),
      totalPay: round2(totalPay),
    };
  }, [visibleRows]);

  const summaryByStaff = useMemo(() => {
    const map: Record<
      string,
      {
        staffId: string;
        staffName: string;
        groups: {
          dayType: DayType;
          source: PayrollSource;
          rate: number | null;
          hours: number;
          pay: number | null;
        }[];
      }
    > = {};

    for (const r of visibleRows) {
      if (!r.dayType) continue;
      if (!r.payrollHours || r.payrollHours <= 0) continue;

      const staffId = r.staffId;
      const staffName = staffLabel(staffId);

      map[staffId] ??= {
        staffId,
        staffName,
        groups: [],
      };

      const rateKey = r.rate === null || r.rate === undefined ? "NULL" : String(Number(r.rate));
      const existing = map[staffId].groups.find(
        (g) =>
          g.dayType === r.dayType &&
          g.source === r.source &&
          (g.rate === null || g.rate === undefined ? "NULL" : String(Number(g.rate))) === rateKey
      );

      const h = Number(r.payrollHours ?? 0);
      const p = r.pay == null ? null : Number(r.pay);

      if (existing) {
        existing.hours = round2(existing.hours + h);
        existing.pay = existing.pay == null || p == null ? null : round2(existing.pay + p);
      } else {
        map[staffId].groups.push({
          dayType: r.dayType,
          source: r.source,
          rate: r.rate ?? null,
          hours: round2(h),
          pay: p == null ? null : round2(p),
        });
      }
    }

    const dayOrder: Record<DayType, number> = {
      WEEKDAY: 1,
      SATURDAY: 2,
      SUNDAY: 3,
      PUBLIC_HOLIDAY: 4,
      SICK_LEAVE: 5,
      ANNUAL_LEAVE: 6,
      RATE_REVIEW: 7,
    };

    return Object.values(map)
      .map((s) => ({
        ...s,
        groups: s.groups
          .filter((g) => g.hours > 0)
          .sort((a, b) => {
            if (dayOrder[a.dayType] !== dayOrder[b.dayType]) {
              return dayOrder[a.dayType] - dayOrder[b.dayType];
            }
            const rateA = a.rate ?? -1;
            const rateB = b.rate ?? -1;
            return rateA - rateB;
          }),
      }))
      .sort((a, b) => a.staffName.localeCompare(b.staffName));
  }, [visibleRows, nameById]);

  const staffOptions = useMemo(() => {
    const staffIds = new Set<string>(manualWork.map(row => row.staff_id));

    profiles.forEach((profile) => {
      if (profile.id && profile.is_active === true) staffIds.add(profile.id);
    });
    shifts.forEach((shift) => {
      staffIds.add(shift.staff_id);
      if (shift.covered_by_staff_id) staffIds.add(shift.covered_by_staff_id);
    });
    clocks.forEach((clock) => {
      if (isClockInsideSelectedLocalDates(clock, fromDate, toDate)) staffIds.add(clock.staff_id);
    });
    leaveRows.forEach((leave) => {
      if (getLeaveCategory(leave.reason) !== null) staffIds.add(leave.staff_id);
    });

    const profileById = new Map(profiles.map((profile) => [profile.id, profile]));
    const list = Array.from(staffIds).map((staffId) => ({
      id: staffId,
      name: nameById[staffId] ?? staffId,
      isActive: profileById.get(staffId)?.is_active === true,
    }));

    list.sort((a, b) => a.name.localeCompare(b.name));
    return list;
  }, [profiles, shifts, clocks, leaveRows, manualWork, fromDate, toDate, nameById]);

  const shownStaffCount = summaryByStaff.length;

  if (authLoading) {
    return (
      <div style={{ background: WAK_BG, minHeight: "100vh", padding: 20 }}>
        <div style={{ maxWidth: 980, margin: "0 auto" }}>
          <div
            style={{
              border: `1px solid ${BORDER}`,
              borderRadius: 18,
              background: CARD_BG,
              padding: 24,
              boxShadow: "0 8px 24px rgba(0,0,0,0.05)",
            }}
          >
            <h1 style={{ margin: 0, color: TEXT }}>Payroll Summary</h1>
            <div style={{ marginTop: 10, color: MUTED }}>Loading permission...</div>
          </div>
        </div>
      </div>
    );
  }

  if (authError) return <div style={{ padding: 20 }}>
    {authError} <button type="button" onClick={() => { void loadPermission(); }}>Retry</button>
  </div>;

  if (!isOwner) {
    return (
      <div style={{ background: WAK_BG, minHeight: "100vh", padding: 20 }}>
        <div style={{ maxWidth: 900, margin: "0 auto" }}>
          <div
            style={{
              border: `1px solid ${BORDER}`,
              borderRadius: 18,
              background: CARD_BG,
              padding: 24,
              boxShadow: "0 8px 24px rgba(0,0,0,0.05)",
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "flex-start",
                gap: 16,
                flexWrap: "wrap",
              }}
            >
              <div>
                <h1 style={{ marginTop: 0, color: TEXT }}>Payroll Summary</h1>
              </div>
              <div>{actionButton("← Back to Home", () => (window.location.href = "/staff/home"))}</div>
            </div>

            <div
              style={{
                padding: 14,
                border: `1px solid ${BORDER}`,
                borderRadius: 12,
                background: "#fff",
                color: TEXT,
                marginTop: 8,
              }}
            >
              <b>Access denied.</b> This page is only for <b>Owner</b>.
              <br />
              Your role: <b>{viewerRole ?? "UNKNOWN"}</b>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div style={{ background: WAK_BG, minHeight: "100vh", padding: 20 }}>
      <div style={{ maxWidth: 980, margin: "0 auto" }}>
        <div
          style={{
            border: `1px solid ${BORDER}`,
            borderRadius: 18,
            background: CARD_BG,
            padding: 20,
            marginBottom: 16,
            boxShadow: "0 8px 24px rgba(0,0,0,0.05)",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "flex-start",
              gap: 16,
              flexWrap: "wrap",
            }}
          >
            <div>
              <h1 style={{ margin: 0, color: TEXT }}>Payroll Summary</h1>
              <div style={{ marginTop: 6, color: MUTED }}>
                Owner-only payroll hours and pay overview
              </div>
            </div>

            <div>
              {actionButton("← Back to Home", () => (window.location.href = "/staff/home"))}
            </div>
          </div>
        </div>

        <div
          style={{
            border: `1px solid ${BORDER}`,
            borderRadius: 18,
            background: CARD_BG,
            padding: 18,
            marginBottom: 16,
            boxShadow: "0 8px 24px rgba(0,0,0,0.05)",
          }}
        >
          <div style={{ marginBottom: 14 }}>
            <h2 style={{ margin: 0, fontSize: 22, color: TEXT }}>Pay period</h2>
            <div style={{ marginTop: 6, fontSize: 13, color: MUTED }}>
              {isRosterDate(fromDate) && isRosterDate(toDate)
                ? `${rosterDateLabel(fromDate)}${fromDate === toDate ? "" : ` – ${rosterDateLabel(toDate)}`} · Melbourne`
                : "Choose a start and end date."}
            </div>
          </div>

          <div aria-label="Payroll week navigation" style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
            {actionButton("Previous Payroll Week", () => goToPayrollWeek(loadedRange?.from ?? fromDate, -7), { disabled: loading || !isRosterDate(loadedRange?.from ?? fromDate) })}
            {actionButton("This Payroll Week", () => goToPayrollWeek(melbourneDate()), { disabled: loading })}
            {actionButton("Next Payroll Week", () => goToPayrollWeek(loadedRange?.from ?? fromDate, 7), { disabled: loading || !isRosterDate(loadedRange?.from ?? fromDate) })}
          </div>
          <div
            style={{
              display: "flex",
              gap: 14,
              alignItems: "end",
              flexWrap: "wrap",
            }}
          >
            <label style={{ width: 220, maxWidth: "100%", fontSize: 13, color: MUTED }}>
              Staff
              <select
                aria-label="Staff"
                value={selectedStaffId}
                onChange={(e) => setSelectedStaffId(e.target.value)}
                disabled={loading}
                style={inputStyle("100%")}
              >
                <option value="ALL">All staff</option>
                {staffOptions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}{s.isActive ? "" : " (INACTIVE)"}
                  </option>
                ))}
              </select>
            </label>
            {loading && <span role="status" style={{ color: MUTED }}>Loading…</span>}
          </div>
          <details style={{ marginTop: 12 }}>
            <summary style={{ color: WAK_BLUE, cursor: "pointer" }}>Custom dates</summary>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "end", marginTop: 8 }}>
              <label style={{ fontSize: 13, color: MUTED }}>From <input type="date" aria-label="From" value={fromDate} disabled={loading}
                onChange={e => setDates({ start: e.target.value, end: toDate })} style={inputStyle(154)} /></label>
              <label style={{ fontSize: 13, color: MUTED }}>To (inclusive) <input type="date" aria-label="To (inclusive)" value={toDate} min={fromDate} disabled={loading}
                onChange={e => setDates({ start: fromDate, end: e.target.value })} style={inputStyle(154)} /></label>
              {actionButton("Apply", () => void fetchData(), { disabled: loading })}
            </div>
          </details>
        </div>

        {msg && (
          <div
            style={{
              border: `1px solid ${BORDER}`,
              background: "#fff",
              padding: "12px 14px",
              borderRadius: 12,
              marginBottom: 16,
              color: TEXT,
            }}
          >
            {msg}
          </div>
        )}

        {loadedRange && !loading && (fromDate !== loadedRange.from || toDate !== loadedRange.to) &&
          <p role="alert">Dates changed. Click Apply to load a new report before reviewing or using totals.</p>}
        {currentReport && report.issues.length > 0 && (
          <section id="unrostered" aria-label="Attendance exceptions" style={{ background: CARD_BG, border: `1px solid ${BORDER}`, borderRadius: 12, marginBottom: 16, padding: 16 }}>
            <h2 style={{ margin: 0 }}>Attendance exceptions</h2>
            <p style={{ color: MUTED }}>Completed clocks are included automatically. A roster without a clock is not proof of attendance.</p>
            <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
              {report.issues.map(row => (
                <li key={row.key} style={{ borderTop: `1px solid ${BORDER}`, padding: "10px 0" }}>
                  <strong>{staffLabel(row.staffId)} · {rosterDateLabel(row.date)}</strong>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 5, margin: "5px 0" }}>
                    {row.labels.map(label => <span key={label} style={{ background: "#FFF4E5", color: "#78350F", borderRadius: 6,
                      padding: "3px 6px", fontSize: 13 }}>{label}</span>)}
                  </div>
                  <div style={{ color: MUTED, fontSize: 13 }}>
                    {[row.actual ? `Clock: ${row.actual}` : "", row.roster ? `Roster: ${row.roster}` : "", row.detail].filter(Boolean).join(" · ")}
                  </div>
                </li>
              ))}
            </ul>
            <a style={{ color: WAK_BLUE, display: "inline-block", marginTop: 7 }} href={`/manager/clock-adjustment?date=${fromDate}`}>Review in Clock Adjustment</a>
          </section>
        )}

        {currentReport && <>
        <div
          style={{
            border: `1px solid ${BORDER}`,
            borderRadius: 18,
            background: CARD_BG,
            padding: 18,
            marginBottom: 16,
            boxShadow: "0 8px 24px rgba(0,0,0,0.05)",
          }}
        >
          <div style={{ marginBottom: 14 }}>
            <h2 style={{ margin: 0, fontSize: 22, color: TEXT }}>Overall Summary</h2>
            <div style={{ marginTop: 6, fontSize: 13, color: MUTED }}>
              {round2(recordedWorkHours).toFixed(2)}h recorded work{estimatedRosterHours > 0
                ? ` · ${round2(estimatedRosterHours).toFixed(2)}h from unverified roster estimates` : ""}.
              This report does not change attendance or pay records.
            </div>
          </div>

          <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
            <div
              style={{
                padding: "10px 12px",
                borderRadius: 12,
                background: "#F9FAFB",
                border: `1px solid ${BORDER}`,
                minWidth: 140,
              }}
            >
              <div style={{ fontSize: 12, color: MUTED }}>Staff shown</div>
              <div style={{ fontWeight: 800, fontSize: 18, color: TEXT }}>{shownStaffCount}</div>
            </div>

            <div
              style={{
                padding: "10px 12px",
                borderRadius: 12,
                background: "#F9FAFB",
                border: `1px solid ${BORDER}`,
                minWidth: 140,
              }}
            >
              <div style={{ fontSize: 12, color: MUTED }}>Total hours</div>
              <div style={{ fontWeight: 800, fontSize: 18, color: WAK_BLUE }}>
                {overallSummary.totalHours.toFixed(2)}h
              </div>
            </div>

            <div
              style={{
                padding: "10px 12px",
                borderRadius: 12,
                background: "#F9FAFB",
                border: `1px solid ${BORDER}`,
                minWidth: 140,
              }}
            >
              <div style={{ fontSize: 12, color: MUTED }}>{ratePending
                ? hasKnownPay ? "Known pay · some amounts pending" : "Estimated pay" : "Estimated pay"}</div>
              <div style={{ fontWeight: 800, fontSize: 18, color: WAK_RED }}>
                {ratePending && !hasKnownPay ? "Rate pending" : money(overallSummary.totalPay)}
              </div>
            </div>
          </div>
        </div>

        {summaryByStaff.length === 0 ? (
          <div
            style={{
              border: `1px solid ${BORDER}`,
              borderRadius: 18,
              background: CARD_BG,
              padding: 18,
              boxShadow: "0 8px 24px rgba(0,0,0,0.05)",
              color: MUTED,
            }}
          >
            No data.
          </div>
        ) : (
          <div style={{ display: "grid", gap: 14 }}>
            {summaryByStaff.map((staff) => {
              const staffTotalHours = round2(staff.groups.reduce((sum, g) => sum + g.hours, 0));
              const staffTotalPay = round2(staff.groups.reduce((sum, g) => sum + (g.pay ?? 0), 0));
              const hasUnknownPay = staff.groups.some(g => g.pay == null);

              return (
                <div
                  key={staff.staffId}
                  style={{
                    border: `1px solid ${BORDER}`,
                    borderRadius: 18,
                    background: CARD_BG,
                    padding: 16,
                    boxShadow: "0 8px 24px rgba(0,0,0,0.05)",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "flex-start",
                      gap: 16,
                      flexWrap: "wrap",
                      marginBottom: 12,
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 900, fontSize: 18, color: TEXT }}>
                        {staff.staffName}{" "}
                        {!isStaffActive(staff.staffId) ? (
                          <span
                            style={{
                              display: "inline-block",
                              padding: "3px 7px",
                              borderRadius: 999,
                              background: "#FEE2E2",
                              color: "#991B1B",
                              fontSize: 10,
                              fontWeight: 900,
                              letterSpacing: 0.4,
                              verticalAlign: "middle",
                            }}
                          >
                            INACTIVE
                          </span>
                        ) : null}
                      </div>
                      <div style={{ fontSize: 12, color: MUTED, marginTop: 4 }}>
                        {staff.groups.length} payroll line{staff.groups.length === 1 ? "" : "s"}
                      </div>
                    </div>

                    <div style={{ display: "flex", gap: 18, flexWrap: "wrap" }}>
                      <div style={{ minWidth: 90 }}>
                        <div style={{ fontSize: 12, color: MUTED }}>Hours</div>
                        <div style={{ fontWeight: 800, color: WAK_BLUE }}>{staffTotalHours.toFixed(2)}h</div>
                      </div>
                      <div style={{ minWidth: 100 }}>
                        <div style={{ fontSize: 12, color: MUTED }}>{hasUnknownPay ? "Known pay" : "Pay"}</div>
                        <div style={{ fontWeight: 800, color: WAK_RED }}>{hasUnknownPay && !staff.groups.some(g => g.pay != null) ? "Rate pending" : money(staffTotalPay)}</div>
                      </div>
                    </div>
                  </div>

                  <div style={{ overflowX: "auto" }}>
                    <table
                      cellPadding={0}
                      style={{
                        width: "100%",
                        borderCollapse: "separate",
                        borderSpacing: 0,
                        minWidth: 560,
                      }}
                    >
                      <thead>
                        <tr>
                          <th
                            style={{
                              textAlign: "left",
                              padding: "12px 12px",
                              borderBottom: `1px solid ${BORDER}`,
                              color: MUTED,
                              fontSize: 13,
                              background: "#FAFAFA",
                              width: "34%",
                            }}
                          >
                            Type
                          </th>
                          <th
                            style={{
                              textAlign: "left",
                              padding: "12px 12px",
                              borderBottom: `1px solid ${BORDER}`,
                              color: MUTED,
                              fontSize: 13,
                              background: "#FAFAFA",
                              width: "22%",
                            }}
                          >
                            Hours
                          </th>
                          <th
                            style={{
                              textAlign: "left",
                              padding: "12px 12px",
                              borderBottom: `1px solid ${BORDER}`,
                              color: MUTED,
                              fontSize: 13,
                              background: "#FAFAFA",
                              width: "22%",
                            }}
                          >
                            Payrate
                          </th>
                          <th
                            style={{
                              textAlign: "left",
                              padding: "12px 12px",
                              borderBottom: `1px solid ${BORDER}`,
                              color: MUTED,
                              fontSize: 13,
                              background: "#FAFAFA",
                              width: "22%",
                            }}
                          >
                            Pay
                          </th>
                        </tr>
                      </thead>

                      <tbody>
                        {staff.groups.map((group, idx) => (
                          <tr key={`${staff.staffId}-${group.dayType}-${idx}`}>
                            <td
                              style={{
                                padding: "12px 12px",
                                borderBottom: `1px solid ${BORDER}`,
                                color: TEXT,
                                fontWeight: 700,
                                verticalAlign: "middle",
                              }}
                            >
                              {dayTypeLabel(group.dayType)}
                              {group.source === "ROSTER" ? " · Roster estimate" : group.source === "MANUAL" ? " · Manual" : ""}
                            </td>
                            <td
                              style={{
                                padding: "12px 12px",
                                borderBottom: `1px solid ${BORDER}`,
                                color: TEXT,
                                verticalAlign: "middle",
                              }}
                            >
                              {group.hours.toFixed(2)}h
                            </td>
                            <td
                              style={{
                                padding: "12px 12px",
                                borderBottom: `1px solid ${BORDER}`,
                                color: TEXT,
                                verticalAlign: "middle",
                              }}
                            >
                              {group.rate === null ? "-" : money(group.rate)}
                            </td>
                            <td
                              style={{
                                padding: "12px 12px",
                                borderBottom: `1px solid ${BORDER}`,
                                color: TEXT,
                                fontWeight: 700,
                                verticalAlign: "middle",
                              }}
                            >
                              {group.pay == null ? "Rate pending" : money(group.pay)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        </>}
      </div>
    </div>
  );
}
