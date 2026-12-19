import { useEffect, useMemo, useRef, useState } from "react";
import Head from "next/head";
import { supabase } from "../../lib/supabaseClient";
import { readCurrentProfile, readCurrentUser } from "../../lib/authGuard";
import { clockDates, isRosterDate, melbourneDate, melbourneTime, rosterBounds, rosterDateLabel, rosterInstant, rosterShiftTimes, shiftRosterDate, type ClockDateMode } from "../../lib/rosterCalendar";
import { workRangesOverlap } from "../../lib/rosterAvailability";
import { changeManualWork, hasClockConflict, loadManualWork, manualPay, manualReplacesRoster, type ManualWork } from "../../lib/manualWork";
import { rosterAttendanceIssue, ROSTER_ATTENDANCE_BATCH_LIMIT, ROSTER_ATTENDANCE_NOTE, type RosterAttendanceResult } from "../../lib/rosterAttendance";
import { actualCoverWindow, attendanceStatuses, clockReviewAlerts, clockReviewBounds, type AttendanceStatus } from "../../lib/clockAttendanceReview";
import { saveRosterShift } from "../../lib/saveRosterShift";
import { sendQueuedAlerts } from "../../lib/rosterAlerts";
import ManualWorkDialog from "../../components/ManualWorkDialog";
import styles from "../../components/RosterControls.module.css";

type Shift = {
  id: number; staff_id: string; shift_start: string; shift_end: string; shift_status: string | null;
  parent_shift_id: number | null; covered_by_staff_id: string | null; cover_note: string | null;
  break_minutes: number | null; hourly_rate: number | null;
  shift_status_updated_at: string | null;
};
type Clock = {
  id: number; staff_id: string; shift_id: number | null; clock_in_at: string | null; clock_out_at: string | null;
  adjusted_clock_in_at: string | null; adjusted_clock_out_at: string | null; adjusted_by: string | null; adjusted_at: string | null;
  device_tag: string | null;
};
type Person = { id: string; full_name: string | null; preferred_name: string | null; is_active: boolean | null };
type Data = { shifts: Shift[]; clocks: Clock[]; manual: ManualWork[] | null; people: Person[]; storeStaff: string[]; forRange: string };

const store = "MOOROOLBARK";
const MONEY = new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD" });
const dateTime = new Intl.DateTimeFormat("en-AU", { dateStyle: "medium", timeStyle: "short", timeZone: "Australia/Melbourne" });
const showTime = (iso: string | null | undefined) => iso ? dateTime.format(Date.parse(iso)) : "—";
const shortDay = new Intl.DateTimeFormat("en-AU", { weekday: "short", day: "numeric", month: "short", timeZone: "Australia/Melbourne" });
function timeRange(start: string | null, end: string | null, showDay: boolean) {
  if (!start) return "—";
  const a = Date.parse(start), b = end ? Date.parse(end) : NaN;
  const time = Number.isFinite(b) ? (melbourneDate(a) === melbourneDate(b) ? melbourneTime(b) : `${shortDay.format(b)} ${melbourneTime(b)}`) : "Open";
  return `${showDay ? `${shortDay.format(a)} · ` : ""}${melbourneTime(a)}–${time}`;
}
const inputTime = (iso: string | null) => iso ? `${melbourneDate(Date.parse(iso))}T${melbourneTime(Date.parse(iso))}` : "";
const round2 = (value: number) => Math.round(value * 100) / 100;

async function readPages<T>(query: (start: number, end: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>) {
  const rows: T[] = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await query(offset, offset + 499);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < 500) return rows;
  }
}
function datetimeISO(value: string) {
  const [date, time] = value.split("T");
  const n = rosterInstant(date, time ?? "");
  return n === null ? null : new Date(n).toISOString();
}

export default function ClockAdjustmentPage() {
  const [viewer, setViewer] = useState<string | null>(null);
  const [permission, setPermission] = useState("Checking access…");
  const [range, setRange] = useState(() => ({ mode: "day" as ClockDateMode, ...clockDates(melbourneDate(), "day") }));
  const [filter, setFilter] = useState("all");
  const [data, setData] = useState<Data>();
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [edits, setEdits] = useState<Record<number, { start?: string; end?: string }>>({});
  const [manual, setManual] = useState<{ date: string; shift?: Shift }>();
  const [selected, setSelected] = useState<number[]>([]);
  const [rosterErrors, setRosterErrors] = useState<Record<number, string>>({});
  const request = useRef(0);
  const saving = useRef(false);
  const leaving = useRef(false);
  const dirty = Object.keys(edits).length > 0;
  const rangeKey = `${range.start}:${range.end}`;
  const ready = data?.forRange === rangeKey;

  useEffect(() => {
    const date = new URLSearchParams(window.location.search).get("date");
    if (isRosterDate(date)) setRange({ mode: "day", ...clockDates(date, "day") });
    let live = true;
    async function check() {
      const account = await readCurrentUser();
      if (!live) return;
      if (account.status === "unauthenticated") { window.location.href = "/"; return; }
      if (account.status !== "authenticated") { setPermission("Unable to check your sign-in. Reload and try again."); return; }
      const profile = await readCurrentProfile(account.user.id);
      if (!live) return;
      if (profile.status === "loaded" && profile.profile.is_active === true &&
        ["MANAGER", "OWNER"].includes(profile.profile.role ?? "")) { setViewer(account.user.id); }
      else setPermission("Manager or Owner access is required.");
    }
    void check();
    return () => { live = false; };
  }, []);
  useEffect(() => {
    const guard = (e: BeforeUnloadEvent) => { if ((dirty || saving.current) && !leaving.current) e.preventDefault(); };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [dirty]);

  function mayDiscard() { return !dirty || window.confirm("Discard your unsaved clock adjustments?"); }
  function view(mode: ClockDateMode, date: string, end = date) {
    if (!isRosterDate(date) || !isRosterDate(end)) return;
    const next = clockDates(date, mode, end);
    if (next.end < next.start) { setError("End Date must be on or after Start Date."); return; }
    if (!mayDiscard()) return;
    setEdits({});
    setSelected([]);
    setRosterErrors({});
    setError("");
    setNotice("");
    setRange({ mode, ...next });
  }

  async function load() {
    if (!viewer) return;
    const id = ++request.current;
    setLoading(true);
    setError("");
    try {
      const { startISO, endISO } = rosterBounds(range.start, range.end);
      // The buffer is only for matching/conflict detection. The visible records use the selected range.
      const clockMin = new Date(Date.parse(startISO) - 24 * 3600000).toISOString();
      const [shifts, clocks, people, rates, manual] = await Promise.all([
        readPages((a, b) => supabase.from("shifts")
          .select("id,staff_id,shift_start,shift_end,shift_status,shift_status_updated_at,parent_shift_id,covered_by_staff_id,cover_note,break_minutes,hourly_rate")
          .eq("store_id", store).lt("shift_start", endISO).gt("shift_end", startISO)
          .order("shift_start").order("id").range(a, b)),
        readPages((a, b) => supabase.from("time_clock").select("*")
          .gte("clock_in_at", clockMin).lt("clock_in_at", endISO).order("clock_in_at").order("id").range(a, b)),
        supabase.from("profiles").select("id,full_name,preferred_name,is_active").order("full_name"),
        supabase.from("staff_pay_rates").select("staff_id").eq("store_id", store),
        loadManualWork(supabase, store, range.start, range.end).catch(() => null),
      ]);
      if (id !== request.current) return;
      if (people.error || rates.error) throw new Error("Staff information is unavailable.");
      setData({ shifts: shifts as Shift[], clocks: clocks as Clock[], manual, people: people.data ?? [],
        storeStaff: (rates.data ?? []).map(row => row.staff_id), forRange: rangeKey });
    } catch {
      if (id === request.current) {
        setError("Attendance could not be loaded. Try refreshing.");
        setData(undefined);
      }
    } finally { if (id === request.current) setLoading(false); }
  }
  useEffect(() => { void load(); /* Range and authenticated viewer are the fetch keys. */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rangeKey, viewer]);

  const records = useMemo(() => {
    if (!ready || !data) return [];
    return data.clocks.filter(clock => {
      if (!clock.clock_in_at || (filter !== "all" && clock.staff_id !== filter)) return false;
      const startDate = melbourneDate(Date.parse(clock.clock_in_at));
      return startDate >= range.start && startDate <= range.end;
    }).map(clock => {
      const start = clock.adjusted_clock_in_at ?? clock.clock_in_at;
      const end = clock.adjusted_clock_out_at ?? clock.clock_out_at;
      const candidates = data.shifts.filter(s => s.staff_id === clock.staff_id && start && end &&
        workRangesOverlap(start, end, s.shift_start, s.shift_end));
      const primary = data.shifts.find(s => s.id === clock.shift_id && s.staff_id === clock.staff_id);
      const shift = primary ?? (candidates.length === 1 ? candidates[0] : undefined);
      const mins = start && end ? Math.max(0, (Date.parse(end) - Date.parse(start)) / 60000 - Number(shift?.break_minutes ?? 0)) : 0;
      const hours = round2(mins / 60);
      const payable = !!shift && !["CANCELLED", "ABSENT", "SICK", "COVERED"].includes(shift.shift_status ?? "");
      return { clock, shift, hours, payable, pay: payable ? round2(hours * Number(shift.hourly_rate ?? 0)) : 0 };
    });
  }, [data, ready, filter, range.start, range.end]);
  const manuals = ready ? (data?.manual ?? []).filter(row => filter === "all" || row.staff_id === filter) : [];
  const approved = manualPay(manuals, data?.clocks ?? []);
  const missing = ready && data?.manual ? data.shifts.filter(shift => {
    const date = melbourneDate(Date.parse(shift.shift_start));
    return date >= range.start && date <= range.end && Date.parse(shift.shift_end) <= Date.now() &&
      (filter === "all" || filter === shift.staff_id) && ["SCHEDULED", "WORKED"].includes(shift.shift_status ?? "SCHEDULED") &&
      !records.some(row => row.shift?.id === shift.id) && !manuals.some(row => row.matched_shift_id === shift.id);
  }) : [];
  const missingRows = missing.map(shift => {
    const clockConflict = hasClockConflict({ staff_id: shift.staff_id, actual_start_at: shift.shift_start,
      actual_end_at: shift.shift_end }, data?.clocks ?? []);
    const cover = shift.parent_shift_id != null && shift.covered_by_staff_id == null;
    const sameDay = melbourneDate(Date.parse(shift.shift_start)) === melbourneDate(Date.parse(shift.shift_end));
    return { shift, cover, clockConflict, canRecordCover: cover && !clockConflict && sameDay,
      issue: clockConflict ? "A device clock overlaps this shift. Review it first."
        : cover && !sameDay ? "Review overnight work individually."
        : rosterAttendanceIssue(shift, !!data?.shifts.some(child => child.parent_shift_id === shift.id &&
          !["CANCELLED", "ABSENT", "SICK"].includes(child.shift_status ?? ""))),
    };
  });
  const queued = missingRows.filter(row => selected.includes(row.shift.id) && !row.issue).map(row => row.shift);
  const statusOnly = (ready ? data?.shifts ?? [] : []).filter(shift => {
    const date = melbourneDate(Date.parse(shift.shift_start));
    return date >= range.start && date <= range.end && (filter === "all" || filter === shift.staff_id) &&
      ["ABSENT", "CANCELLED", "SICK", "COVERED"].includes(shift.shift_status ?? "") &&
      !records.some(row => row.shift?.id === shift.id);
  });
  const people = data?.people ?? [];
  const name = (id: string) => {
    const person = people.find(row => row.id === id);
    return person?.preferred_name?.trim() || person?.full_name?.trim() || id.slice(0, 8);
  };
  const staff = people.filter(p => p.is_active && data?.storeStaff.includes(p.id)).map(p => ({ id: p.id, name: name(p.id) }));
  const options = new Set([...staff.map(p => p.id), ...(ready ? data?.shifts.map(s => s.staff_id) ?? [] : []),
    ...(ready ? data?.clocks.map(c => c.staff_id) ?? [] : []), ...(ready ? data?.manual?.map(row => row.staff_id) ?? [] : []),
    ...(filter === "all" ? [] : [filter])]);

  async function saveAdjustment(clock: Clock, clear = false) {
    if (!viewer || saving.current) return;
    const start = clear ? null : datetimeISO(edits[clock.id]?.start ?? inputTime(clock.adjusted_clock_in_at ?? clock.clock_in_at));
    const end = clear ? null : datetimeISO(edits[clock.id]?.end ?? inputTime(clock.adjusted_clock_out_at ?? clock.clock_out_at));
    if (!clear && (!start || !end || end <= start)) { setError("Enter valid adjusted times in Melbourne time."); return; }
    if (clear && !window.confirm("Clear the adjustment and return to the device times?")) return;
    saving.current = true;
    setLoading(true);
    try {
      const result = await supabase.from("time_clock").update({
        adjusted_clock_in_at: start, adjusted_clock_out_at: end, adjusted_reason: null, adjusted_by: viewer, adjusted_at: new Date().toISOString(),
      }).eq("id", clock.id).select("id").maybeSingle();
      if (result.error || !result.data) throw new Error("Unable to save the adjustment. No device times were changed.");
      setEdits(values => { const next = { ...values }; delete next[clock.id]; return next; });
      setNotice(clear ? "Adjustment cleared." : "Adjustment saved.");
      await load();
    } catch (err) { setError(err instanceof Error ? err.message : "Adjustment failed."); }
    finally { saving.current = false; setLoading(false); }
  }

  async function approve(row: ManualWork) {
    if (saving.current || !window.confirm("Approve this manual work record for payroll?")) return;
    saving.current = true;
    setLoading(true);
    setError("");
    try {
      await changeManualWork(supabase, { action: "approve", id: row.id, version: row.version_id });
      setNotice("Work record approved for payroll.");
      await load();
    } catch (err) { setError(err instanceof Error ? err.message : "Approval failed."); }
    finally { saving.current = false; setLoading(false); }
  }

  async function confirmRoster() {
    if (!queued.length || saving.current) return;
    const reviewed = queued.map(shift => `${name(shift.staff_id)} · ${timeRange(shift.shift_start, shift.shift_end, true)}${shift.break_minutes ? ` · ${shift.break_minutes} min break` : ""}`).join("\n");
    if (!window.confirm(`Confirm these employees worked the listed roster times and breaks?\n\n${reviewed}\n\nThis records approved attendance. No device clock is created.`)) return;
    saving.current = true;
    setLoading(true);
    setError("");
    setNotice("");
    setRosterErrors({});
    try {
      const { results } = await changeManualWork<{ results: RosterAttendanceResult[] }>(supabase, {
        action: "confirm_roster", shifts: queued.map(({ id, staff_id, shift_start, shift_end, break_minutes, hourly_rate }) =>
          ({ id, staff_id, shift_start, shift_end, break_minutes, hourly_rate })),
      });
      const failure = results.filter(row => row.status === "failed");
      const count = results.length - failure.length;
      setSelected([]);
      await load();
      setRosterErrors(Object.fromEntries(failure.map(row => [row.id, row.message ?? "Please check the record."])));
      if (count) setNotice(`${count} ${count === 1 ? "shift" : "shifts"} confirmed as worked.`);
      if (failure.length) setError(failure.map(result => {
        const shift = queued.find(s => s.id === result.id);
        return `${shift ? name(shift.staff_id) : "Shift"}: ${result.message ?? "Please check the record."}`;
      }).join(" "));
    } catch {
      setError("Confirmation could not be verified. Refresh to check what was saved before trying again.");
    } finally { saving.current = false; setLoading(false); }
  }

  async function setAttendanceStatus(shift: Shift, status: AttendanceStatus) {
    if (saving.current || !window.confirm(`Set ${name(shift.staff_id)} · ${timeRange(shift.shift_start, shift.shift_end, true)} to ${attendanceStatuses[status]}? This can change the payroll estimate. No clock times will change.`)) return;
    saving.current = true; setLoading(true); setNotice(""); setError("");
    try {
      const { data: account } = await supabase.auth.getSession();
      if (!account.session?.access_token) throw new Error("Please sign in again.");
      const response = await fetch("/api/manager/attendance-status", {
        method: "PATCH", headers: { "Content-Type": "application/json", Authorization: `Bearer ${account.session.access_token}` },
        body: JSON.stringify({ id: shift.id, status, expected: { status: shift.shift_status ?? null, staff: shift.staff_id,
          start: shift.shift_start, end: shift.shift_end, updated: shift.shift_status_updated_at ?? null } }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Could not save the status.");
      if (status === "CANCELLED" || shift.shift_status === "CANCELLED") void sendQueuedAlerts();
      setSelected(ids => ids.filter(id => id !== shift.id));
      await load();
      setNotice(`Shift status set to ${attendanceStatuses[status]}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the status.");
    } finally { saving.current = false; setLoading(false); }
  }

  function statusControl(shift: Shift, hasClock: boolean, canMarkWorked = false) {
    const current = shift.shift_status ?? "SCHEDULED";
    if (!Object.hasOwn(attendanceStatuses, current) || shift.parent_shift_id != null || shift.covered_by_staff_id != null) return null;
    const options: AttendanceStatus[] = [
      ...(current !== "SCHEDULED" ? ["SCHEDULED" as const] : []),
      ...(canMarkWorked && current !== "WORKED" ? ["WORKED" as const] : []),
      ...(!hasClock && current !== "ABSENT" ? ["ABSENT" as const] : []),
      ...(!hasClock && current !== "CANCELLED" ? ["CANCELLED" as const] : []),
    ];
    if (!options.length) return null;
    return <details className={styles.clockDetail}><summary>Shift status</summary>
      <div className={styles.controls}>{options.map(status => <button type="button" key={status} disabled={loading}
        onClick={() => void setAttendanceStatus(shift, status)}>{status === "SCHEDULED" ? "Restore Scheduled" : `Mark ${attendanceStatuses[status]}`}</button>)}</div>
    </details>;
  }

  function possibleCovers(clock: Clock) {
    if (!data?.manual || clock.device_tag === "MANUAL_CREATE") return [];
    const time = clockReviewBounds(clock);
    if (!Number.isFinite(time.start) || !Number.isFinite(time.end) || time.end <= time.start) return [];
    const actualStart = new Date(time.start).toISOString(), actualEnd = new Date(time.end).toISOString();
    if (data.shifts.some(shift => shift.staff_id === clock.staff_id &&
      ["SCHEDULED", "WORKED", "COVERED"].includes(shift.shift_status ?? "SCHEDULED") &&
      workRangesOverlap(actualStart, actualEnd, shift.shift_start, shift.shift_end)) ||
      hasClockConflict({ staff_id: clock.staff_id, actual_start_at: actualStart, actual_end_at: actualEnd },
      data.clocks.filter(item => item.id !== clock.id)) ||
      data.manual.some(row => row.staff_id === clock.staff_id && workRangesOverlap(actualStart, actualEnd, row.actual_start_at, row.actual_end_at))) return [];
    return data.shifts.flatMap(shift => {
      const span = actualCoverWindow(clock, shift);
      const cover = span && rosterShiftTimes(span.date, span.start, span.end);
      if (!span || !cover) return [];
      const children = data.shifts.filter(child => child.parent_shift_id === shift.id &&
        ["SCHEDULED", "WORKED"].includes(child.shift_status ?? "SCHEDULED"));
      if ((shift.shift_status === "COVERED" && !children.length) ||
        children.some(child => workRangesOverlap(cover.startISO, cover.endISO, child.shift_start, child.shift_end)) ||
        data.manual!.some(row => manualReplacesRoster(row, shift)) ||
        data.clocks.some(item => {
          const times = clockReviewBounds(item);
          return item.shift_id === shift.id && !(times.start < times.end);
        }) ||
        hasClockConflict({ staff_id: shift.staff_id, actual_start_at: cover.startISO, actual_end_at: cover.endISO }, data.clocks)) return [];
      return [{ shift, span }];
    });
  }

  async function useActualCover(clock: Clock, target: { shift: Shift; span: NonNullable<ReturnType<typeof actualCoverWindow>> }) {
    if (saving.current || edits[clock.id] || !window.confirm(
      `Record ${name(clock.staff_id)} as cover for ${name(target.shift.staff_id)} on ${rosterDateLabel(target.span.date)}, ${target.span.start}–${target.span.end}? Only the overlapping time is covered. The original clock will not be changed.`)) return;
    saving.current = true; setLoading(true); setNotice(""); setError("");
    try {
      const bounds = clockReviewBounds(clock);
      await saveRosterShift({ ...target.span, staffId: clock.staff_id, coverShiftId: target.shift.id,
        attendanceClock: { id: clock.id, start: bounds.start, end: bounds.end } });
      await load();
      setNotice("Actual cover saved. Device times were not changed.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not verify or save the cover.");
    } finally { saving.current = false; setLoading(false); }
  }

  const hours = records.reduce((sum, row) => sum + row.hours, 0) + approved.reduce((sum, row) => sum + row.hours, 0);
  const pay = records.reduce((sum, row) => sum + row.pay, 0) + approved.reduce((sum, row) => sum + row.pay, 0);
  const includedHours = records.reduce((sum, row) => sum + (row.payable ? row.hours : 0), 0) +
    approved.reduce((sum, row) => sum + row.hours, 0);
  const unmatched = records.filter(row => !row.shift && row.hours > 0);
  const dateText = rosterDateLabel(range.start) + (range.end !== range.start ? " – " + rosterDateLabel(range.end) : "");
  const showDay = range.mode !== "day";
  return <main className={styles.shell}>
    <Head><title>Clock Adjustment | WAK Staff App</title></Head>
    <div className={styles.attendance}>
      <header className={styles.clockHeading}>
        <div className={styles.dayHead}><h1>Clock Adjustment</h1>
          <a href="/staff/home" onClick={e => { if (!saving.current && mayDiscard()) leaving.current = true; else e.preventDefault(); }}>← Back Home</a></div>
      </header>
      {!viewer ? <div className={styles.panel} role="status">{permission}</div> : <>
        <section className={`${styles.panel} ${styles.clockFilters}`} aria-label="Attendance filters">
          <div className={styles.dayHead}>
            <div className={styles.controls} aria-label="Date mode">
              {([["day", "Day"], ["week", "Payroll Week"], ["custom", "Custom Range"]] as const).map(([mode, label]) =>
                <button type="button" key={mode} aria-pressed={range.mode === mode} disabled={loading}
                  onClick={() => { if (mode !== range.mode) view(mode, range.start, mode === "custom" ? range.end : range.start); }}>{label}</button>)}
            </div>
          </div>
          <p className={styles.dateLabel}>{dateText} · Melbourne</p>
          <div className={styles.controls} style={{ margin: "10px 0" }}>
            {range.mode === "custom" ? <>
              <label>Start Date <input type="date" value={range.start} disabled={loading} onChange={e =>
                view("custom", e.target.value, e.target.value > range.end ? e.target.value : range.end)} /></label>
              <label>End Date <input type="date" value={range.end} min={range.start} disabled={loading}
                onChange={e => view("custom", range.start, e.target.value)} /></label><small>Both dates included.</small>
            </> : <>
              <button type="button" aria-label={range.mode === "week" ? "Previous Week" : "Previous Day"}
                disabled={loading} onClick={() => view(range.mode, shiftRosterDate(range.start, range.mode === "week" ? -7 : -1))}>
                <span className={styles.clockWideNav}>{range.mode === "week" ? "Previous Week" : "Previous Day"}</span><span className={styles.clockCompactNav} aria-hidden="true">‹</span></button>
              <button type="button" disabled={loading} onClick={() => view(range.mode, melbourneDate())}>
                {range.mode === "week" ? "This Payroll Week" : "Today"}</button>
              <button type="button" aria-label={range.mode === "week" ? "Next Week" : "Next Day"}
                disabled={loading} onClick={() => view(range.mode, shiftRosterDate(range.start, range.mode === "week" ? 7 : 1))}>
                <span className={styles.clockWideNav}>{range.mode === "week" ? "Next Week" : "Next Day"}</span><span className={styles.clockCompactNav} aria-hidden="true">›</span></button>
              {range.mode === "day" && <input type="date" aria-label="Choose Date" disabled={loading} value={range.start}
                onChange={e => view("day", e.target.value)} />}
            </>}
          </div>
          <div className={styles.controls}>
            <label>Employee <select aria-label="Employee Filter" value={filter} disabled={loading}
              onChange={e => { if (mayDiscard()) { setEdits({}); setSelected([]); setFilter(e.target.value); } }}>
              <option value="all">All employees</option>
              {[...options].sort((a, b) => name(a).localeCompare(name(b))).map(id => <option key={id} value={id}>{name(id)}</option>)}
            </select></label>
            <button type="button" disabled={loading} onClick={() => { if (mayDiscard()) { setEdits({}); void load(); } }}>Refresh</button>
            {loading && <span role="status">Loading attendance…</span>}
          </div>
        </section>
        {notice && <p className={styles.panel} role="status">{notice}</p>}
        {error && <p className={styles.panel} role="alert">{error}</p>}
        {ready && data?.manual === null && <p className={styles.panel} role="alert">Manual records are unavailable. Totals may be incomplete.</p>}
        {ready && <>
          {(missingRows.length > 0 || unmatched.length > 0) && <section className={styles.panel} aria-label="Needs attention">
            <h2>Needs attention</h2>
            {missingRows.length > 0 && <>
              <p>Rostered, no clock. Select the shifts that were actually worked as rostered.</p>
              <ul className={styles.clockRows}>{missingRows.map(({ shift, issue, cover, canRecordCover, clockConflict }) => <li key={shift.id} id={`shift-${shift.id}`} className={styles.clockRow}>
                <label className={styles.clockPick}>
                  <input type="checkbox" checked={selected.includes(shift.id)} disabled={loading || !!issue ||
                    (selected.length >= ROSTER_ATTENDANCE_BATCH_LIMIT && !selected.includes(shift.id))}
                    onChange={e => setSelected(ids => e.target.checked ? [...ids, shift.id] : ids.filter(id => id !== shift.id))} />
                  <span><strong>{name(shift.staff_id)}</strong><small>{timeRange(shift.shift_start, shift.shift_end, showDay)}
                    {!!shift.break_minutes && ` · ${shift.break_minutes} min break`}</small></span>
                </label>
                {canRecordCover ? <small>Cover shift · No device clock</small> : issue && <small>{issue}</small>}
                {canRecordCover && <button type="button" className={styles.clockTextButton} disabled={loading}
                  onClick={() => setManual({ date: melbourneDate(Date.parse(shift.shift_start)), shift })}>Record Cover Without Clock</button>}
                {!shift.parent_shift_id && !shift.covered_by_staff_id && <button type="button" className={styles.clockTextButton} disabled={loading}
                  onClick={() => setManual({ date: melbourneDate(Date.parse(shift.shift_start)), shift })}>Different times</button>}
                {!cover && statusControl(shift, clockConflict)}
                {rosterErrors[shift.id] && <small role="alert">{rosterErrors[shift.id]}</small>}
              </li>)}</ul>
              <button type="button" className={styles.primary} disabled={loading || !queued.length} onClick={() => void confirmRoster()}>
                {loading ? "Checking…" : queued.length > 1 ? `Confirm ${queued.length} as rostered` : "Confirm as rostered"}
              </button>
            </>}
            {unmatched.length > 0 && <p className={styles.clockWarning}>Clocked without a roster match: review for payroll.{" "}
              <a href={`/owner/staff-summary?from=${range.start}&to=${range.end}#unrostered`}>Owner payroll review</a></p>}
          </section>}
          <section className={styles.panel} aria-label="Attendance records">
            <h2>Attendance Records</h2>
            {!records.length && !manuals.length && <p>No attendance in this date range and employee filter.</p>}
            <ul className={styles.clockRows}>
              {records.map(({ clock, shift, hours }) => {
                const flags = clockReviewAlerts(clock);
                const covers = shift ? [] : possibleCovers(clock);
                return <li key={`clock-${clock.id}`} className={styles.clockRow} id={shift ? `shift-${shift.id}` : undefined}>
                <div className={styles.clockComparison}>
                  <strong>{name(clock.staff_id)}{shift?.shift_status ? ` · ${attendanceStatuses[shift.shift_status as AttendanceStatus] ?? shift.shift_status}` : ""}</strong>
                  <dl aria-label="Roster and clock comparison">
                    <div><dt>Roster</dt><dd>{shift ? timeRange(shift.shift_start, shift.shift_end, showDay) : "No roster match"}</dd></div>
                    <div><dt>{clock.device_tag === "MANUAL_CREATE" ? "Legacy manual clock" : "Device clock"}</dt>
                      <dd>{timeRange(clock.clock_in_at, clock.clock_out_at, showDay)}</dd></div>
                    {(clock.adjusted_clock_in_at || clock.adjusted_clock_out_at) && <div><dt>Adjusted</dt>
                      <dd>{timeRange(clock.adjusted_clock_in_at ?? clock.clock_in_at, clock.adjusted_clock_out_at ?? clock.clock_out_at, showDay)}</dd></div>}
                    <div><dt>Attendance hours</dt><dd>{hours.toFixed(2)}h</dd></div>
                  </dl>
                  {flags.length > 0 && <ul className={styles.clockFlags}>{flags.map(flag => <li key={flag}>{flag}</li>)}</ul>}
                  {shift?.parent_shift_id && <small>Cover shift</small>}
                  {shift?.covered_by_staff_id && <small>Covered by {name(shift.covered_by_staff_id)}</small>}
                  {shift?.cover_note && <small>{shift.cover_note}</small>}
                </div>
                {shift && statusControl(shift, true, hours > 0 && !flags.includes("Check clock times"))}
                <details className={styles.clockDetail}>
                  <summary>Adjust Clock</summary>
                  <div className={styles.controls}>
                    <label>Adjusted in <input type="datetime-local" value={edits[clock.id]?.start ?? inputTime(clock.adjusted_clock_in_at ?? clock.clock_in_at)}
                      disabled={loading} onChange={e => setEdits(value => ({ ...value, [clock.id]: { ...value[clock.id], start: e.target.value } }))} /></label>
                    <label>Adjusted out <input type="datetime-local" value={edits[clock.id]?.end ?? inputTime(clock.adjusted_clock_out_at ?? clock.clock_out_at)}
                      disabled={loading} onChange={e => setEdits(value => ({ ...value, [clock.id]: { ...value[clock.id], end: e.target.value } }))} /></label>
                    {shift && <button type="button" disabled={loading} onClick={() => setEdits(value => ({ ...value, [clock.id]: {
                      start: inputTime(shift.shift_start), end: inputTime(shift.shift_end),
                    } }))}>Use Roster Time</button>}
                    <button type="button" disabled={loading} onClick={() => saveAdjustment(clock)}>Save Adjustment</button>
                    {clock.adjusted_at && <button type="button" disabled={loading} onClick={() => saveAdjustment(clock, true)}>Clear Adjustment</button>}
                  </div>
                </details>
                {covers.length > 0 && <details className={`${styles.clockDetail} ${styles.clockCover}`}>
                  <summary>Review possible cover</summary>
                  <small>Pick the original shift only if this employee actually covered it. Otherwise leave the clock unrostered.</small>
                  <ul className={styles.clockRows}>{covers.map(target => <li className={styles.clockRow} key={target.shift.id}>
                    <span><strong>{name(target.shift.staff_id)}</strong><small>Overlap: {target.span.start}–{target.span.end}</small></span>
                    <button type="button" className={styles.clockTextButton} disabled={loading || !!edits[clock.id]}
                      aria-label={`Use as Cover for ${name(target.shift.staff_id)}`} onClick={() => void useActualCover(clock, target)}>Use as Cover</button>
                  </li>)}</ul>
                </details>}
              </li>;
              })}
              {manuals.map(row => {
                const conflict = hasClockConflict(row, data?.clocks ?? []);
                const paid = approved.find(item => item.row.id === row.id);
                return <li className={styles.clockRow} key={`manual-${row.id}`}>
                  <div><strong>{name(row.staff_id)}</strong>
                  <small>{timeRange(row.actual_start_at, row.actual_end_at, showDay)}</small>
                  <small>{conflict ? "Clock conflict — not counted again" : paid ? `Approved · ${paid.hours.toFixed(2)}h` :
                    row.status === "NEEDS_REVIEW" ? "Needs review · not included in payroll" : "Pay details unavailable"}</small></div>
                  <details className={styles.clockDetail}><summary>Details</summary>
                    <small>{row.reason_note === ROSTER_ATTENDANCE_NOTE ? "Confirmed as rostered — no device clock" : "Manual — no device clock"}</small>
                    {data?.shifts.some(shift => shift.id === row.matched_shift_id && shift.parent_shift_id != null) &&
                      <small>Linked to a cover shift</small>}
                    <small>Reason: {row.reason_note}</small>
                    <small>Entered by {name(row.created_by)} · {showTime(row.created_at)}</small>
                    {row.status === "READY" && row.reviewed_by && <small>Reviewed by {name(row.reviewed_by)} · {showTime(row.reviewed_at)}</small>}
                  </details>
                  {row.status === "NEEDS_REVIEW" && <button type="button" className={styles.primary}
                    disabled={loading || conflict} onClick={() => approve(row)}>Approve Work Record</button>}
                </li>;
              })}
            </ul>
            <button type="button" className={styles.clockTextButton} disabled={!ready || loading || data?.manual === null}
              onClick={() => setManual({ date: range.start })}>Add Work Record</button>
          </section>
          {statusOnly.length > 0 && <section className={styles.panel} aria-label="Other roster statuses">
            <h2>Other roster statuses</h2>
            <ul className={styles.clockRows}>{statusOnly.map(shift => <li className={styles.clockRow} key={shift.id} id={`shift-${shift.id}`}>
              <div><strong>{name(shift.staff_id)} · {attendanceStatuses[shift.shift_status as AttendanceStatus] ?? shift.shift_status}</strong>
                <small>{timeRange(shift.shift_start, shift.shift_end, showDay)}</small></div>
              {statusControl(shift, false)}
            </li>)}</ul>
          </section>}
          <section className={styles.panel} aria-label="Summary"><details className={styles.clockDetail}>
            <summary>Payroll estimate</summary>
            <p><strong>{includedHours.toFixed(2)}h</strong> in the estimate · <strong>{MONEY.format(pay)}</strong></p>
            <small>{hours.toFixed(2)}h recorded · {records.length} clock {records.length === 1 ? "record" : "records"} · {manuals.length} manual {manuals.length === 1 ? "record" : "records"}.</small>
          </details></section>
        </>}
      </>}
      {manual && <ManualWorkDialog date={manual.date}
        staff={manual.shift ? [{ id: manual.shift.staff_id, name: name(manual.shift.staff_id) }] : staff}
        initialStaff={manual.shift?.staff_id ?? (staff.some(person => person.id === filter) ? filter : undefined)}
        shift={manual.shift ? { id: manual.shift.id, start: melbourneTime(Date.parse(manual.shift.shift_start)),
          end: melbourneTime(Date.parse(manual.shift.shift_end)), cover: manual.shift.parent_shift_id != null } : undefined}
        onClose={() => setManual(undefined)} onSave={date => {
          setNotice("Manual work saved for review.");
          if (date < range.start || date > range.end) {
            if (mayDiscard()) { setEdits({}); setRange({ mode: "day", ...clockDates(date, "day") }); }
          } else { void load(); }
        }} />}
    </div>
  </main>;
}
