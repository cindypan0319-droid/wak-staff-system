import { useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "../../lib/supabaseClient";
import { readCurrentProfile, readCurrentUser } from "../../lib/authGuard";
import Head from "next/head";
import { CoverageSummary, CreateRosterShift, RosterDateNav, ShiftPresets } from "../../components/RosterControls";
import RosterStaffingEditor, { staffingRequest } from "../../components/RosterStaffingEditor";
import { staffingForDate, type StaffingChange } from "../../lib/rosterStaffing";
import { availabilityConflicts, availabilityConflictKeys, availabilityRange, availabilityTimes, isAllDayWindow, isLegacyLeave,
  MAX_AVAILABILITY_RANGE_DAYS, storedAllDayDates, unavailableLabel, type AvailabilityConflict,
  type AvailabilityMode } from "../../lib/rosterAvailability";
import { saveRosterShift } from "../../lib/saveRosterShift";
import { RosterReceipts } from "../../components/RosterAlerts";
import { sendQueuedAlerts } from "../../lib/rosterAlerts";
import { loadManualWork, manualPay, manualReplacesRoster, type ManualWork } from "../../lib/manualWork";
import styles from "../../components/RosterControls.module.css";
import { effectiveRosterIntervals, isRosterDate, shiftsPresets, melbourneDate, melbourneTime, rosterBounds, rosterDateLabel, rosterShiftTimes,
  rosterWeekday, rosterWeekdayLabel, rosterWeekStart, shiftRosterDate, staffingCoverage } from "../../lib/rosterCalendar";
import { readRosterRows, type RosterRow } from "../../lib/rosterRows";


type Profile = {
  id: string;
  full_name: string | null;
  preferred_name: string | null;
  is_active: boolean | null;
};

type ShiftStatus = "SCHEDULED" | "WORKED" | "ABSENT" | "SICK" | "COVERED" | "CANCELLED";

type ShiftCostRow = {
  shift_id: number;
  store_id: string;
  staff_id: string;
  shift_start: string;
  shift_end: string;
  break_minutes: number;
  hours_worked: number;
  applied_rate: number | null;
  estimated_wage: number | null;
  shift_status?: ShiftStatus | null;
  covered_by_staff_id?: string | null;
  parent_shift_id?: number | null;
  cover_note?: string | null;
};

type RawShiftRow = {
  id: number;
  store_id: string;
  staff_id: string;
  shift_start: string;
  shift_end: string;
  break_minutes: number | null;
  hourly_rate: number | null;
};

type UnavailOneOffRow = {
  id: number;
  staff_id: string;
  store_id: string;
  start_at: string;
  end_at: string;
  reason: string | null;
};

type UnavailRecurringRule = {
  id: number;
  staff_id: string;
  store_id: string;
  day_of_week: number;
  start_time: string;
  end_time: string;
  reason: string | null;
};

type RecurringOverride = {
  id: number;
  rule_id: number;
  week_start: string;
  store_id: string;
};

type EventCategory = "ANNUAL_LEAVE" | "SICK_LEAVE" | "LEAVE" | "UNAVAILABLE";

type UnavailOccurrence = {
  kind: "oneoff" | "recurring";
  id: number;
  staff_id: string;
  store_id: string;
  start_at: string;
  end_at: string;
  reason: string | null;
  rule?: UnavailRecurringRule;
  isSkippedThisWeek?: boolean;
};

type StaffPayRateRow = {
  staff_id: string;
  weekday_rate: number;
  saturday_rate: number;
  sunday_rate: number;
  holiday_rate: number;
};

type DailySalesTotalRow = {
  business_date: string;
  store_id: string;
  total_net: number | null;
};

type TimeClock = {
  id: number;
  shift_id: number | null;
  staff_id: string;
  clock_in_at: string | null;
  clock_out_at: string | null;
  adjusted_clock_in_at?: string | null;
  adjusted_clock_out_at?: string | null;
};

const dayLabels = ["THU", "FRI", "SAT", "SUN", "MON", "TUE", "WED"] as const;

const WAK_BLUE = "#1E5A9E";
const WAK_RED = "#ED1C24";
const CARD_BG = "#FFFFFF";
const BORDER = "#E5E7EB";
const TEXT = "#111827";
const MUTED = "#6B7280";
const ESTIMATE_BG = "#F5F3FF";

const SHIFT_BG = "#F7FBFF";
const SHIFT_BORDER = "#D9E6F7";

const HOLIDAY_BG = "#FFFBEF";
const HOLIDAY_BORDER = "#F3E2A7";
const HOLIDAY_TEXT = "#8A5A00";

const LEAVE_BG = "#F5F3FF";
const LEAVE_BORDER = "#D8B4FE";
const LEAVE_TEXT = "#7C3AED";

const UNAV_BG = "#FFF6F6";
const UNAV_BORDER = "#F4B4B4";
const UNAV_TEXT = "#991B1B";

function toISODate(d: Date) {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}


function addDaysISO(iso: string, days: number) {
  const d = new Date(iso + "T00:00:00");
  d.setDate(d.getDate() + days);
  return toISODate(d);
}

function shiftISOByDays(iso: string, days: number) {
  const d = new Date(iso);
  d.setDate(d.getDate() + days);
  return d.toISOString();
}

function weekRangeText(weekStartISO: string) {
  const start = new Date(weekStartISO + "T00:00:00");
  const end = new Date(start);
  end.setDate(start.getDate() + 6);
  const fmt = (d: Date) =>
    d.toLocaleDateString([], {
      weekday: "short",
      day: "2-digit",
      month: "short",
      year: "numeric",
    });
  return `${fmt(start)} → ${fmt(end)}`;
}

function fmtTime(iso: string) {
  return melbourneTime(Date.parse(iso));
}

function dayIndexFromISO(iso: string) {
  return (rosterWeekday(melbourneDate(Date.parse(iso))) + 3) % 7;
}

function overlaps(aStartISO: string, aEndISO: string, bStartISO: string, bEndISO: string) {
  const aStart = new Date(aStartISO).getTime();
  const aEnd = new Date(aEndISO).getTime();
  const bStart = new Date(bStartISO).getTime();
  const bEnd = new Date(bEndISO).getTime();
  return aStart < bEnd && bStart < aEnd;
}

function hhmmss_to_hhmm(t: string) {
  return (t || "").slice(0, 5);
}

function fmtHeaderDate(d: Date) {
  return d.toLocaleDateString("en-AU", { day: "2-digit", month: "short" });
}

function pad2(n: number) {
  return String(n).padStart(2, "0");
}

function toTimeInputHHMM(iso: string) {
  const d = new Date(iso);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function buildISOFromDayAndTime(dayDate: Date, hhmm: string) {
  const [hh, mm] = (hhmm || "00:00").split(":").map((x) => Number(x));
  const d = new Date(dayDate);
  d.setHours(hh, mm, 0, 0);
  return d.toISOString();
}

function minutesBetween(startISO: string, endISO: string) {
  const ms = new Date(endISO).getTime() - new Date(startISO).getTime();
  return Math.max(0, Math.round(ms / 60000));
}

function hoursBetween(startISO: string, endISO: string) {
  return minutesBetween(startISO, endISO) / 60;
}

function round2(n: number) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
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
        boxShadow: primary || danger ? "0 8px 18px rgba(0,0,0,0.08)" : "none",
        whiteSpace: "nowrap",
      }}
    >
      {label}
    </button>
  );
}

function subtleButton(
  label: string,
  onClick: () => void,
  options?: { disabled?: boolean; active?: boolean }
) {
  const disabled = options?.disabled;
  const active = options?.active;

  return (
    <button
      onClick={onClick}
      disabled={disabled}
      style={{
        padding: "10px 14px",
        minHeight: 38,
        borderRadius: 10,
        border: `1px solid ${active ? WAK_BLUE : BORDER}`,
        background: active ? "#EEF5FF" : "#fff",
        color: active ? WAK_BLUE : TEXT,
        fontWeight: 700,
        fontSize: 13,
        cursor: disabled ? "not-allowed" : "pointer",
        opacity: disabled ? 0.55 : 1,
        whiteSpace: "nowrap",
      }}
    >
      {label}
    </button>
  );
}

function badge(label: string, kind: "green" | "yellow" | "blue" | "gray" | "red" | "purple" = "gray") {
  const styles: Record<string, { bg: string; color: string }> = {
    green: { bg: "#DCFCE7", color: "#166534" },
    yellow: { bg: "#FEF3C7", color: "#92400E" },
    blue: { bg: "#EAF3FF", color: WAK_BLUE },
    gray: { bg: "#F3F4F6", color: "#374151" },
    red: { bg: "#FEE2E2", color: "#991B1B" },
    purple: { bg: "#F5F3FF", color: "#7C3AED" },
  };

  return (
    <span
      style={{
        display: "inline-block",
        padding: "5px 9px",
        borderRadius: 999,
        fontSize: 12,
        fontWeight: 800,
        background: styles[kind].bg,
        color: styles[kind].color,
      }}
    >
      {label}
    </span>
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

function statCard(label: string, value: string, color?: string, extra?: React.ReactNode) {
  return (
    <div
      style={{
        padding: "10px 12px",
        borderRadius: 12,
        background: "#F9FAFB",
        border: `1px solid ${BORDER}`,
        minWidth: 160,
      }}
    >
      <div style={{ fontSize: 12, color: MUTED, marginBottom: 4 }}>{label}</div>
      {extra ? extra : <div style={{ fontWeight: 800, fontSize: 18, color: color || TEXT }}>{value}</div>}
    </div>
  );
}

function fmtMoney(n: number | null | undefined) {
  const value = Number(n ?? 0);
  return `$${value.toLocaleString("en-AU", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function fmtPercent(n: number | null | undefined) {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  return `${n.toFixed(2)}%`;
}

function labourPctColor(pct: number | null) {
  if (pct === null) return MUTED;
  if (pct > 35) return WAK_RED;
  if (pct >= 27) return "#92400E";
  return "#166534";
}

function downloadCSV(filename: string, content: string) {
  const blob = new Blob([content], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/* Victoria public holidays */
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

  const newYear = new Date(year, 0, 1);
  if (newYear.getDay() === 6 || newYear.getDay() === 0) {
    holidays.push({
      date: toISODate(nthWeekdayOfMonth(year, 0, 1, 1)),
      label: "Additional New Year's Day holiday",
    });
  }

  const australiaDay = new Date(year, 0, 26);
  if (australiaDay.getDay() === 6 || australiaDay.getDay() === 0) {
    const sub = new Date(australiaDay);
    sub.setDate(australiaDay.getDate() + ((8 - australiaDay.getDay()) % 7));
    holidays.push({ date: toISODate(sub), label: "Australia Day (substitute holiday)" });
  }

  const christmas = new Date(year, 11, 25);
  if (christmas.getDay() === 6 || christmas.getDay() === 0) {
    const sub = new Date(christmas);
    sub.setDate(christmas.getDate() + ((8 - christmas.getDay()) % 7));
    holidays.push({ date: toISODate(sub), label: "Christmas Day (additional holiday)" });
  }

  const boxingDay = new Date(year, 11, 26);
  if (boxingDay.getDay() === 6 || boxingDay.getDay() === 0) {
    const sub = new Date(boxingDay);
    sub.setDate(boxingDay.getDate() + ((8 - boxingDay.getDay()) % 7));
    holidays.push({ date: toISODate(sub), label: "Boxing Day (additional holiday)" });
  }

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
  const dayOnly = toISODate(d);
  const list = victoriaPublicHolidays(d.getFullYear());
  return list.some((h) => h.date === dayOnly);
}

function getEventCategory(reason: string | null, kind: "oneoff" | "recurring"): EventCategory {
  if (kind === "recurring") return "UNAVAILABLE";

  const text = (reason ?? "").toLowerCase();
  if (text.includes("annual leave")) return "ANNUAL_LEAVE";
  if (text.includes("sick leave")) return "SICK_LEAVE";
  if (text.includes("leave")) return "LEAVE";
  return "UNAVAILABLE";
}

function isPaidLeaveCategory(cat: EventCategory) {
  return cat === "ANNUAL_LEAVE" || cat === "SICK_LEAVE";
}

function normalizeShiftStatus(v: string | null | undefined): ShiftStatus {
  const s = String(v ?? "SCHEDULED").toUpperCase();
  if (s === "WORKED") return "WORKED";
  if (s === "ABSENT") return "ABSENT";
  if (s === "SICK") return "SICK";
  if (s === "COVERED") return "COVERED";
  if (s === "CANCELLED") return "CANCELLED";
  return "SCHEDULED";
}

function shouldCountShiftInTotals(r: ShiftCostRow) {
  const status = normalizeShiftStatus(r.shift_status);
  if (status === "CANCELLED") return false;
  if (status === "COVERED") return false;
  if (status === "ABSENT") return false;
  if (status === "SICK") return false;
  return true;
}

function isNoHourStatus(status: ShiftStatus | null | undefined) {
  return status === "ABSENT" || status === "COVERED" || status === "SICK" || status === "CANCELLED";
}

function getShiftVisual(r: ShiftCostRow) {
  const status = normalizeShiftStatus(r.shift_status);

  if (r.parent_shift_id) {
    return {
      bg: "#ECFDF5",
      border: "#A7F3D0",
      title: "#065F46",
      meta: "#047857",
      label: "COVERING",
    };
  }

  if (status === "ABSENT") {
    return {
      bg: "#FEF2F2",
      border: "#FECACA",
      title: "#991B1B",
      meta: "#B91C1C",
      label: "ABSENT",
    };
  }

  if (status === "SICK") {
    return {
      bg: "#F5F3FF",
      border: "#DDD6FE",
      title: "#6D28D9",
      meta: "#7C3AED",
      label: "SICK",
    };
  }

  if (status === "COVERED") {
    return {
      bg: "#FFF7ED",
      border: "#FED7AA",
      title: "#9A3412",
      meta: "#C2410C",
      label: "COVERED",
    };
  }

  if (status === "CANCELLED") {
    return {
      bg: "#F3F4F6",
      border: "#D1D5DB",
      title: "#4B5563",
      meta: "#6B7280",
      label: "CANCELLED",
    };
  }

  if (status === "WORKED") {
    return {
      bg: "#ECFDF5",
      border: "#A7F3D0",
      title: "#065F46",
      meta: "#047857",
      label: "WORKED",
    };
  }

  return {
    bg: SHIFT_BG,
    border: SHIFT_BORDER,
    title: WAK_BLUE,
    meta: MUTED,
    label: "",
  };
}

export default function RosterWeek() {
  const [storeId] = useState("MOOROOLBARK");
  const [selectedDate, setSelectedDate] = useState(() => melbourneDate());
  const weekStart = rosterWeekStart(selectedDate);
  const [view, setView] = useState<"auto" | "day" | "week">("auto");
  const [mobile, setMobile] = useState(false);
  const dayView = view === "day" || (view === "auto" && mobile);
  useEffect(() => {
    const viewport = window.matchMedia("(max-width: 760px)");
    const update = () => setMobile(viewport.matches);
    update();
    viewport.addEventListener("change", update);
    const date = new URLSearchParams(window.location.search).get("date");
    if (isRosterDate(date)) setSelectedDate(date);
    return () => viewport.removeEventListener("change", update);
  }, []);
  const [createAt, setCreateAt] = useState<{ date: string; staffId?: string } | null>(null);
  const [coverAt, setCoverAt] = useState<RosterRow | null>(null);
  const [access, setAccess] = useState<"checking" | "allowed" | "denied">("checking");
  const [coverage, setCoverage] = useState<{ week: string; rows: RosterRow[] | null }>();
  const coverageRows = coverage?.week === weekStart ? coverage.rows : undefined;
  const rosterRequest = useRef(0);
  const [staffingRows, setStaffingRows] = useState<StaffingChange[]>();
  const [staffingError, setStaffingError] = useState("");
  const [manualPayroll, setManualPayroll] = useState<{ week: string; rows: ManualWork[] | null }>();
  const staffingTarget = (date: string) => staffingRows ? staffingForDate(staffingRows, date).target : { day: null, night: null };
  async function reloadStaffing() {
    setStaffingError("");
    try { setStaffingRows(await staffingRequest()); }
    catch (err) { setStaffingError(err instanceof Error ? err.message : "Unable to load staffing requirements."); }
  }
  useEffect(() => { if (access === "allowed") void reloadStaffing(); }, [access]);
  useEffect(() => {
    if (access !== "allowed") return;
    let live = true;
    void loadManualWork(supabase, storeId, weekStart, shiftRosterDate(weekStart, 6))
      .catch(() => null).then(rows => { if (live) setManualPayroll({ week: weekStart, rows }); });
    return () => { live = false; };
  }, [access, storeId, weekStart]);
  const [staffingDirty, setStaffingDirty] = useState(false);
  const [staffingRevision, setStaffingRevision] = useState(0);
  const leaving = useRef(false);
  useEffect(() => {
    let live = true;
    async function check() {
      const user = await readCurrentUser();
      if (!live) return;
      if (user.status === "unauthenticated") { window.location.href = "/"; return; }
      if (user.status !== "authenticated") { setAccess("denied"); return; }
      const profile = await readCurrentProfile(user.user.id);
      if (!live) return;
      setAccess(profile.status === "loaded" && profile.profile.is_active === true &&
        ["MANAGER", "OWNER"].includes(profile.profile.role ?? "") ? "allowed" : "denied");
    }
    void check();
    return () => { live = false; };
  }, []);

  const range = useMemo(() => {
    const start = new Date(weekStart + "T00:00:00");
    const end = new Date(start);
    end.setDate(start.getDate() + 7);
    return { start, end };
  }, [weekStart]);

  const dayDates = useMemo(() => {
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(range.start);
      d.setDate(d.getDate() + i);
      d.setHours(0, 0, 0, 0);
      return d;
    });
  }, [range.start]);

  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [rows, setRows] = useState<ShiftCostRow[]>([]);
  const [oneOff, setOneOff] = useState<UnavailOneOffRow[]>([]);
  const [recRules, setRecRules] = useState<UnavailRecurringRule[]>([]);
  const [recOverrides, setRecOverrides] = useState<RecurringOverride[]>([]);
  const [payRates, setPayRates] = useState<StaffPayRateRow[]>([]);
  const [clocks, setClocks] = useState<TimeClock[]>([]);
  const [dailySalesRows, setDailySalesRows] = useState<DailySalesTotalRow[]>([]);
  const [salesEstimateRows, setSalesEstimateRows] = useState<DailySalesTotalRow[]>([]);
  const [msg, setMsg] = useState("");

  const [isPublished, setIsPublished] = useState<boolean>(false);
  const [noticeRevision,setNoticeRevision] = useState(0);
  function rosterChanged() {
    setNoticeRevision(previous => previous + 1);
    void sendQueuedAlerts();
  }
  const [pubLoading, setPubLoading] = useState<boolean>(false);
  const [copyLoading, setCopyLoading] = useState<boolean>(false);
  const [ratesLoading, setRatesLoading] = useState<boolean>(false);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerDirty, setDrawerDirty] = useState(false);
  const drawerLock = useRef(false);
  const [drawerSaving, setDrawerSaving] = useState(false);
  const [drawerTab, setDrawerTab] = useState<"shift" | "unavail" | "leave">("shift");
  const [drawerMode, setDrawerMode] = useState<"add" | "edit">("add");
  const [drawerStaffId, setDrawerStaffId] = useState<string>("");
  const [drawerReassignStaffId, setDrawerReassignStaffId] = useState<string>("");
  const [drawerDayIdx, setDrawerDayIdx] = useState<number>(0);
  const [drawerShiftId, setDrawerShiftId] = useState<number | null>(null);
  const [drawerEditDate, setDrawerEditDate] = useState("");
  const [drawerOriginal, setDrawerOriginal] = useState<Pick<ShiftCostRow, "staff_id" | "shift_start" | "shift_end">>();
  const [drawerCustom, setDrawerCustom] = useState(false);
  const [unDraft, setUnDraft] = useState({
    kind: "oneoff" as "oneoff" | "recurring", mode: "all" as AvailabilityMode,
    start: "10:30", end: "17:00", note: "", date: "", endDate: "",
  });
  const [unEditing, setUnEditing] = useState<UnavailOccurrence>();
  const [serverAvailabilityConflicts, setServerAvailabilityConflicts] = useState<AvailabilityConflict[]>();
  const [rangePreview, setRangePreview] = useState<{ key: string; conflicts: AvailabilityConflict[] } | { key: string; error: string }>();
  const [rangeRetry, retryRangePreview] = useState(0);
  const { date: rangeFrom, endDate: rangeThrough } = unDraft;
  const rangeEditId = unEditing?.id;
  const rangeKey = drawerOpen && drawerTab === "unavail" && unDraft.mode === "range" && drawerStaffId &&
    availabilityRange(rangeFrom, rangeThrough) ? JSON.stringify([drawerStaffId, rangeFrom, rangeThrough, rangeEditId, rangeRetry]) : null;

  useEffect(() => {
    if (!rangeKey) return;
    const cancel = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const { data } = await supabase.auth.getSession();
        if (!data.session?.access_token) throw new Error("Please sign in again.");
        if (cancel.signal.aborted) return;
        const res = await fetch("/api/manager/roster-availability", { method: "POST", signal: cancel.signal,
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session.access_token}` },
          body: JSON.stringify({ kind: "oneoff", mode: "range", date: rangeFrom, endDate: rangeThrough,
            staffId: drawerStaffId, id: rangeEditId, note: "", previewOnly: true }) });
        const body = await res.json();
        if (!res.ok || !Array.isArray(body.conflicts)) throw new Error(body.error || "Unable to check the roster.");
        if (!cancel.signal.aborted) setRangePreview({ key: rangeKey, conflicts: body.conflicts });
      } catch (err) {
        if (!cancel.signal.aborted) setRangePreview({ key: rangeKey,
          error: err instanceof Error ? err.message : "Unable to check the roster." });
      }
    }, 250);
    return () => { window.clearTimeout(timer); cancel.abort(); };
  }, [rangeKey, drawerStaffId, rangeFrom, rangeThrough, rangeEditId]);

  const [drawerStartTime, setDrawerStartTime] = useState<string>("17:00");
  const [drawerEndTime, setDrawerEndTime] = useState<string>("21:00");

  const [unStartTime, setUnStartTime] = useState("17:00");
  const [unEndTime, setUnEndTime] = useState("21:00");
  const [unReason, setUnReason] = useState("");
  const [leaveType, setLeaveType] = useState<"ANNUAL_LEAVE" | "SICK_LEAVE">("ANNUAL_LEAVE");

  function staffName(id: string) {
    const p = profiles.find((x) => x.id === id);
    const preferred = p?.preferred_name?.trim() ?? "";
    const full = p?.full_name?.trim() ?? "";
    return preferred || full || id.slice(0, 8);
  }

  function isStaffActive(id: string) {
    return profiles.find((profile) => profile.id === id)?.is_active === true;
  }

  async function confirmStaffStillActive(staffId: string) {
    const result = await supabase
      .from("profiles")
      .select("is_active")
      .eq("id", staffId)
      .maybeSingle();

    if (result.error) {
      setMsg("❌ Could not confirm employee status: " + result.error.message);
      return false;
    }

    if (result.data?.is_active !== true) {
      setMsg("❌ This employee is inactive and cannot receive new workforce records.");
      return false;
    }

    return true;
  }

  async function loadProfiles() {
    const p = await supabase.from("profiles").select("id, full_name, preferred_name, is_active");
    if (p.error) {
      console.log(p.error);
      setProfiles([]);
      return;
    }
    setProfiles((p.data ?? []) as any);
  }

  async function loadDailySalesTotals() {
    const r = await supabase
      .from("daily_sales_totals")
      .select("business_date, store_id, total_net")
      .eq("store_id", storeId)
      .gte("business_date", weekStart)
      .lte("business_date", addDaysISO(weekStart, 6))
      .order("business_date", { ascending: true });

    if (r.error) {
      console.log(r.error);
      setDailySalesRows([]);
      setMsg("❌ Cannot load daily sales: " + r.error.message);
      return;
    }

    setDailySalesRows((r.data ?? []) as DailySalesTotalRow[]);
  }

  async function loadSalesEstimateHistory() {
    const historyStart = addDaysISO(weekStart, -56);
    const historyEnd = addDaysISO(weekStart, -1);

    const r = await supabase
      .from("daily_sales_totals")
      .select("business_date, store_id, total_net")
      .eq("store_id", storeId)
      .gte("business_date", historyStart)
      .lte("business_date", historyEnd)
      .order("business_date", { ascending: true });

    if (r.error) {
      console.log(r.error);
      setSalesEstimateRows([]);
      setMsg("❌ Cannot load sales estimate history: " + r.error.message);
      return;
    }

    setSalesEstimateRows((r.data ?? []) as DailySalesTotalRow[]);
  }

  async function loadPayRates() {
    const r = await supabase
      .from("staff_pay_rates")
      .select("staff_id, weekday_rate, saturday_rate, sunday_rate, holiday_rate")
      .eq("store_id", storeId);

    if (r.error) {
      console.log(r.error);
      setPayRates([]);
      return;
    }

    setPayRates(
      (r.data ?? []).map((x: any) => ({
        staff_id: x.staff_id,
        weekday_rate: Number(x.weekday_rate ?? 0),
        saturday_rate: Number(x.saturday_rate ?? 0),
        sunday_rate: Number(x.sunday_rate ?? 0),
        holiday_rate: Number(x.holiday_rate ?? 0),
      }))
    );
  }

  async function loadShiftCosts() {
    const id = ++rosterRequest.current;
    const window = rosterBounds(weekStart, shiftRosterDate(weekStart, 6));
    const [r, rosterRows] = await Promise.all([supabase
      .from("shift_costs")
      .select("*")
      .eq("store_id", storeId)
      .gte("shift_start", window.startISO)
      .lt("shift_start", window.endISO)
      .order("shift_start", { ascending: true }),
      readRosterRows(supabase, storeId, window.startISO, window.endISO).catch(() => null)]);
    if (id !== rosterRequest.current) return;
    setCoverage({ week: weekStart, rows: rosterRows });

    if (r.error || !rosterRows) {
      setMsg("Unable to load the full weekly roster. Please refresh.");
      setRows([]);
      return;
    }

    const metaById: Record<
      number,
      {
        shift_status: ShiftStatus | null;
        covered_by_staff_id: string | null;
        parent_shift_id: number | null;
        cover_note: string | null;
      }
    > = {};

    for (const s of rosterRows) {
      metaById[(s as any).id] = {
        shift_status: normalizeShiftStatus((s as any).shift_status),
        covered_by_staff_id: (s as any).covered_by_staff_id ?? null,
        parent_shift_id: (s as any).parent_shift_id ?? null,
        cover_note: (s as any).cover_note ?? null,
      };
    }

    const toNum = (v: any) => (v === null || v === undefined ? 0 : Number(v));

    setRows(
      (r.data ?? []).map((x: any) => {
        const meta = metaById[x.shift_id] ?? {
          shift_status: "SCHEDULED" as ShiftStatus,
          covered_by_staff_id: null,
          parent_shift_id: null,
          cover_note: null,
        };

        return {
          shift_id: x.shift_id,
          store_id: x.store_id,
          staff_id: x.staff_id,
          shift_start: x.shift_start,
          shift_end: x.shift_end,
          break_minutes: toNum(x.break_minutes),
          hours_worked: toNum(x.hours_worked),
          applied_rate: x.applied_rate === null ? null : Number(x.applied_rate),
          estimated_wage: x.estimated_wage === null ? null : Number(x.estimated_wage),
          shift_status: meta.shift_status,
          covered_by_staff_id: meta.covered_by_staff_id,
          parent_shift_id: meta.parent_shift_id,
          cover_note: meta.cover_note,
        };
      })
    );
  }

  async function loadTimeClocks() {
    const clockWindowStart = new Date(range.start.getTime() - 6 * 60 * 60 * 1000).toISOString();
    const clockWindowEnd = new Date(range.end.getTime() + 6 * 60 * 60 * 1000).toISOString();

    const r = await supabase
      .from("time_clock")
      .select("id, shift_id, staff_id, clock_in_at, clock_out_at, adjusted_clock_in_at, adjusted_clock_out_at")
      .gte("clock_in_at", clockWindowStart)
      .lt("clock_in_at", clockWindowEnd)
      .order("clock_in_at", { ascending: true })
      .limit(3000);

    if (r.error) {
      console.log(r.error);
      setClocks([]);
      setMsg("❌ Cannot load time clock data: " + r.error.message);
      return;
    }

    setClocks((r.data ?? []) as TimeClock[]);
  }

  async function loadOneOffUnavailability() {
    const bounds = rosterBounds(weekStart, shiftRosterDate(weekStart, 6));
    const r = await supabase
      .from("staff_unavailability").select("id, staff_id, store_id, start_at, end_at, reason")
      .eq("store_id", storeId).lt("start_at", bounds.endISO).gt("end_at", bounds.startISO)
      .order("start_at", { ascending: true });

    if (r.error) {
      setMsg("❌ Cannot load one-off unavailable: " + r.error.message);
      setOneOff([]);
      return;
    }
    setOneOff((r.data ?? []) as any);
  }

  async function loadRecurringRules() {
    const r = await supabase
      .from("staff_unavailability_recurring")
      .select("id, staff_id, store_id, day_of_week, start_time, end_time, reason")
      .eq("store_id", storeId)
      .order("staff_id", { ascending: true });

    if (r.error) {
      setMsg("❌ Cannot load weekly unavailable rules: " + r.error.message);
      setRecRules([]);
      return;
    }
    setRecRules((r.data ?? []) as any);
  }

  async function loadRecurringOverrides() {
    const r = await supabase
      .from("staff_unavailability_recurring_overrides")
      .select("id, rule_id, week_start, store_id")
      .eq("store_id", storeId).in("week_start", [weekStart, shiftRosterDate(weekStart, -7)]);

    if (r.error) {
      setMsg("❌ Cannot load weekly overrides: " + r.error.message);
      setRecOverrides([]);
      return;
    }
    setRecOverrides((r.data ?? []) as any);
  }

  async function loadPublishedStatus() {
    const r = await supabase
      .from("roster_weeks")
      .select("published")
      .eq("store_id", storeId)
      .eq("week_start", weekStart)
      .maybeSingle();

    if (r.error) {
      console.log(r.error);
      setIsPublished(false);
      return;
    }
    setIsPublished(!!r.data?.published);
  }

  async function loadAll() {
    await loadProfiles();
    await loadPayRates();
    await loadShiftCosts();
    await loadTimeClocks();
    await loadDailySalesTotals();
    await loadSalesEstimateHistory();
    await loadOneOffUnavailability();
    await loadRecurringRules();
    await loadRecurringOverrides();
    await loadPublishedStatus();
  }

  function getWeekBounds(weekStartISO: string) {
    const start = new Date(weekStartISO + "T00:00:00");
    const end = new Date(start);
    end.setDate(start.getDate() + 7);
    return { startISO: start.toISOString(), endISO: end.toISOString() };
  }

  async function getRawShiftsForWeek(weekStartISO: string): Promise<RawShiftRow[]> {
    const { startISO, endISO } = getWeekBounds(weekStartISO);

    const r = await supabase
      .from("shifts")
      .select("id, store_id, staff_id, shift_start, shift_end, break_minutes, hourly_rate")
      .eq("store_id", storeId)
      .gte("shift_start", startISO)
      .lt("shift_start", endISO)
      .order("shift_start", { ascending: true });

    if (r.error) throw r.error;
    return (r.data ?? []) as RawShiftRow[];
  }

  async function weekHasAnyShifts(weekStartISO: string): Promise<boolean> {
    const { startISO, endISO } = getWeekBounds(weekStartISO);

    const r = await supabase
      .from("shifts")
      .select("id")
      .eq("store_id", storeId)
      .gte("shift_start", startISO)
      .lt("shift_start", endISO)
      .limit(1);

    if (r.error) throw r.error;
    return (r.data ?? []).length > 0;
  }

  async function copyWeekShifts(sourceWeekStartISO: string, targetWeekStartISO: string) {
    const targetHas = await weekHasAnyShifts(targetWeekStartISO);
    if (targetHas) {
      return { ok: false, reason: "TARGET_NOT_EMPTY" as const };
    }

    const sourceShifts = await getRawShiftsForWeek(sourceWeekStartISO);
    if (sourceShifts.length === 0) {
      return { ok: false, reason: "SOURCE_EMPTY" as const };
    }

    const sourceStaffIds = Array.from(new Set(sourceShifts.map((shift) => shift.staff_id)));
    const activeProfilesResult = await supabase
      .from("profiles")
      .select("id, is_active")
      .in("id", sourceStaffIds);

    if (activeProfilesResult.error) throw activeProfilesResult.error;

    const activeStaffIds = new Set(
      (activeProfilesResult.data ?? [])
        .filter((profile) => profile.is_active === true)
        .map((profile) => profile.id as string)
    );
    const copyableShifts = sourceShifts.filter((shift) => activeStaffIds.has(shift.staff_id));
    const skippedInactive = sourceShifts.length - copyableShifts.length;

    const { data: userData } = await supabase.auth.getUser();
    const uid = userData.user?.id ?? null;

    const sourceDate = new Date(sourceWeekStartISO + "T00:00:00");
    const targetDate = new Date(targetWeekStartISO + "T00:00:00");
    const diffDays = Math.round((targetDate.getTime() - sourceDate.getTime()) / (1000 * 60 * 60 * 24));

    const insertRows = copyableShifts.map((s) => ({
      store_id: s.store_id,
      staff_id: s.staff_id,
      shift_start: shiftISOByDays(s.shift_start, diffDays),
      shift_end: shiftISOByDays(s.shift_end, diffDays),
      break_minutes: s.break_minutes ?? 0,
      hourly_rate: s.hourly_rate ?? 0,
      created_by: uid,
    }));

    if (insertRows.length > 0) {
      const ins = await supabase.from("shifts").insert(insertRows, { returning: "minimal" } as any);
      if (ins.error) throw ins.error;
    }

    return { ok: true, count: insertRows.length, skippedInactive };
  }

  async function applyLatestRatesForWeek() {
    try {
      setRatesLoading(true);
      setMsg("");

      const sourceShifts = await getRawShiftsForWeek(weekStart);

      if (sourceShifts.length === 0) {
        setMsg("ℹ️ This week has no shifts.");
        return;
      }

      const uniqueStaffIds = Array.from(new Set(sourceShifts.map((s) => s.staff_id)));

      const rateRes = await supabase
        .from("staff_pay_rates")
        .select("staff_id, weekday_rate, saturday_rate, sunday_rate, holiday_rate")
        .eq("store_id", storeId)
        .in("staff_id", uniqueStaffIds);

      if (rateRes.error) {
        setMsg("❌ Failed to load latest rates: " + rateRes.error.message);
        return;
      }

      const rateByStaff: Record<
        string,
        { weekday_rate: number; saturday_rate: number; sunday_rate: number; holiday_rate: number }
      > = {};

      for (const r of rateRes.data ?? []) {
        rateByStaff[(r as any).staff_id] = {
          weekday_rate: Number((r as any).weekday_rate ?? 0),
          saturday_rate: Number((r as any).saturday_rate ?? 0),
          sunday_rate: Number((r as any).sunday_rate ?? 0),
          holiday_rate: Number((r as any).holiday_rate ?? 0),
        };
      }

      const updates: { id: number; hourly_rate: number }[] = [];

      for (const s of sourceShifts as any[]) {
        const rateRow = rateByStaff[s.staff_id];
        if (!rateRow) continue;

        let nextRate = rateRow.weekday_rate;

        if (isVictoriaPublicHolidayISO(s.shift_start)) {
          nextRate = rateRow.holiday_rate;
        } else {
          const day = new Date(s.shift_start).getDay();
          if (day === 6) nextRate = rateRow.saturday_rate;
          if (day === 0) nextRate = rateRow.sunday_rate;
        }

        const currentRate = Number(s.hourly_rate ?? 0);
        const latestRate = Number(nextRate ?? 0);

        if (currentRate !== latestRate) {
          updates.push({
            id: s.id,
            hourly_rate: latestRate,
          });
        }
      }

      if (updates.length === 0) {
        setMsg("ℹ️ All shifts in this week already use the latest rates.");
        return;
      }

      for (const u of updates) {
        const up = await supabase
          .from("shifts")
          .update({ hourly_rate: u.hourly_rate })
          .eq("id", u.id);

        if (up.error) {
          setMsg("❌ Failed to update some shifts: " + up.error.message);
          return;
        }
      }

      setMsg(`✅ Applied latest rates to ${updates.length} shift(s).`);
      await loadShiftCosts();
    } catch (e: any) {
      setMsg("❌ Failed to apply latest rates: " + (e?.message ?? "Unknown error"));
    } finally {
      setRatesLoading(false);
    }
  }


  async function handleCopyFromPreviousWeek() {
    try {
      setCopyLoading(true);
      setMsg("");

      const currentHas = await weekHasAnyShifts(weekStart);
      if (currentHas) {
        setMsg("ℹ️ This week already has shifts, so nothing was copied.");
        return;
      }

      const prevWeek = addDaysISO(weekStart, -7);
      const result = await copyWeekShifts(prevWeek, weekStart);

      if (result.ok) {
        rosterChanged();
        setMsg(
          `✅ Copied ${result.count} shift(s) from previous week.${
            (result.skippedInactive ?? 0) > 0
              ? ` Skipped ${result.skippedInactive ?? 0} shift(s) because the employee is inactive.`
              : ""
          }`
        );
        await loadShiftCosts();
      } else if (result.reason === "SOURCE_EMPTY") {
        setMsg("ℹ️ Previous week has no shifts to copy.");
      } else if (result.reason === "TARGET_NOT_EMPTY") {
        setMsg("ℹ️ This week already has shifts, so nothing was copied.");
      }
    } catch (e: any) {
      setMsg("❌ Copy failed: " + (e?.message ?? "Unknown error"));
    } finally {
      setCopyLoading(false);
    }
  }

  async function publishWeek() {
    setMsg("");
    setPubLoading(true);

    const { data: userData } = await supabase.auth.getUser();
    const uid = userData.user?.id ?? null;

    const up = await supabase.from("roster_weeks").upsert(
      [
        {
          store_id: storeId,
          week_start: weekStart,
          published: true,
          published_at: new Date().toISOString(),
          published_by: uid,
        },
      ],
      { onConflict: "store_id,week_start" }
    );

    setPubLoading(false);

    if (up.error) {
      setMsg("❌ Publish failed: " + up.error.message);
      return;
    }

    setMsg("✅ Published! Staff can now see this week.");
    rosterChanged();
    await loadPublishedStatus();
  }

  async function unpublishWeek() {
    if (!confirm("Unpublish this week? Staff will no longer see this roster.")) return;
    setMsg("");
    setPubLoading(true);

    const up = await supabase
      .from("roster_weeks")
      .update({ published: false, published_at: null, published_by: null })
      .eq("store_id", storeId)
      .eq("week_start", weekStart);

    setPubLoading(false);

    if (up.error) {
      setMsg("❌ Unpublish failed: " + up.error.message);
      return;
    }

    setMsg("✅ Unpublished. Staff can NOT see this week now.");
    await loadPublishedStatus();
  }

  useEffect(() => {
    if (access !== "allowed") return;
    loadProfiles();
    loadPayRates();
  }, [access]);

  useEffect(() => {
    if (access !== "allowed") return;
    setRows([]);
    loadShiftCosts();
    loadTimeClocks();
    loadDailySalesTotals();
    loadSalesEstimateHistory();
    loadOneOffUnavailability();
    loadRecurringRules();
    loadRecurringOverrides();
    loadPublishedStatus();
    loadPayRates();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [weekStart, access]);

  const payRateByStaff = useMemo(() => {
    const map: Record<string, StaffPayRateRow> = {};
    for (const r of payRates) map[r.staff_id] = r;
    return map;
  }, [payRates]);

  const activeProfiles = useMemo(() => profiles.filter((profile) => profile.is_active === true), [profiles]);
  const effectiveWork = useMemo(() => effectiveRosterIntervals(coverageRows ?? []), [coverageRows]);

  const skippedRuleIds = useMemo(() => new Set<number>(recOverrides.filter(row => row.week_start === weekStart)
    .map(row => row.rule_id)), [recOverrides, weekStart]);

  const staffIds = useMemo(() => {
    const set = new Set<string>();
    activeProfiles.forEach((profile) => set.add(profile.id));
    rows.forEach((r) => {
      set.add(r.staff_id);
      if (r.covered_by_staff_id) set.add(r.covered_by_staff_id);
    });
    oneOff.forEach((u) => set.add(u.staff_id));
    recRules.forEach((rule) => {
      if (!skippedRuleIds.has(rule.id)) set.add(rule.staff_id);
    });
    return Array.from(set).sort((a, b) => staffName(a).localeCompare(staffName(b)));
  }, [activeProfiles, rows, oneOff, recRules, skippedRuleIds]);

  const grid = useMemo(() => {
    const g: Record<string, ShiftCostRow[][]> = {};
    staffIds.forEach((sid) => (g[sid] = Array.from({ length: 7 }, () => [])));
    rows.forEach((r) => {
      const idx = dayIndexFromISO(r.shift_start);
      g[r.staff_id] ??= Array.from({ length: 7 }, () => []);
      g[r.staff_id][idx].push(r);
    });
    return g;
  }, [rows, staffIds]);

  const recurringOccurrences = useMemo(() => {
    const occ: UnavailOccurrence[] = [];
    for (const rule of recRules) {
      for (let offset = -1; offset < 7; offset++) {
        const date = shiftRosterDate(weekStart, offset);
        if (rule.day_of_week !== rosterWeekday(date)) continue;
        const times = availabilityTimes(date, "specific", hhmmss_to_hhmm(rule.start_time), hhmmss_to_hhmm(rule.end_time));
        if (!times) continue;
        occ.push({
          kind: "recurring", id: rule.id, staff_id: rule.staff_id, store_id: rule.store_id,
          start_at: times.startISO, end_at: times.endISO, reason: rule.reason, rule,
          isSkippedThisWeek: recOverrides.some(row => row.rule_id === rule.id && row.week_start === rosterWeekStart(date)),
        });
      }
    }
    return occ;
  }, [recRules, weekStart, recOverrides]);

  const allEvents = useMemo<UnavailOccurrence[]>(() => {
    const one = oneOff.map((u) => ({
      kind: "oneoff" as const,
      id: u.id,
      staff_id: u.staff_id,
      store_id: u.store_id,
      start_at: u.start_at,
      end_at: u.end_at,
      reason: u.reason ?? null,
    }));
    return [...one, ...recurringOccurrences];
  }, [oneOff, recurringOccurrences]);

  const availabilityAlerts = useMemo(() => {
    const alerts = new Set<number>();
    for (const event of allEvents) {
      if (event.isSkippedThisWeek || getEventCategory(event.reason, event.kind) !== "UNAVAILABLE") continue;
      for (const conflict of availabilityConflicts(effectiveWork, event.staff_id, event.start_at, event.end_at)) {
        alerts.add(conflict.shiftId);
      }
    }
    return alerts;
  }, [allEvents, effectiveWork]);

  const eventGrid = useMemo(() => {
    const g: Record<string, UnavailOccurrence[][]> = {};
    staffIds.forEach((sid) => (g[sid] = Array.from({ length: 7 }, () => [])));

    allEvents.forEach((u) => {
      for (let dayIdx = 0; dayIdx < 7; dayIdx++) {
        const date = shiftRosterDate(weekStart, dayIdx);
        const bounds = rosterBounds(date, date);
        if (overlaps(u.start_at, u.end_at, bounds.startISO, bounds.endISO)) {
          g[u.staff_id] ??= Array.from({ length: 7 }, () => []);
          g[u.staff_id][dayIdx].push(u);
        }
      }
    });

    return g;
  }, [allEvents, staffIds, weekStart]);

  function getRateForDate(staffId: string, dateISO: string) {
    const rateRow = payRateByStaff[staffId];
    if (!rateRow) return 0;

    if (isVictoriaPublicHolidayISO(dateISO)) {
      return Number(rateRow.holiday_rate ?? rateRow.weekday_rate ?? 0);
    }

    const day = new Date(dateISO + "T00:00:00").getDay();
    if (day === 6) return Number(rateRow.saturday_rate ?? rateRow.weekday_rate ?? 0);
    if (day === 0) return Number(rateRow.sunday_rate ?? rateRow.weekday_rate ?? 0);
    return Number(rateRow.weekday_rate ?? 0);
  }

  const countedRows = useMemo(() => rows.filter(shouldCountShiftInTotals), [rows]);

  const paidLeaveEvents = useMemo(() => {
    return allEvents.filter((e) => {
      const cat = getEventCategory(e.reason, e.kind);
      if (e.kind === "recurring" && e.isSkippedThisWeek) return false;
      return isPaidLeaveCategory(cat);
    });
  }, [allEvents]);

  const storeTotalHours = useMemo(() => {
    const shiftHours = countedRows.reduce((sum, r) => sum + r.hours_worked, 0);
    const leaveHours = paidLeaveEvents.reduce((sum, e) => sum + hoursBetween(e.start_at, e.end_at), 0);
    return shiftHours + leaveHours;
  }, [countedRows, paidLeaveEvents]);

  const storeTotalWage = useMemo(() => {
    const shiftWage = countedRows.reduce((sum, r) => sum + (r.estimated_wage ?? 0), 0);
    const leaveWage = paidLeaveEvents.reduce((sum, e) => {
      const dateISO = toISODate(new Date(e.start_at));
      return sum + hoursBetween(e.start_at, e.end_at) * getRateForDate(e.staff_id, dateISO);
    }, 0);
    return shiftWage + leaveWage;
  }, [countedRows, paidLeaveEvents, payRateByStaff]);

  const dailyTotals = useMemo(() => {
    const totals = Array.from({ length: 7 }, () => ({ hours: 0, wage: 0 }));

    for (const r of countedRows) {
      const idx = dayIndexFromISO(r.shift_start);
      totals[idx].hours += r.hours_worked;
      totals[idx].wage += r.estimated_wage ?? 0;
    }

    for (const e of paidLeaveEvents) {
      const idx = dayIndexFromISO(e.start_at);
      const hrs = hoursBetween(e.start_at, e.end_at);
      const dateISO = toISODate(new Date(e.start_at));
      const rate = getRateForDate(e.staff_id, dateISO);
      totals[idx].hours += hrs;
      totals[idx].wage += hrs * rate;
    }

    return totals;
  }, [countedRows, paidLeaveEvents, payRateByStaff]);

  const dailySalesByDate = useMemo(() => {
    const map: Record<string, number> = {};

    for (const r of dailySalesRows) {
      map[r.business_date] = Number(r.total_net ?? 0);
    }

    return map;
  }, [dailySalesRows]);

  const estimatedSalesByDate = useMemo(() => {
    const map: Record<string, number> = {};

    for (const targetDay of dayDates) {
      const targetISO = toISODate(targetDay);
      const targetDow = targetDay.getDay();

      const sameWeekdayValues = salesEstimateRows
        .filter((r) => {
          const d = new Date(r.business_date + "T00:00:00");
          return d.getDay() === targetDow && Number(r.total_net ?? 0) > 0;
        })
        .map((r) => Number(r.total_net ?? 0));

      if (sameWeekdayValues.length === 0) {
        map[targetISO] = 0;
        continue;
      }

      const avg = sameWeekdayValues.reduce((sum, x) => sum + x, 0) / sameWeekdayValues.length;

      map[targetISO] = round2(avg);
    }

    return map;
  }, [dayDates, salesEstimateRows]);

  function getSalesForDay(dayISO: string) {
    const actual = Number(dailySalesByDate[dayISO] ?? 0);

    if (actual > 0) {
      return {
        value: actual,
        source: "ACTUAL" as const,
      };
    }

    const estimate = Number(estimatedSalesByDate[dayISO] ?? 0);

    if (estimate > 0) {
      return {
        value: estimate,
        source: "ESTIMATE" as const,
      };
    }

    return {
      value: 0,
      source: "NONE" as const,
    };
  }

  const weekTotalNetSales = useMemo(() => {
    return dayDates.reduce((sum, d) => {
      const dayISO = toISODate(d);
      return sum + Number(dailySalesByDate[dayISO] ?? 0);
    }, 0);
  }, [dayDates, dailySalesByDate]);

  function findClockForRosterShift(shift: ShiftCostRow) {
    const byId = clocks.find((c) => c.shift_id === shift.shift_id);
    if (byId) return byId;

    const sStart = new Date(shift.shift_start).getTime();
    const sEnd = new Date(shift.shift_end).getTime();

    if (Number.isNaN(sStart) || Number.isNaN(sEnd)) return null;

    const windowStart = sStart - 6 * 60 * 60 * 1000;
    const windowEnd = sEnd + 6 * 60 * 60 * 1000;

    const candidates = clocks
      .filter((c) => c.staff_id === shift.staff_id && c.clock_in_at)
      .filter((c) => {
        const t = new Date(c.clock_in_at as string).getTime();
        return t >= windowStart && t <= windowEnd;
      });

    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
      const ta = new Date(a.clock_in_at as string).getTime();
      const tb = new Date(b.clock_in_at as string).getTime();
      return Math.abs(ta - sStart) - Math.abs(tb - sStart);
    });

    return candidates[0];
  }

  function findPaidLeaveForRosterShift(shift: ShiftCostRow) {
    const matches = paidLeaveEvents.filter(
      (l) =>
        l.staff_id === shift.staff_id &&
        overlaps(l.start_at, l.end_at, shift.shift_start, shift.shift_end)
    );

    if (matches.length === 0) return null;
    return matches[0];
  }

  function getActualPayrollForRosterShift(shift: ShiftCostRow) {
    const status = normalizeShiftStatus(shift.shift_status);
    const breakMin = Number(shift.break_minutes ?? 0);

    const rosterMin = minutesBetween(shift.shift_start, shift.shift_end);
    const clock = findClockForRosterShift(shift);

    const rawMin =
      clock && clock.clock_in_at && clock.clock_out_at
        ? minutesBetween(clock.clock_in_at, clock.clock_out_at)
        : null;

    const adjIn = clock?.adjusted_clock_in_at ?? null;
    const adjOut = clock?.adjusted_clock_out_at ?? null;
    const adjMin = adjIn && adjOut ? minutesBetween(adjIn, adjOut) : null;

    const rosterWorkMin = rosterMin !== null ? Math.max(0, rosterMin - breakMin) : 0;
    const rawWorkMin = rawMin !== null ? Math.max(0, rawMin - breakMin) : null;
    const adjWorkMin = adjMin !== null ? Math.max(0, adjMin - breakMin) : null;

    if (isNoHourStatus(status)) {
      return {
        source: status,
        payrollHours: 0,
        pay: 0,
      };
    }

    const leave = findPaidLeaveForRosterShift(shift);

    if (leave) {
      const rate = Number(payRateByStaff[shift.staff_id]?.weekday_rate ?? 0);
      const payrollHours = round2(rosterWorkMin / 60);
      const pay = round2(payrollHours * rate);

      return {
        source: "LEAVE",
        payrollHours,
        pay,
      };
    }

    const payrollWorkMin = adjWorkMin ?? rawWorkMin ?? rosterWorkMin;
    const source = adjWorkMin !== null ? "ADJUSTED" : rawWorkMin !== null ? "RAW" : "ROSTER";

    const rate = Number(shift.applied_rate ?? 0);
    const payrollHours = round2(payrollWorkMin / 60);
    const pay = round2(payrollHours * rate);

    return {
      source,
      payrollHours,
      pay,
    };
  }

  const actualPayrollRows = useMemo(() => {
    return rows.map((shift) => {
      const payroll = getActualPayrollForRosterShift(shift);

      return {
        shift,
        payrollHours: payroll.payrollHours,
        pay: payroll.pay,
        source: payroll.source,
      };
    });
  }, [rows, clocks, paidLeaveEvents, payRateByStaff]);

  const dailyActualPayrollTotals = useMemo(() => {
    const totals = Array.from({ length: 7 }, () => ({ hours: 0, pay: 0 }));
    const added = manualPay(manualPayroll?.week === weekStart ? manualPayroll.rows ?? [] : [], clocks);

    for (const r of actualPayrollRows) {
      if (r.source === "ROSTER" && added.some(({ row }) => manualReplacesRoster(row, { ...r.shift, id: r.shift.shift_id }))) continue;
      const idx = dayIndexFromISO(r.shift.shift_start);
      totals[idx].hours += Number(r.payrollHours ?? 0);
      totals[idx].pay += Number(r.pay ?? 0);
    }
    for (const { row, hours, pay } of added) {
      const idx = dayIndexFromISO(row.actual_start_at);
      totals[idx].hours += hours;
      totals[idx].pay += pay;
    }

    return totals.map((x) => ({
      hours: round2(x.hours),
      pay: round2(x.pay),
    }));
  }, [actualPayrollRows, manualPayroll, weekStart, clocks]);

  const weekActualPayrollHours = useMemo(() => {
    return round2(dailyActualPayrollTotals.reduce((sum, d) => sum + d.hours, 0));
  }, [dailyActualPayrollTotals]);

  const weekActualPayrollPay = useMemo(() => {
    return round2(dailyActualPayrollTotals.reduce((sum, d) => sum + d.pay, 0));
  }, [dailyActualPayrollTotals]);

  const weekActualLabourNetPct =
    weekTotalNetSales > 0 ? (weekActualPayrollPay / weekTotalNetSales) * 100 : null;

  const weekLabourNetPct = weekTotalNetSales > 0 ? (storeTotalWage / weekTotalNetSales) * 100 : null;

  const weeklySummaryByStaff = useMemo(() => {
    const out: Record<string, { totalHours: number; wage: number }> = {};
    for (const sid of staffIds) {
      out[sid] = { totalHours: 0, wage: 0 };
    }

    for (const r of countedRows) {
      out[r.staff_id] ??= { totalHours: 0, wage: 0 };
      out[r.staff_id].totalHours += Number(r.hours_worked ?? 0);
      out[r.staff_id].wage += Number(r.estimated_wage ?? 0);
    }

    for (const e of paidLeaveEvents) {
      const hrs = hoursBetween(e.start_at, e.end_at);
      const dateISO = toISODate(new Date(e.start_at));
      const rate = getRateForDate(e.staff_id, dateISO);
      out[e.staff_id] ??= { totalHours: 0, wage: 0 };
      out[e.staff_id].totalHours += hrs;
      out[e.staff_id].wage += hrs * rate;
    }

    return out;
  }, [staffIds, countedRows, paidLeaveEvents, payRateByStaff]);

  const todayISO = melbourneDate();

  const holidayMap = useMemo(() => {
    const years = Array.from(new Set(dayDates.map((d) => d.getFullYear())));
    const map: Record<string, string> = {};
    for (const y of years) {
      for (const h of victoriaPublicHolidays(y)) {
        map[h.date] = h.label;
      }
    }
    return map;
  }, [dayDates]);

  function closeDrawer() {
    setDrawerDirty(false);
    setDrawerOpen(false);
  }
  function discardDrawer() {
    if (drawerLock.current) return false;
    if (drawerDirty && !window.confirm("Discard your unsaved roster changes?")) return false;
    closeDrawer();
    return true;
  }
  function selectRosterDate(date: string) {
    if (date === selectedDate || copyLoading || ratesLoading || pubLoading) return;
    if (drawerOpen && !discardDrawer()) return;
    if (!discardStaffing()) return;
    setMsg("");
    setSelectedDate(date);
  }
  function discardStaffing() {
    if (!staffingDirty) return true;
    if (!window.confirm("Discard unsaved staffing requirements?")) return false;
    setStaffingDirty(false);
    setStaffingRevision(value => value + 1);
    return true;
  }
  useEffect(() => {
    function protect(event: BeforeUnloadEvent) {
      if (!leaving.current && (drawerDirty || drawerSaving || staffingDirty)) event.preventDefault();
    }
    window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, [drawerDirty, drawerSaving, staffingDirty]);

  function openDrawerFromCell(staffId: string, dayIdx: number) {
    if (!isStaffActive(staffId)) {
      setMsg("❌ Inactive employees cannot receive new shifts or availability records.");
      return;
    }

    setDrawerStaffId(staffId);
    setDrawerReassignStaffId(staffId);
    setDrawerDayIdx(dayIdx);
    resetAvailability(shiftRosterDate(weekStart, dayIdx));

    setDrawerTab("shift");
    setDrawerMode("add");
    setDrawerShiftId(null);
    setDrawerStartTime("17:00");
    setDrawerEndTime("21:00");

    setUnStartTime("17:00");
    setUnEndTime("21:00");
    setUnReason("");
    setLeaveType("ANNUAL_LEAVE");

    setDrawerOpen(true);
    setMsg("");
  }

  function openDrawerForEditShift(r: Pick<ShiftCostRow, "shift_id" | "staff_id" | "shift_start" | "shift_end">) {
    const dayIdx = dayIndexFromISO(r.shift_start);

    setDrawerEditDate(melbourneDate(Date.parse(r.shift_start)));
    resetAvailability(melbourneDate(Date.parse(r.shift_start)));
    setDrawerOriginal(r);
    setDrawerCustom(!shiftsPresets.some(p => p.start === fmtTime(r.shift_start) && p.end === fmtTime(r.shift_end)));
    setDrawerStaffId(r.staff_id);
    setDrawerReassignStaffId(r.staff_id);
    setDrawerDayIdx(dayIdx);

    setDrawerTab("shift");
    setDrawerMode("edit");
    setDrawerShiftId(r.shift_id);
    setDrawerStartTime(melbourneTime(Date.parse(r.shift_start)));
    setDrawerEndTime(melbourneTime(Date.parse(r.shift_end)));

    setUnStartTime("17:00");
    setUnEndTime("21:00");
    setUnReason("");
    setLeaveType("ANNUAL_LEAVE");

    setDrawerOpen(true);
    setMsg("");
  }

  function openDrawerForUnavailable(staffId: string, dayIdx: number) {
    setDrawerStaffId(staffId);
    setDrawerReassignStaffId(staffId);
    setDrawerDayIdx(dayIdx);

    resetAvailability(shiftRosterDate(weekStart, dayIdx));
    setDrawerTab("unavail");
    setDrawerMode("add");
    setDrawerShiftId(null);

    setUnStartTime("17:00");
    setUnEndTime("21:00");
    setUnReason("");

    setDrawerOpen(true);
    setMsg("");
  }

  function openDrawerForLeave(staffId: string, dayIdx: number) {
    setDrawerStaffId(staffId);
    setDrawerReassignStaffId(staffId);
    setDrawerDayIdx(dayIdx);
    resetAvailability(shiftRosterDate(weekStart, dayIdx));

    setDrawerTab("leave");
    setDrawerMode("add");
    setDrawerShiftId(null);

    setUnStartTime("17:00");
    setUnEndTime("21:00");
    setUnReason("");
    setLeaveType("ANNUAL_LEAVE");

    setDrawerOpen(true);
    setMsg("");
  }

  const drawerDayDate = useMemo(() => dayDates[drawerDayIdx], [dayDates, drawerDayIdx]);
  const drawerStaffActive = drawerStaffId ? isStaffActive(drawerStaffId) : false;

  const drawerDayEvents = useMemo(() => {
    if (!drawerStaffId) return [];
    if (drawerTab === "unavail" && (!isRosterDate(unDraft.date) || rosterWeekStart(unDraft.date) !== weekStart)) return [];
    return (eventGrid[drawerStaffId]?.[drawerDayIdx] ?? []) as UnavailOccurrence[];
  }, [eventGrid, drawerStaffId, drawerDayIdx, drawerTab, unDraft.date, weekStart]);

  const drawerLeavesInCell = useMemo(
    () =>
      drawerDayEvents.filter((x) => {
        const cat = getEventCategory(x.reason, x.kind);
        return cat === "ANNUAL_LEAVE" || cat === "SICK_LEAVE" || cat === "LEAVE";
      }),
    [drawerDayEvents]
  );

  const drawerUnavailInCell = useMemo(
    () =>
      drawerDayEvents.filter((x) => {
        const cat = getEventCategory(x.reason, x.kind);
        return cat === "UNAVAILABLE";
      }),
    [drawerDayEvents]
  );

  const drawerRecRulesInCell = useMemo(
    () => drawerUnavailInCell.filter((x) => x.kind === "recurring"),
    [drawerUnavailInCell]
  );

  const drawerOneOffUnavailInCell = useMemo(
    () => drawerUnavailInCell.filter((x) => x.kind === "oneoff"),
    [drawerUnavailInCell]
  );

  function findUnavailability(staffId: string, startISO: string, endISO: string) {
    const list = allEvents.filter((u) => u.staff_id === staffId && u.store_id === storeId);

    return list.find((u) => {
      const cat = getEventCategory(u.reason, u.kind);
      if (cat !== "UNAVAILABLE") return false;
      if (u.kind === "recurring" && u.isSkippedThisWeek) return false;
      return overlaps(startISO, endISO, u.start_at, u.end_at);
    });
  }

  function availabilityWarning(staffId: string, start: string, end: string) {
    const hit = findUnavailability(staffId, start, end);
    return hit ? unavailableLabel(hit.start_at, hit.end_at) : null;
  }
  async function saveShiftFromDrawer() {
    if (!drawerShiftId || !drawerOriginal || drawerLock.current) return;
    const target = drawerReassignStaffId || drawerStaffId;
    if (!target || !rosterShiftTimes(drawerEditDate, drawerStartTime, drawerEndTime)) {
      setMsg("Check the employee and shift times.");
      return;
    }
    drawerLock.current = true; setDrawerSaving(true); setMsg("");
    try {
      const body = await saveRosterShift({ shiftId: drawerShiftId, expected: {
        staff_id: drawerOriginal.staff_id, shift_start: drawerOriginal.shift_start, shift_end: drawerOriginal.shift_end,
      }, staffId: target, date: drawerEditDate, start: drawerStartTime, end: drawerEndTime }, "PATCH");
      setMsg(body.unchanged ? "No changes were made." : "Shift updated.");
      if (!body.unchanged) setNoticeRevision(n=>n+1);
      closeDrawer();
      await loadShiftCosts();
    } catch (err) { setMsg(err instanceof Error ? err.message : "Unable to update this shift."); }
    finally { drawerLock.current = false; setDrawerSaving(false); }
  }

  async function deleteShiftFromDrawer() {
    setMsg("");

    if (!drawerShiftId) {
      setMsg("❌ Missing shift id.");
      return;
    }

    const [currentReference, historicalReference] = await Promise.all([
      supabase.from("work_periods").select("id").eq("matched_shift_id", drawerShiftId).limit(1),
      supabase.from("work_period_versions").select("id").eq("matched_shift_id", drawerShiftId).limit(1),
    ]);

    if (currentReference.error || historicalReference.error) {
      setMsg("❌ Could not verify attendance history for this shift. Please try again before deleting it.");
      return;
    }

    if ((currentReference.data?.length ?? 0) > 0 || (historicalReference.data?.length ?? 0) > 0) {
      setMsg(
        "❌ This shift is already part of attendance history and can’t be deleted. Please correct the attendance record or change the shift status instead."
      );
      return;
    }

    const del = await supabase.from("shifts").delete().eq("id", drawerShiftId);

    if (del.error) {
      if (del.error.code === "23503") {
        setMsg(
          "❌ This shift is already part of attendance history and can’t be deleted. Please correct the attendance record or change the shift status instead."
        );
        return;
      }
      setMsg("❌ Delete failed: " + del.error.message);
      return;
    }

    setMsg("✅ Shift deleted.");
    rosterChanged();
    closeDrawer();
    await loadShiftCosts();
  }

  function resetAvailability(date: string) {
    setUnEditing(undefined);
    setServerAvailabilityConflicts(undefined);
    setRangePreview(undefined);
    setUnDraft({ kind: "oneoff", mode: "all", start: "10:30", end: "17:00", note: "", date, endDate: "" });
  }
  function editAvailabilityEvent(event: UnavailOccurrence) {
    if (drawerDirty && !confirm("Discard unsaved changes and open this unavailable record?")) return;
    setDrawerDirty(false);
    setServerAvailabilityConflicts(undefined);
    setRangePreview(undefined);
    setUnEditing(event);
    const dates = event.kind === "oneoff" ? storedAllDayDates(event.start_at, event.end_at) : null;
    const multiDay = dates && dates.date !== dates.endDate;
    setUnDraft({ kind: event.kind, mode: multiDay ? "range" : isAllDayWindow(event.start_at, event.end_at) ? "all" : "specific",
      start: fmtTime(event.start_at), end: fmtTime(event.end_at), note: event.reason ?? "",
      date: melbourneDate(Date.parse(event.start_at)), endDate: multiDay ? dates.endDate : "" });
  }
  async function saveAvailability() {
    if (drawerLock.current) return;
    const date = unDraft.date;
    if (!drawerStaffId || !draftBounds || (unDraft.mode === "range" && !checkedRange)) {
      setMsg("Choose an employee and a valid time range."); return;
    }
    if (unDraft.kind === "oneoff" && isLegacyLeave(unDraft.note)) {
      setMsg("The word “leave” is reserved for the separate Leave tab in these older records. Use a different note for unavailability.");
      return;
    }
    drawerLock.current = true; setDrawerSaving(true); setMsg("");
    try {
      const { data } = await supabase.auth.getSession();
      if (!data.session?.access_token) throw new Error("Please sign in again.");
      const previous = unEditing && (unEditing.kind === "recurring" ? {
        reason: unEditing.reason, start_time: unEditing.rule?.start_time, end_time: unEditing.rule?.end_time, day_of_week: unEditing.rule?.day_of_week,
      } : { reason: unEditing.reason, start_at: unEditing.start_at, end_at: unEditing.end_at });
      const res = await fetch("/api/manager/roster-availability", { method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session.access_token}` },
        body: JSON.stringify({ ...unDraft, date, staffId: drawerStaffId, id: unEditing?.id, previous,
          acknowledged: availabilityConflictKeys(previewAvailabilityConflicts) }) });
      const response = await res.json();
      if (res.status === 409 && Array.isArray(response.conflicts)) {
        setServerAvailabilityConflicts(response.conflicts);
        setMsg("Check the shifts below before saving.");
        return;
      }
      if (!res.ok) throw new Error(response.error ?? "Unable to save unavailability.");
      closeDrawer();
      const keepDate = unDraft.mode === "range" && date <= selectedDate && unDraft.endDate >= selectedDate;
      const refreshHere = keepDate || rosterWeekStart(date) === weekStart;
      if (!keepDate && (!refreshHere || (dayView && date !== selectedDate))) {
        setSelectedDate(date);
      }
      if (refreshHere) {
        await Promise.all([loadOneOffUnavailability(), loadRecurringRules(), loadRecurringOverrides()]);
      }
      const count = Number(response.conflictCount) || 0;
      const affected = count ? ` ${count} existing ${count === 1 ? "shift overlaps" : "shifts overlap"} this time; none were changed.` : "";
      setMsg("Unavailability saved." + affected);
    } catch (err) { setMsg(err instanceof Error ? err.message : "Unable to save unavailability."); }
    finally { drawerLock.current = false; setDrawerSaving(false); }
  }

  async function deleteOneOffEvent(id: number) {
    setMsg("");
    const del = await supabase.from("staff_unavailability").delete().eq("id", id);
    if (del.error) {
      setMsg("❌ Delete failed: " + del.error.message);
      return;
    }
    setMsg("✅ Removed.");
    await loadOneOffUnavailability();
  }

  async function deleteRecurringRule(ruleId: number) {
    setMsg("");
    const del = await supabase.from("staff_unavailability_recurring").delete().eq("id", ruleId);
    if (del.error) {
      setMsg("❌ Delete weekly rule failed: " + del.error.message);
      return;
    }
    setMsg("✅ Weekly unavailable rule removed.");
    await loadRecurringRules();
    await loadRecurringOverrides();
  }

  async function skipRecurringRuleThisWeek(ruleId: number) {
    setMsg("");

    const ins = await supabase.from("staff_unavailability_recurring_overrides").upsert(
      [{ rule_id: ruleId, week_start: weekStart, store_id: storeId }],
      { onConflict: "rule_id,week_start" }
    );

    if (ins.error) {
      setMsg("❌ Skip this week failed: " + ins.error.message);
      return;
    }

    setMsg("✅ Weekly rule skipped for this week.");
    await loadRecurringOverrides();
  }

  async function unskipRecurringRuleThisWeek(ruleId: number) {
    setMsg("");

    const del = await supabase
      .from("staff_unavailability_recurring_overrides")
      .delete()
      .eq("rule_id", ruleId)
      .eq("week_start", weekStart)
      .eq("store_id", storeId);

    if (del.error) {
      setMsg("❌ Unskip failed: " + del.error.message);
      return;
    }

    setMsg("✅ Weekly rule restored for this week.");
    await loadRecurringOverrides();
  }

  async function saveAddLeaveFromDrawer() {
    setMsg("");

    if (!drawerStaffId) {
      setMsg("❌ Missing staff.");
      return;
    }
    if (!drawerDayDate) {
      setMsg("❌ Missing day.");
      return;
    }
    if (!unStartTime || !unEndTime) {
      setMsg("❌ Please fill start/end time.");
      return;
    }

    if (!(await confirmStaffStillActive(drawerStaffId))) return;

    const startISO = buildISOFromDayAndTime(drawerDayDate, unStartTime);
    let endISO = buildISOFromDayAndTime(drawerDayDate, unEndTime);

    if (new Date(endISO).getTime() <= new Date(startISO).getTime()) {
      const end = new Date(endISO);
      end.setDate(end.getDate() + 1);
      endISO = end.toISOString();
    }

    const { data: userData } = await supabase.auth.getUser();
    const uid = userData.user?.id ?? null;

    const label = leaveType === "ANNUAL_LEAVE" ? "Annual Leave" : "Sick Leave";
    const finalReason = unReason.trim() ? `${label} | ${unReason.trim()}` : label;

    const ins = await supabase.from("staff_unavailability").insert(
      [
        {
          staff_id: drawerStaffId,
          store_id: storeId,
          start_at: startISO,
          end_at: endISO,
          reason: finalReason,
          created_by: uid,
        },
      ],
      { returning: "minimal" } as any
    );

    if (ins.error) {
      setMsg("❌ Add leave failed: " + ins.error.message);
      return;
    }

    setMsg(`✅ ${label} added.`);
    setUnReason("");
    setLeaveType("ANNUAL_LEAVE");
    closeDrawer();
    await loadOneOffUnavailability();
  }

  function exportWeekCSV() {
    const header = [
      "staff_name",
      "staff_id",
      "type",
      "date",
      "shift_start",
      "shift_end",
      "hours_worked",
      "applied_rate",
      "estimated_wage",
      "status",
      "covered_by",
      "cover_note",
    ].join(",");

    const shiftLines = countedRows.map((r) => {
      const coveredBy = r.covered_by_staff_id ? staffName(r.covered_by_staff_id) : "";
      const status = r.parent_shift_id ? "COVERING" : normalizeShiftStatus(r.shift_status);
      return [
        `"${staffName(r.staff_id).replace(/"/g, '""')}"`,
        r.staff_id,
        "SHIFT",
        toISODate(new Date(r.shift_start)),
        r.shift_start,
        r.shift_end,
        Number(r.hours_worked ?? 0).toFixed(2),
        Number(r.applied_rate ?? 0).toFixed(2),
        Number(r.estimated_wage ?? 0).toFixed(2),
        `"${status}"`,
        `"${String(coveredBy).replace(/"/g, '""')}"`,
        `"${String(r.cover_note ?? "").replace(/"/g, '""')}"`,
      ].join(",");
    });

    const leaveLines = paidLeaveEvents.map((e) => {
      const dateISO = toISODate(new Date(e.start_at));
      const hrs = hoursBetween(e.start_at, e.end_at);
      const rate = getRateForDate(e.staff_id, dateISO);
      const cat = getEventCategory(e.reason, e.kind);
      return [
        `"${staffName(e.staff_id).replace(/"/g, '""')}"`,
        e.staff_id,
        `"${cat}"`,
        dateISO,
        e.start_at,
        e.end_at,
        hrs.toFixed(2),
        rate.toFixed(2),
        (hrs * rate).toFixed(2),
        `"${cat}"`,
        `""`,
        `"${String(e.reason ?? "").replace(/"/g, '""')}"`,
      ].join(",");
    });

    downloadCSV(`roster_week_${storeId}_${weekStart}.csv`, [header, ...shiftLines, ...leaveLines].join("\n"));
  }

  if (access !== "allowed") return <main className={styles.shell}>
    <Head><title>Roster | WAK Staff App</title></Head>
    <h1>Roster</h1><p role="status">{access === "checking" ? "Checking access…" : "Manager or Owner access is required."}</p>
    <a href="/staff/home">Back Home</a>
  </main>;
  const weekDates = Array.from({ length: 7 }, (_, index) => shiftRosterDate(weekStart, index));
  const dayWindow = rosterBounds(selectedDate, selectedDate);
  const dayRows = coverageRows?.filter(row => Date.parse(row.shift_start) < Date.parse(dayWindow.endISO) &&
    Date.parse(row.shift_end) > Date.parse(dayWindow.startISO) &&
    !["CANCELLED", "DELETED"].includes(String(row.shift_status ?? "SCHEDULED").toUpperCase()))
    .sort((a, b) => Date.parse(a.shift_start) - Date.parse(b.shift_start) || a.id - b.id);
  const draftBounds = drawerTab !== "unavail" || !isRosterDate(unDraft.date) ? null
    : unDraft.mode === "range" ? availabilityRange(unDraft.date, unDraft.endDate)
    : unDraft.mode === "all" || (unDraft.start && unDraft.end && unDraft.start !== unDraft.end)
      ? availabilityTimes(unDraft.date, unDraft.mode, unDraft.start, unDraft.end) : null;
  const currentRangePreview = rangeKey && rangePreview?.key === rangeKey ? rangePreview : undefined;
  const checkedRange = currentRangePreview && "conflicts" in currentRangePreview ? currentRangePreview.conflicts : null;
  const previewAvailabilityConflicts = serverAvailabilityConflicts ?? (unDraft.mode === "range" ? checkedRange ?? []
    : draftBounds && !unEditing?.isSkippedThisWeek
      ? availabilityConflicts(effectiveWork, drawerStaffId, draftBounds.startISO, draftBounds.endISO) : []);
  const occurrenceLabel = unDraft.kind === "recurring" ? " on this date. Other weeks may differ." : "";
  const busy = copyLoading || ratesLoading || pubLoading;
  return (
    <div className={`${styles.shell} ${styles.rosterPage} ${dayView ? styles.desktopDay : styles.mobileWeekView}`}>
      <Head><title>Roster | WAK Staff App</title></Head>
      {drawerOpen && (
        <div
          onClick={discardDrawer}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0,0,0,0.25)",
            zIndex: 999,
          }}
        />
      )}

      <div
        className={styles.drawer}
        hidden={!drawerOpen}
        role="dialog"
        aria-modal={drawerOpen || undefined}
        aria-label="Manage Roster"
        onChangeCapture={() => { setDrawerDirty(true); setServerAvailabilityConflicts(undefined); }}
        style={{
          position: "fixed",
          top: 0,
          right: 0,
          height: "100dvh",
          width: 400,
          background: "#fff",
          borderLeft: `1px solid ${BORDER}`,
          boxShadow: "-8px 0 20px rgba(0,0,0,0.08)",
          transform: drawerOpen ? "translateX(0)" : "translateX(105%)",
          transition: "transform 160ms ease",
          zIndex: 1000,
          padding: 16,
          overflowY: "auto",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
          <div style={{ fontWeight: 900, color: TEXT }}>{drawerMode === "edit" ? "Edit Shift" : "Manage Roster"} · {dayLabels[drawerDayIdx]}</div>
          <button
            aria-label="Close Editor"
            disabled={drawerSaving}
            onClick={discardDrawer}
            style={{
              border: `1px solid ${BORDER}`,
              background: "#fff",
              borderRadius: 10,
              padding: "8px 10px",
              cursor: "pointer",
            }}
          >
            ✕
          </button>
        </div>

        <div
          style={{
            fontSize: 13,
            color: MUTED,
            marginBottom: 12,
            padding: 12,
            border: `1px solid ${BORDER}`,
            borderRadius: 12,
            background: "#F9FAFB",
          }}
        >
          <div>
            <b>Staff:</b> {drawerStaffId ? staffName(drawerStaffId) : "—"}{" "}
            {drawerStaffId && !drawerStaffActive ? (
              <span style={{ color: "#991B1B", fontSize: 11, fontWeight: 900 }}>INACTIVE</span>
            ) : null}
          </div>
          <div>
            <b>Date:</b> {drawerTab === "unavail" ? (isRosterDate(unDraft.date) ? rosterDateLabel(unDraft.date) : "—")
              : drawerMode === "edit" ? rosterDateLabel(drawerEditDate) : rosterDateLabel(shiftRosterDate(weekStart, drawerDayIdx))}
          </div>
          {drawerDayDate && holidayMap[toISODate(drawerDayDate)] ? (
            <div style={{ marginTop: 6, color: HOLIDAY_TEXT, fontWeight: 800 }}>
              Public Holiday — {holidayMap[toISODate(drawerDayDate)]}
            </div>
          ) : null}
        </div>

        {drawerStaffId && !drawerStaffActive ? (
          <div
            style={{
              marginBottom: 14,
              padding: "10px 12px",
              border: "1px solid #FCA5A5",
              borderRadius: 10,
              background: "#FEF2F2",
              color: "#991B1B",
              fontSize: 12,
              fontWeight: 700,
            }}
          >
            Existing records can be managed, but new shifts, availability, and leave cannot be created for an inactive employee.
          </div>
        ) : null}

        <div style={{ display: "flex", gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
          <button
            onClick={() => setDrawerTab("shift")}
            style={{
              fontWeight: 800,
              padding: "10px 12px",
              borderRadius: 10,
              border: `1px solid ${BORDER}`,
              background: drawerTab === "shift" ? "#F3F4F6" : "#fff",
              cursor: "pointer",
            }}
          >
            Shift
          </button>

          <button
            onClick={() => setDrawerTab("unavail")}
            style={{
              fontWeight: 800,
              padding: "10px 12px",
              borderRadius: 10,
              border: `1px solid ${BORDER}`,
              background: drawerTab === "unavail" ? "#F3F4F6" : "#fff",
              cursor: "pointer",
            }}
          >
            Unavailable
          </button>

          <button
            onClick={() => setDrawerTab("leave")}
            style={{
              fontWeight: 800,
              padding: "10px 12px",
              borderRadius: 10,
              border: `1px solid ${BORDER}`,
              background: drawerTab === "leave" ? "#F3F4F6" : "#fff",
              cursor: "pointer",
            }}
          >
            Leave
          </button>
        </div>

        {drawerOpen && msg && <p role="status">{msg}</p>}
        {drawerTab === "shift" && drawerMode === "add" ? (
          <button type="button" className={styles.primary} onClick={() => {
            if (drawerDayDate && discardDrawer()) setCreateAt({ date: toISODate(drawerDayDate), staffId: drawerStaffId });
          }}>Add Shift</button>
        ) : null}
        {drawerTab === "shift" && drawerMode === "edit" ? (
          <div>
            <div style={{ fontSize: 12, color: MUTED, marginBottom: 8 }}>
              Shift time
            </div>

            {drawerMode === "edit" ? (
              <div style={{ marginBottom: 10 }}>
                <div style={{ fontSize: 12, marginBottom: 4, color: MUTED }}>Employee</div>
                <select
                  aria-label="Assigned Employee"
                  value={drawerReassignStaffId}
                  onChange={(e) => setDrawerReassignStaffId(e.target.value)}
                  style={inputStyle("100%")}
                >
                  {!drawerStaffActive ? (
                    <option value={drawerStaffId}>{staffName(drawerStaffId)} (INACTIVE)</option>
                  ) : null}
                  {activeProfiles.map((profile) => (
                    <option key={profile.id} value={profile.id}>
                      {staffName(profile.id)}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            <ShiftPresets disabled={drawerSaving}
              selected={drawerCustom ? "custom" : shiftsPresets.find(preset => preset.start === drawerStartTime && preset.end === drawerEndTime)?.label ?? "custom"}
              onSelect={label => {
                setDrawerDirty(true);
                const preset = shiftsPresets.find(item => item.label === label);
                setDrawerCustom(!preset);
                if (preset) { setDrawerStartTime(preset.start); setDrawerEndTime(preset.end); }
              }} />
            {drawerCustom && <div className={styles.controls} style={{ margin: "10px 0" }}>
              <label>Start time <input type="time" aria-label="Shift Start" value={drawerStartTime}
                disabled={drawerSaving} onChange={event => setDrawerStartTime(event.target.value)} /></label>
              <label>End time <input type="time" aria-label="Shift End" value={drawerEndTime}
                disabled={drawerSaving} onChange={event => setDrawerEndTime(event.target.value)} /></label>
            </div>}
            <p className={styles.dateLabel}>{drawerStartTime}–{drawerEndTime}{drawerEndTime < drawerStartTime ? " (next day)" : ""}</p>
            {(() => {
              const times = rosterShiftTimes(drawerEditDate, drawerStartTime, drawerEndTime);
              const warning = times ? availabilityWarning(drawerReassignStaffId || drawerStaffId, times.startISO, times.endISO) : null;
              return warning ? <p role="status">{warning}. Saving requires confirmation.</p> : null;
            })()}
            <div style={{ display: "flex", gap: 8 }}>
              <div style={{ flex: 1 }}>
                {actionButton(drawerSaving ? "Saving…" : "Save Shift", saveShiftFromDrawer, {
                  primary: true,
                  disabled: drawerSaving,
                })}
              </div>
              <details><summary>More Actions</summary>
                {coverageRows?.find(row => row.id === drawerShiftId && !row.parent_shift_id &&
                  ["SCHEDULED", "COVERED"].includes(row.shift_status ?? "SCHEDULED")) && actionButton("Arrange Cover", () => {
                    const row = coverageRows?.find(row => row.id === drawerShiftId);
                    if (row && discardDrawer()) setCoverAt(row);
                  })}
                {actionButton("Delete Shift", () => {
                  if (window.confirm("Delete this roster shift?")) void deleteShiftFromDrawer();
                }, { danger: true, disabled: drawerSaving })}
              </details>
            </div>
          </div>
        ) : null}

        {drawerTab === "unavail" && <section>
          <h3>{unEditing ? "Edit Unavailability" : "Add Unavailability"}</h3>
          {!unEditing ? <label>Employee <select value={drawerStaffId} aria-label="Availability Employee"
            disabled={drawerSaving} onChange={event => setDrawerStaffId(event.target.value)} style={inputStyle("100%")}>
            <option value="">Select employee</option>
            {activeProfiles.map(person => <option key={person.id} value={person.id}>{staffName(person.id)}</option>)}
            {drawerStaffId && !drawerStaffActive && <option value={drawerStaffId}>{staffName(drawerStaffId)} (inactive)</option>}
          </select></label> : <p>{staffName(drawerStaffId)}</p>}
          {(!unEditing || unDraft.mode === "range") && <label>{unDraft.mode === "range" ? "Start date" : "Unavailable date"}
            <input type="date" value={unDraft.date}
            disabled={drawerSaving}
            onChange={event => {
              const date = event.target.value;
              if (isRosterDate(date)) setDrawerDayIdx((rosterWeekday(date) + 3) % 7);
              setUnDraft(value => ({ ...value, date }));
            }} style={inputStyle("100%")} /></label>}
          {unEditing && unDraft.date !== shiftRosterDate(weekStart, drawerDayIdx) &&
            <p className={styles.dateLabel}>Period starts {rosterDateLabel(unDraft.date)}</p>}
          <fieldset disabled={drawerSaving}>
            <legend>Unavailable period</legend>
            <label><input type="radio" name="unavailable-mode" checked={unDraft.mode === "all"}
              onChange={() => setUnDraft(value => ({ ...value, mode: "all" }))} /> All day</label>{" "}
            <label><input type="radio" name="unavailable-mode" checked={unDraft.mode === "specific"}
              onChange={() => setUnDraft(value => ({ ...value, mode: "specific" }))} /> Specific times</label>
            {unEditing?.kind !== "recurring" && <>{" "}<label><input type="radio" name="unavailable-mode"
              checked={unDraft.mode === "range"} onChange={() => setUnDraft(value => ({ ...value, mode: "range", kind: "oneoff" }))} /> Date Range</label></>}
            {unDraft.mode === "range" && <>
              <p><label>End date <input type="date" min={unDraft.date} value={unDraft.endDate} style={inputStyle("100%")}
                onChange={event => setUnDraft(value => ({ ...value, endDate: event.target.value }))} /></label></p>
              <p>Unavailable all day, including both dates (Melbourne). This is not paid leave.</p>
              {unDraft.endDate && !draftBounds && <p role="alert">
                Choose an end date on or after the start date, up to {MAX_AVAILABILITY_RANGE_DAYS} days in total.
              </p>}
            </>}
            {unDraft.mode === "specific" && <>
              <div className={styles.controls}>
                <label>From <input aria-label="Unavailable From" type="time" value={unDraft.start}
                  onChange={event => setUnDraft(value => ({ ...value, start: event.target.value }))} /></label>
                <label>Until <input aria-label="Unavailable Until" type="time" value={unDraft.end}
                  onChange={event => setUnDraft(value => ({ ...value, end: event.target.value }))} /></label>
              </div>
              <p>Other hours remain available. An earlier end time means the next day.</p>
              {unDraft.start && unDraft.end && !draftBounds && <p role="alert">Enter a valid range with different start and end times (Melbourne).</p>}
            </>}
          </fieldset>
          {unDraft.mode !== "range" && <p><label>Repeats <select style={inputStyle("100%")} value={unDraft.kind} disabled={!!unEditing || drawerSaving}
            onChange={event => setUnDraft(value => ({ ...value, kind: event.target.value === "recurring" ? "recurring" : "oneoff" }))}>
            <option value="oneoff">This date only</option><option value="recurring">Every week</option>
          </select></label></p>}
          <p><label>Optional note <input value={unDraft.note} maxLength={500} disabled={drawerSaving} style={inputStyle("100%")}
            onChange={event => setUnDraft(value => ({ ...value, note: event.target.value }))} /></label></p>
          {draftBounds && drawerStaffId && <div role="status" className={previewAvailabilityConflicts.length ? styles.availabilityAlert : undefined}>
            {previewAvailabilityConflicts.length > 0 ? <><strong>{unDraft.mode === "range" ? "Roster conflicts in this date range" : `Overlaps an existing roster shift${occurrenceLabel || "."}`}</strong>
              <ul>{previewAvailabilityConflicts.map(({ shiftId, start, end }) => <li key={`${shiftId}:${start}`}>
                {rosterDateLabel(melbourneDate(start))} · {melbourneTime(start)}–{melbourneTime(end)}
                {melbourneDate(start) !== melbourneDate(end) ? ` (${rosterDateLabel(melbourneDate(end))})` : ""}
              </li>)}</ul>
              <small>Saving records unavailability only. Review or arrange cover for the shift separately.</small></>
              : unDraft.mode === "range" ? currentRangePreview && "error" in currentRangePreview
                ? <><small>{currentRangePreview.error}</small>{" "}
                  <button type="button" onClick={() => retryRangePreview(value => value + 1)}>Retry Check</button></>
                : <small>{checkedRange ? "No roster conflicts in this date range." : "Checking roster across the date range…"}</small>
              : <small>{unEditing?.isSkippedThisWeek ? "This weekly rule is skipped on the selected date."
                : unDraft.kind === "recurring" ? "Conflict checks apply to the selected date. Other weeks may differ."
                : "The roster is checked again on save."}</small>}
          </div>}
          {actionButton(drawerSaving ? "Saving…" : previewAvailabilityConflicts.length ? "Save Despite Conflict" : "Save Unavailability", saveAvailability, {
            primary: true, disabled: !drawerStaffId || !draftBounds || drawerSaving || (!drawerStaffActive && !unEditing) ||
              (unDraft.mode === "range" && !checkedRange),
          })}
          {unEditing && actionButton("New Unavailability", () => {
            if (!drawerDirty || confirm("Discard unsaved changes and add a new unavailable record?")) {
              resetAvailability(shiftRosterDate(weekStart, drawerDayIdx)); setDrawerDirty(false);
            }
          }, { disabled: drawerSaving })}
          <h3>Existing Unavailability</h3>
          {[...drawerOneOffUnavailInCell, ...drawerRecRulesInCell].map(event => <article className={styles.workCard} key={event.kind + event.id}>
            <strong>{unavailableLabel(event.start_at, event.end_at)}</strong>
            <small>{event.kind === "recurring" ? "Weekly" : "One-off"}{event.isSkippedThisWeek ? " · Skipped this week" : ""}</small>
            {event.reason && <p>{event.reason}</p>}
            <div className={styles.controls}>
              <button type="button" disabled={drawerSaving} onClick={() => editAvailabilityEvent(event)}>Edit</button>
              {event.kind === "recurring" && <button type="button" disabled={drawerSaving} onClick={() => {
                if (event.isSkippedThisWeek) void unskipRecurringRuleThisWeek(event.id);
                else void skipRecurringRuleThisWeek(event.id);
              }}>{event.isSkippedThisWeek ? "Restore This Week" : "Skip This Week"}</button>}
              <button type="button" disabled={drawerSaving} onClick={() => {
                if (!confirm("Remove this unavailable record?")) return;
                if (event.kind === "recurring") void deleteRecurringRule(event.id);
                else void deleteOneOffEvent(event.id);
              }}>Remove</button>
            </div>
          </article>)}
          {!drawerUnavailInCell.length && <p>No unavailable periods for this employee and date.</p>}
        </section>}

        {drawerTab === "leave" ? (
          <div>
            <div
              style={{
                marginBottom: 14,
                padding: 12,
                border: `1px solid ${BORDER}`,
                borderRadius: 12,
                background: "#FAFAFA",
              }}
            >
              <div style={{ fontWeight: 900, marginBottom: 6, color: TEXT }}>This day — Leave</div>

              {drawerLeavesInCell.length > 0 ? (
                <div style={{ fontSize: 12, color: MUTED }}>
                  {drawerLeavesInCell.map((u) => {
                    const cat = getEventCategory(u.reason, u.kind);
                    const title =
                      cat === "ANNUAL_LEAVE"
                        ? "Annual Leave"
                        : cat === "SICK_LEAVE"
                        ? "Sick Leave"
                        : "Leave";

                    return (
                      <div
                        key={`leave-${u.kind}-${u.id}`}
                        style={{
                          marginTop: 8,
                          padding: 10,
                          border: `1px solid ${LEAVE_BORDER}`,
                          borderRadius: 10,
                          background: LEAVE_BG,
                        }}
                      >
                        <div style={{ fontWeight: 800, color: LEAVE_TEXT }}>
                          {fmtTime(u.start_at)}–{fmtTime(u.end_at)}
                        </div>
                        <div style={{ color: MUTED, marginTop: 4 }}>
                          {title} | {hoursBetween(u.start_at, u.end_at).toFixed(2)}h
                        </div>
                        <div style={{ color: MUTED, marginTop: 4 }}>{u.reason || "No reason"}</div>
                        {u.kind === "oneoff" ? (
                          <div style={{ marginTop: 8 }}>
                            {actionButton("Delete leave", () => deleteOneOffEvent(u.id), {
                              danger: true,
                            })}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div style={{ fontSize: 12, color: "#999", marginBottom: 10 }}>No leave shown here.</div>
              )}
            </div>

            <div
              style={{
                padding: 12,
                border: `1px solid ${BORDER}`,
                borderRadius: 12,
                background: "#fff",
              }}
            >
              <div style={{ fontWeight: 900, marginBottom: 8, color: TEXT }}>Add Leave (One-off)</div>

              <div style={{ marginBottom: 8 }}>
                <div style={{ fontSize: 12, marginBottom: 4, color: MUTED }}>Leave Type</div>
                <select
                  value={leaveType}
                  onChange={(e) => setLeaveType(e.target.value as "ANNUAL_LEAVE" | "SICK_LEAVE")}
                  style={inputStyle("100%")}
                >
                  <option value="ANNUAL_LEAVE">Annual Leave</option>
                  <option value="SICK_LEAVE">Sick Leave</option>
                </select>
              </div>

              <div style={{ marginBottom: 8 }}>
                <div style={{ fontSize: 12, marginBottom: 4, color: MUTED }}>Start (24h)</div>
                <input
                  type="time"
                  value={unStartTime}
                  onChange={(e) => setUnStartTime(e.target.value)}
                  style={inputStyle("100%")}
                />
              </div>

              <div style={{ marginBottom: 8 }}>
                <div style={{ fontSize: 12, marginBottom: 4, color: MUTED }}>End (24h)</div>
                <input
                  type="time"
                  value={unEndTime}
                  onChange={(e) => setUnEndTime(e.target.value)}
                  style={inputStyle("100%")}
                />
              </div>

              <div style={{ marginBottom: 10 }}>
                <div style={{ fontSize: 12, marginBottom: 4, color: MUTED }}>Note (optional)</div>
                <input
                  value={unReason}
                  onChange={(e) => setUnReason(e.target.value)}
                  placeholder="Optional note"
                  style={inputStyle("100%")}
                />
              </div>

              {actionButton("Save Leave", saveAddLeaveFromDrawer, {
                primary: true,
                disabled: !drawerStaffActive,
              })}
            </div>
          </div>
        ) : null}
      </div>

      {createAt && <CreateRosterShift date={createAt.date} initialStaff={createAt.staffId}
        staff={activeProfiles.map(p => ({ id: p.id, name: staffName(p.id) }))}
        unavailable={availabilityWarning}
        onClose={() => setCreateAt(null)} onSaved={async message => { setNoticeRevision(n=>n+1); setMsg(message); await loadShiftCosts(); }} />}
      {coverAt && <CreateRosterShift date={melbourneDate(Date.parse(coverAt.shift_start))}
        staff={activeProfiles.filter(p => p.id !== coverAt.staff_id).map(p => ({ id: p.id, name: staffName(p.id) }))}
        cover={{ id: coverAt.id, staffName: staffName(coverAt.staff_id), start: fmtTime(coverAt.shift_start), end: fmtTime(coverAt.shift_end) }}
        unavailable={availabilityWarning}
        onClose={() => setCoverAt(null)} onSaved={async message => { setNoticeRevision(n=>n+1); setMsg(message); await loadShiftCosts(); }} />}
      <div style={{ maxWidth: 1480, margin: "0 auto" }}>
        <header className={styles.panel}>
          <div className={styles.dayHead}>
            <h1 style={{ margin: 0 }}>Roster</h1>
            <a href="/staff/home" onClick={event => {
              if ((!drawerOpen || discardDrawer()) && discardStaffing()) leaving.current = true;
              else event.preventDefault();
            }}>← Back Home</a>
          </div>
          <div className={styles.controls} aria-label="Roster View">
            <button type="button" aria-pressed={dayView} onClick={() => { if (discardStaffing()) setView("day"); }}>Day</button>
            <button type="button" aria-pressed={!dayView} onClick={() => { if (discardStaffing()) setView("week"); }}>Week</button>
          </div>
          <div style={{ margin: "12px 0" }}><RosterDateNav date={dayView ? selectedDate : weekStart}
            end={dayView ? selectedDate : shiftRosterDate(weekStart, 6)} dayView={dayView} disabled={busy}
            onShift={days => selectRosterDate(shiftRosterDate(selectedDate, days))}
            onPick={selectRosterDate} onToday={() => selectRosterDate(melbourneDate())} /></div>
          <div className={styles.controls}>
            <button type="button" className={styles.primary} disabled={busy} onClick={() => setCreateAt({ date: selectedDate })}>Add Shift</button>
            {subtleButton("Add Unavailability", () => openDrawerForUnavailable("", weekDates.indexOf(selectedDate)), { disabled: busy })}
            {badge(isPublished ? "PUBLISHED" : "DRAFT", isPublished ? "green" : "yellow")}
            {!isPublished && actionButton("Publish Week", publishWeek, { disabled: busy })}
          </div>
          {isPublished && <RosterReceipts key={weekStart} week={weekStart} staffName={staffName} revision={noticeRevision}/>}
          <details style={{ marginTop: 10 }}>
            <summary>More</summary>
            <div className={styles.controls} style={{ marginTop: 8 }}>
              {subtleButton("Copy Previous Week", handleCopyFromPreviousWeek, { disabled: busy })}
              {subtleButton("Update Rates", async () => {
                if (confirm("Apply the latest pay rates to all shifts in this week?")) await applyLatestRatesForWeek();
              }, { disabled: busy })}
              {subtleButton("Export CSV", exportWeekCSV, { disabled: busy })}
              {subtleButton("Refresh", () => { if (discardStaffing()) void Promise.all([loadAll(), reloadStaffing()]); }, { disabled: busy })}
              {isPublished && subtleButton("Unpublish Week", unpublishWeek, { disabled: busy })}
            </div>
            {staffingRows && <RosterStaffingEditor key={`${selectedDate}:${staffingRevision}`}
              changes={staffingRows} activeDate={selectedDate} onSaved={setStaffingRows} onDirty={setStaffingDirty}
              onRefresh={() => { setStaffingRevision(value => value + 1); setStaffingDirty(false); void reloadStaffing(); }} />}
            {!staffingRows && <p role="status">Staffing Requirements: {staffingError || "Loading…"}</p>}
          </details>
        </header>

        {msg && <p className={styles.panel} role="status">{msg}</p>}
        <section className={styles.dayOnly} aria-label="Daily Roster">
          <div className={styles.panel}>
            <div className={styles.weekStrip} aria-label="Weekly Coverage">
              {weekDates.map(date => {
                const periods = coverageRows ? staffingCoverage(date, coverageRows, staffingTarget(date)) : [];
                const short = periods.some(period => period.needed !== null && period.min < period.needed);
                const excess = periods.some(period => period.needed !== null && period.max > period.needed);
                const status = !coverageRows || !staffingRows ? "—" : short && excess ? "Mixed" : short ? "Short" : excess ? "Over" : periods.some(period => period.needed === null) ? "Not set" : "Covered";
                return <button type="button" key={date} aria-pressed={selectedDate === date} disabled={busy}
                  aria-label={`${rosterDateLabel(date)} · ${status}`} onClick={() => selectRosterDate(date)}>
                  <strong>{rosterWeekdayLabel(date)}</strong><small>{Number(date.slice(-2))}</small>
                  <span data-tone={short ? "short" : excess ? "excess" : "enough"}>{status}</span>
                </button>;
              })}
            </div>
          </div>
          <div className={styles.panel}>
            <h2>Day and Night Coverage</h2>
            {coverageRows ? <CoverageSummary date={selectedDate} rows={coverageRows} target={staffingTarget(selectedDate)} />
              : <p role="status">{coverageRows === null ? "Roster is unavailable." : "Loading roster…"}</p>}
            {coverageRows && <div className={styles.rosterInlineSummary} aria-label="Daily payroll">
              {Number(dailyActualPayrollTotals[weekDates.indexOf(selectedDate)]?.hours ?? 0).toFixed(2)}h · {fmtMoney(dailyActualPayrollTotals[weekDates.indexOf(selectedDate)]?.pay ?? 0)} actual payroll
            </div>}

            {dayRows?.length ? <ul className={styles.shiftList}>
              {dayRows.map(row => {
                const status = row.shift_status === "COVERED" ? "Covered shift" : row.parent_shift_id ? "Cover shift" :
                  row.shift_status === "ABSENT" ? "Absent" : row.shift_status === "SICK" ? "Sick" : null;
                const startDay = melbourneDate(Date.parse(row.shift_start)), endDay = melbourneDate(Date.parse(row.shift_end));
                return <li className={styles.shiftCard} key={row.id}>
                  <div><strong>{staffName(row.staff_id)}</strong>
                    <span>{startDay < selectedDate ? "Previous day " : ""}{fmtTime(row.shift_start)}–{fmtTime(row.shift_end)}{endDay > startDay ? " (overnight)" : ""}</span>
                    {status && <small>{status}</small>}
                    {availabilityAlerts.has(row.id) && <small className={styles.availabilityFlag}>Unavailability conflict</small>}
                  </div>
                  <details><summary aria-label={`Shift actions: ${staffName(row.staff_id)}`}>⋯</summary>
                    <div className={styles.controls}><button type="button" onClick={() => {
                      openDrawerForEditShift({ ...row, shift_id: row.id });
                    }}>Edit</button>
                    {!row.parent_shift_id && ["SCHEDULED", "COVERED"].includes(row.shift_status ?? "SCHEDULED") &&
                      <button type="button" onClick={() => setCoverAt(row)}>Arrange Cover</button>}
                    <a href={`/manager/clock-adjustment?date=${startDay}#shift-${row.id}`}>View Attendance</a></div>
                  </details>
                </li>;
              })}
            </ul> : coverageRows ? <p>No shifts for this date.</p> : null}
          </div>
          <section className={styles.panel} aria-label="Daily unavailability">
            <div className={styles.dayHead}><h2>Unavailability</h2>
            </div>
            {Object.entries(eventGrid).flatMap(([staffId, days]) => (days[(rosterWeekday(selectedDate) + 3) % 7] ?? [])
              .filter(event => getEventCategory(event.reason, event.kind) === "UNAVAILABLE")
              .map(event => <article className={styles.workCard} key={event.kind + event.id}>
                <strong>{staffName(staffId)} · {unavailableLabel(event.start_at, event.end_at)}</strong>
                <small>{event.isSkippedThisWeek ? "Skipped this week" : event.kind === "recurring" ? "Weekly" : "One-off"}</small>
                {event.reason && <span>{event.reason}</span>}
                <button type="button" onClick={() => {
                  openDrawerForUnavailable(staffId, (rosterWeekday(selectedDate) + 3) % 7);
                  editAvailabilityEvent(event);
                }}>Edit Unavailability</button>
              </article>))}
          </section>
        </section>
        {!dayView && <section className={styles.mobileWeekOnly} aria-label="Weekly Roster">
          {weekDates.map((date, i) => <article className={styles.panel} key={date}>
            <div className={styles.dayHead}><strong>{rosterDateLabel(date)}</strong>
              <button type="button" onClick={() => {
                if (!discardStaffing()) return;
                setSelectedDate(date); setView("day");
              }}>Open Day</button></div>
            {coverageRows && <CoverageSummary date={date} rows={coverageRows} target={staffingTarget(date)} />}
            {coverageRows && <div className={styles.rosterInlineSummary} aria-label="Daily payroll">
              {Number(dailyActualPayrollTotals[i]?.hours ?? 0).toFixed(2)}h · {fmtMoney(dailyActualPayrollTotals[i]?.pay ?? 0)} actual payroll
            </div>}
          </article>)}
        </section>}

        <section className={styles.panel} aria-label="Weekly payroll overview">
          <div className={styles.rosterPayrollSummary}><h2>Week payroll</h2>
            <span><strong>{weekActualPayrollHours.toFixed(2)}h</strong> · <strong>{fmtMoney(weekActualPayrollPay)}</strong> actual payroll</span></div>
          {manualPayroll?.rows === null && <p>Manual work is unavailable. Payroll totals may be incomplete.</p>}
          <details className={styles.rosterSalesDetails}>
          <summary>Sales &amp; labour details</summary>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginTop: 12 }}>
            {statCard("Week net sales", weekTotalNetSales > 0 ? fmtMoney(weekTotalNetSales) : "No data", WAK_BLUE)}
            {statCard("Actual Labour / Net Sales",
              weekActualLabourNetPct !== null ? fmtPercent(weekActualLabourNetPct) : "—", labourPctColor(weekActualLabourNetPct))}
          </div>
          <ul className={styles.rosterSalesList} aria-label="Daily payroll and sales">
            {weekDates.map((date, i) => {
              const sales = getSalesForDay(date);
              const actual = dailyActualPayrollTotals[i];
              const ratio = sales.value > 0 ? (Number(actual?.pay ?? 0) / sales.value) * 100 : null;
              return <li key={date}><strong>{rosterDateLabel(date)}</strong>
                <span>{Number(actual?.hours ?? 0).toFixed(2)}h · {fmtMoney(actual?.pay ?? 0)} actual payroll</span>
                <span>{sales.source === "ESTIMATE" ? "Est. net sales" : "Net sales"}: {sales.value > 0 ? fmtMoney(sales.value) : "No data"}</span>
                <span style={{ color: labourPctColor(ratio) }}>{sales.source === "ESTIMATE" ? "Est. labour" : "Labour"}: {ratio === null ? "—" : fmtPercent(ratio)}</span>
              </li>;
            })}
          </ul>
          </details>
        </section>
        <div className={styles.weekOnly}>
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
          <div style={{ marginBottom: 12 }}>
            <h2 style={{ margin: 0, fontSize: 22, color: TEXT }}>Weekly Roster Board</h2>
            <div style={{ marginTop: 6, fontSize: 13, color: MUTED }}>
              Click empty space to add shift, click a shift card to edit, click leave or unavailable blocks to manage them.
            </div>
          </div>

          <div
            style={{
              overflowX: "auto",
              overflowY: "auto",
              maxHeight: "72vh",
              border: `1px solid ${BORDER}`,
              borderRadius: 14,
            }}
          >
            <table
              style={{
                borderCollapse: "separate",
                borderSpacing: 0,
                minWidth: 900,
                width: "100%",
              }}
            >
              <thead>
                <tr>
                  <th
                    style={{
                      borderBottom: `1px solid ${BORDER}`,
                      borderRight: `1px solid ${BORDER}`,
                      position: "sticky",
                      top: 0,
                      left: 0,
                      zIndex: 4,
                      background: "#FAFAFA",
                      minWidth: 50,
                      width: 80,
                      maxWidth: 80,
                      padding: "14px 10px",
                      textAlign: "left",
                      color: TEXT,
                    }}
                  >
                    NAME
                  </th>

                  {dayLabels.map((d, i) => {
                    const dayISO = toISODate(dayDates[i]);
                    const isToday = dayISO === todayISO;
                    const holidayLabel = holidayMap[dayISO] ?? null;

                    return (
                      <th
                        key={`${d}-${i}`}
                        style={{
                          borderBottom: `1px solid ${BORDER}`,
                          borderRight: `1px solid ${BORDER}`,
                          position: "sticky",
                          top: 0,
                          zIndex: 3,
                          background: holidayLabel ? "#FFF9E8" : "#FAFAFA",
                          minWidth: 120,
                          width: 120,
                          padding: "12px 10px",
                          textAlign: "left",
                          verticalAlign: "top",
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                            gap: 8,
                            flexWrap: "wrap",
                          }}
                        >
                          <div style={{ fontWeight: 800, color: TEXT }}>{d}</div>
                          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                            {isToday ? badge("TODAY", "blue") : null}
                            {holidayLabel ? badge("PUBLIC HOLIDAY", "yellow") : null}
                          </div>
                        </div>

                        <div style={{ fontSize: 12, color: MUTED, marginTop: 2 }}>{fmtHeaderDate(dayDates[i])}</div>
                        <div style={{ margin: "6px 0" }}>
                          {coverageRows ? <CoverageSummary compact date={dayISO} rows={coverageRows} target={staffingTarget(dayISO)} /> : null}
                        </div>
                        {subtleButton("Add Shift", () => setCreateAt({ date: dayISO }), { disabled: busy })}

                        {holidayLabel ? (
                          <div style={{ fontSize: 12, color: HOLIDAY_TEXT, marginTop: 4, fontWeight: 700 }}>
                            {holidayLabel}
                          </div>
                        ) : null}

                        <div className={styles.rosterInlineSummary} aria-label="Daily payroll">
                          {Number(dailyActualPayrollTotals[i]?.hours ?? 0).toFixed(2)}h · {fmtMoney(dailyActualPayrollTotals[i]?.pay ?? 0)} payroll
                        </div>
                      </th>
                    );
                  })}

                  <th
                    style={{
                      borderBottom: `1px solid ${BORDER}`,
                      position: "sticky",
                      top: 0,
                      right: 0,
                      zIndex: 4,
                      background: "#FAFAFA",
                      minWidth: 100,
                      width: 100,
                      padding: "12px 10px",
                      textAlign: "left",
                      verticalAlign: "top",
                    }}
                  >
                    <div style={{ fontWeight: 800, color: TEXT }}>WEEKLY SUMMARY</div>
                    <div style={{ fontSize: 12, color: MUTED, marginTop: 4 }}>Total Hours / Wage</div>
                  </th>
                </tr>
              </thead>

              <tbody>
                {staffIds.map((sid) => (
                  <tr key={sid}>
                    <td
                      style={{
                        position: "sticky",
                        left: 0,
                        zIndex: 2,
                        background: "#fff",
                        borderRight: `1px solid ${BORDER}`,
                        borderBottom: `1px solid ${BORDER}`,
                        padding: "14px 10px",
                        verticalAlign: "top",
                      }}
                    >
                      <div style={{ fontWeight: 900, color: TEXT }}>{staffName(sid)}</div>
                      {!isStaffActive(sid) ? (
                        <div
                          style={{
                            display: "inline-block",
                            marginTop: 6,
                            padding: "3px 7px",
                            borderRadius: 999,
                            background: "#FEE2E2",
                            color: "#991B1B",
                            fontSize: 10,
                            fontWeight: 900,
                            letterSpacing: 0.4,
                          }}
                        >
                          INACTIVE
                        </div>
                      ) : null}
                    </td>

                    {Array.from({ length: 7 }, (_, dayIdx) => {
                      const dayRows = grid[sid]?.[dayIdx] ?? [];
                      const dayEvents = eventGrid[sid]?.[dayIdx] ?? [];
                      const holidayLabel = holidayMap[toISODate(dayDates[dayIdx])] ?? null;

                      const dayLeaves = dayEvents.filter((u) => {
                        const cat = getEventCategory(u.reason, u.kind);
                        return cat === "ANNUAL_LEAVE" || cat === "SICK_LEAVE" || cat === "LEAVE";
                      });

                      const dayUnav = dayEvents.filter((u) => {
                        const cat = getEventCategory(u.reason, u.kind);
                        return cat === "UNAVAILABLE";
                      });

                      const dayBounds = rosterBounds(shiftRosterDate(weekStart, dayIdx), shiftRosterDate(weekStart, dayIdx));
                      const hasActiveUnav = dayUnav.some(u => !u.isSkippedThisWeek &&
                        Date.parse(u.start_at) <= Date.parse(dayBounds.startISO) && Date.parse(u.end_at) >= Date.parse(dayBounds.endISO));

                      return (
                        <td
                          key={`${sid}-${dayIdx}`}
                          onClick={() => {
                            if (isStaffActive(sid)) setCreateAt({ date: shiftRosterDate(weekStart, dayIdx), staffId: sid });
                          }}
                          style={{
                            borderRight: `1px solid ${BORDER}`,
                            borderBottom: `1px solid ${BORDER}`,
                            padding: 10,
                            verticalAlign: "top",
                            background: hasActiveUnav ? "#FFF8F8" : holidayLabel ? "#FFFDF5" : "#fff",
                            cursor: isStaffActive(sid) ? "pointer" : "default",
                          }}
                        >
                          {holidayLabel && (
                            <div
                              style={{
                                fontSize: 12,
                                marginBottom: 8,
                                padding: "8px 10px",
                                border: `1px solid ${HOLIDAY_BORDER}`,
                                borderRadius: 10,
                                background: HOLIDAY_BG,
                                color: HOLIDAY_TEXT,
                                fontWeight: 800,
                              }}
                            >
                              Public Holiday — {holidayLabel}
                            </div>
                          )}

                          {dayLeaves.length > 0 ? (
                            <div
                              onClick={(e) => {
                                e.stopPropagation();
                                openDrawerForLeave(sid, dayIdx);
                              }}
                              style={{
                                marginBottom: 8,
                                padding: 10,
                                border: `1px solid ${LEAVE_BORDER}`,
                                borderRadius: 12,
                                background: LEAVE_BG,
                              }}
                            >
                              <div style={{ fontWeight: 800, color: LEAVE_TEXT, marginBottom: 4 }}>Leave</div>

                              {dayLeaves.slice(0, 3).map((u, idx) => {
                                const cat = getEventCategory(u.reason, u.kind);
                                const title =
                                  cat === "ANNUAL_LEAVE"
                                    ? "Annual Leave"
                                    : cat === "SICK_LEAVE"
                                    ? "Sick Leave"
                                    : "Leave";

                                return (
                                  <div
                                    key={`${u.kind}-${u.id}-${idx}`}
                                    style={{ fontSize: 12, color: TEXT, marginTop: 4 }}
                                  >
                                    {fmtTime(u.start_at)}–{fmtTime(u.end_at)} | {hoursBetween(u.start_at, u.end_at).toFixed(2)}h
                                    <div style={{ color: MUTED, marginTop: 2 }}>
                                      {title}
                                      {u.kind === "oneoff" ? " (one-off)" : ""}
                                    </div>
                                  </div>
                                );
                              })}

                              {dayLeaves.length > 3 ? (
                                <div style={{ fontSize: 12, color: MUTED, marginTop: 4 }}>
                                  +{dayLeaves.length - 3} more
                                </div>
                              ) : null}
                            </div>
                          ) : null}

                          {dayUnav.length > 0 ? (
                            <button
                              type="button"
                              aria-label={`Unavailability: ${staffName(sid)}, ${rosterDateLabel(shiftRosterDate(weekStart, dayIdx))}`}
                              className={styles.rosterUnavailable}
                              onClick={(e) => {
                                e.stopPropagation();
                                openDrawerForUnavailable(sid, dayIdx);
                              }}
                              style={{
                                marginBottom: 8,
                                padding: 10,
                                border: `1px solid ${UNAV_BORDER}`,
                                borderRadius: 12,
                                background: UNAV_BG,
                              }}
                            >
                              {dayUnav.slice(0, 3).map((u, idx) => (
                                <span key={`${u.kind}-${u.id}-${idx}`} style={{ color: UNAV_TEXT }}>
                                  {unavailableLabel(u.start_at, u.end_at)}
                                  {u.isSkippedThisWeek ? " · skipped" : ""}
                                </span>
                              ))}

                              {dayUnav.length > 3 ? (
                                <span style={{ color: MUTED }}>
                                  +{dayUnav.length - 3} more
                                </span>
                              ) : null}
                            </button>
                          ) : null}

                          <div style={{ display: "grid", gap: 8 }}>
                            {dayRows.map((r) => {
                              const v = getShiftVisual(r);
                              const coveredBy = r.covered_by_staff_id ? staffName(r.covered_by_staff_id) : "";
                              const note = (r.cover_note ?? "").trim();

                              return (
                                <div
                                  key={r.shift_id}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openDrawerForEditShift(r);
                                  }}
                                  style={{
                                    padding: 10,
                                    border: `1px solid ${v.border}`,
                                    borderRadius: 12,
                                    background: v.bg,
                                    boxShadow: "0 2px 8px rgba(0,0,0,0.04)",
                                  }}
                                >
                                  <div style={{ fontWeight: 900, color: v.title }}>
                                    {fmtTime(r.shift_start)}–{fmtTime(r.shift_end)}
                                  </div>

                                  {v.label ? (
                                    <div style={{ fontSize: 11, fontWeight: 900, color: v.meta, marginTop: 4 }}>
                                      {v.label}
                                      {coveredBy ? ` · by ${coveredBy}` : ""}
                                    </div>
                                  ) : null}

                                  {note ? <div style={{ fontSize: 11, color: MUTED, marginTop: 4 }}>Note: {note}</div> : null}
                                  {availabilityAlerts.has(r.shift_id) && <small className={styles.availabilityFlag}>Unavailability conflict</small>}

                                  <div className={styles.rosterInlineSummary}>
                                    {r.hours_worked.toFixed(2)}h · {fmtMoney(r.estimated_wage ?? 0)}
                                    <small> · {fmtMoney(r.applied_rate ?? 0)}/h</small>
                                  </div>
                                </div>
                              );
                            })}
                          </div>

                          {dayRows.length === 0 && dayLeaves.length === 0 && dayUnav.length === 0 ? (
                            <div style={{ fontSize: 12, color: "#9CA3AF" }}>Click to add</div>
                          ) : null}
                        </td>
                      );
                    })}

                    <td
                      style={{
                        position: "sticky",
                        right: 0,
                        zIndex: 2,
                        background: "#fff",
                        borderBottom: `1px solid ${BORDER}`,
                        padding: "12px 10px",
                        verticalAlign: "top",
                        minWidth: 100,
                        width: 100,
                      }}
                    >
                      <div className={styles.rosterPersonTotal} aria-label="Staff weekly total">
                        <div>{Number(weeklySummaryByStaff[sid]?.totalHours ?? 0).toFixed(2)}h</div>
                        <div>{fmtMoney(weeklySummaryByStaff[sid]?.wage ?? 0)}</div>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        </div>
      </div>
    </div>
  );
}
