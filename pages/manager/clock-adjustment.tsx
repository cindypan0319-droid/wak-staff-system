import { useEffect, useMemo, useRef, useState } from "react";
import Head from "next/head";
import { supabase } from "../../lib/supabaseClient";
import { readCurrentProfile, readCurrentUser } from "../../lib/authGuard";
import { clockDates, isRosterDate, melbourneDate, melbourneTime, rosterBounds, rosterDateLabel, rosterInstant, shiftRosterDate, type ClockDateMode } from "../../lib/rosterCalendar";
import { workRangesOverlap } from "../../lib/rosterAvailability";
import { changeManualWork, hasClockConflict, loadManualWork, manualPay, type ManualWork } from "../../lib/manualWork";
import ManualWorkDialog from "../../components/ManualWorkDialog";
import styles from "../../components/RosterControls.module.css";

type Shift = {
  id: number; staff_id: string; shift_start: string; shift_end: string; shift_status: string | null;
  parent_shift_id: number | null; covered_by_staff_id: string | null; cover_note: string | null;
  break_minutes: number | null; hourly_rate: number | null;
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
    const guard = (e: BeforeUnloadEvent) => { if (dirty && !leaving.current) e.preventDefault(); };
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
          .select("id,staff_id,shift_start,shift_end,shift_status,parent_shift_id,covered_by_staff_id,cover_note,break_minutes,hourly_rate")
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
      return { clock, shift, hours, pay: payable ? round2(hours * Number(shift.hourly_rate ?? 0)) : 0 };
    });
  }, [data, ready, filter, range.start, range.end]);
  const manuals = ready ? (data?.manual ?? []).filter(row => filter === "all" || row.staff_id === filter) : [];
  const approved = manualPay(manuals, data?.clocks ?? []);
  const missing = ready ? (data?.shifts ?? []).filter(shift => {
    const date = melbourneDate(Date.parse(shift.shift_start));
    return date >= range.start && date <= range.end && date <= melbourneDate() &&
      (filter === "all" || filter === shift.staff_id) && ["SCHEDULED", "WORKED"].includes(shift.shift_status ?? "SCHEDULED") &&
      !records.some(row => row.shift?.id === shift.id) && !manuals.some(row => row.matched_shift_id === shift.id);
  }) : [];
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

  const hours = records.reduce((sum, row) => sum + row.hours, 0) + approved.reduce((sum, row) => sum + row.hours, 0);
  const pay = records.reduce((sum, row) => sum + row.pay, 0) + approved.reduce((sum, row) => sum + row.pay, 0);
  const dateText = rosterDateLabel(range.start) + (range.end !== range.start ? " – " + rosterDateLabel(range.end) : "");
  return <main className={styles.shell}>
    <Head><title>Clock Adjustment | WAK Staff App</title></Head>
    <div className={styles.attendance}>
      <header className={styles.panel}>
        <div className={styles.dayHead}><h1>Clock Adjustment</h1>
          <a href="/staff/home" onClick={e => { if (mayDiscard()) leaving.current = true; else e.preventDefault(); }}>← Back Home</a></div>
        <p>Review device clocks, correct attendance and approve manual work records.</p>
      </header>
      {!viewer ? <div className={styles.panel} role="status">{permission}</div> : <>
        <section className={styles.panel} aria-label="Attendance filters">
          <div className={styles.dayHead}>
            <div className={styles.controls} aria-label="Date mode">
              {([["day", "Day"], ["week", "Payroll Week"], ["custom", "Custom Range"]] as const).map(([mode, label]) =>
                <button type="button" key={mode} aria-pressed={range.mode === mode} disabled={loading}
                  onClick={() => { if (mode !== range.mode) view(mode, range.start, mode === "custom" ? range.end : range.start); }}>{label}</button>)}
            </div>
            <button type="button" className={styles.primary} disabled={!ready || loading || data?.manual === null}
              onClick={() => setManual({ date: range.start })}>Add Work Record</button>
          </div>
          <p className={styles.dateLabel}>{dateText} · Melbourne</p>
          <div className={styles.controls} style={{ margin: "10px 0" }}>
            {range.mode === "custom" ? <>
              <label>Start Date <input type="date" value={range.start} disabled={loading} onChange={e =>
                view("custom", e.target.value, e.target.value > range.end ? e.target.value : range.end)} /></label>
              <label>End Date <input type="date" value={range.end} min={range.start} disabled={loading}
                onChange={e => view("custom", range.start, e.target.value)} /></label><small>Both dates included.</small>
            </> : <>
              <button type="button" disabled={loading} onClick={() => view(range.mode, shiftRosterDate(range.start, range.mode === "week" ? -7 : -1))}>
                {range.mode === "week" ? "Previous Week" : "Previous Day"}</button>
              <button type="button" disabled={loading} onClick={() => view(range.mode, melbourneDate())}>
                {range.mode === "week" ? "This Payroll Week" : "Today"}</button>
              <button type="button" disabled={loading} onClick={() => view(range.mode, shiftRosterDate(range.start, range.mode === "week" ? 7 : 1))}>
                {range.mode === "week" ? "Next Week" : "Next Day"}</button>
              {range.mode === "day" && <input type="date" aria-label="Choose Date" disabled={loading} value={range.start}
                onChange={e => view("day", e.target.value)} />}
            </>}
          </div>
          <div className={styles.controls}>
            <label>Employee <select aria-label="Employee Filter" value={filter} disabled={loading}
              onChange={e => { if (mayDiscard()) { setEdits({}); setFilter(e.target.value); } }}>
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
          <section className={styles.panel} aria-label="Summary">
            <h2>Summary</h2>
            <p><strong>{hours.toFixed(2)}h</strong> recorded work · <strong>{MONEY.format(pay)}</strong> payroll estimate</p>
            <p>{records.length} clock {records.length === 1 ? "record" : "records"} · {manuals.length} manual {manuals.length === 1 ? "record" : "records"}</p>
            <small>Open clocks and pending or conflicting manual records do not add payable time. Unmatched clocks show elapsed time but do not add an estimated wage here.</small>
          </section>
          <section className={styles.panel} aria-label="Attendance records">
            <h2>Attendance Records</h2>
            {!records.length && !manuals.length && <p>No attendance in this date range and employee filter.</p>}
            <ul className={styles.shiftList}>
              {records.map(({ clock, shift, hours }) => <li key={`clock-${clock.id}`} className={styles.workCard} id={shift ? `shift-${shift.id}` : undefined}>
                <strong>{name(clock.staff_id)} · {clock.device_tag === "MANUAL_CREATE" ? "Legacy manual clock" : "Device clock"}</strong>
                <span>Recorded: {showTime(clock.clock_in_at)} – {showTime(clock.clock_out_at)}</span>
                {(clock.adjusted_clock_in_at || clock.adjusted_clock_out_at) && <span>Adjusted: {showTime(clock.adjusted_clock_in_at)} – {showTime(clock.adjusted_clock_out_at)}</span>}
                {!clock.clock_out_at && !clock.adjusted_clock_out_at && <span>Open clock</span>}
                <small>{shift ? `Roster reference: ${showTime(shift.shift_start)} – ${showTime(shift.shift_end)}${shift.parent_shift_id ? " · Cover shift" : ""}` : "No matching roster shift"} · {hours.toFixed(2)}h</small>
                {shift?.covered_by_staff_id && <small>Covered by {name(shift.covered_by_staff_id)}</small>}
                {shift?.cover_note && <small>{shift.cover_note}</small>}
                <details>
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
              </li>)}
              {manuals.map(row => {
                const conflict = hasClockConflict(row, data?.clocks ?? []);
                const paid = approved.find(item => item.row.id === row.id);
                return <li className={styles.workCard} key={`manual-${row.id}`}>
                  <strong>{name(row.staff_id)} · Manual — no device clock</strong>
                  <span>{showTime(row.actual_start_at)} – {showTime(row.actual_end_at)}</span>
                  <small>Reason: {row.reason_note}</small>
                  <small>Entered by {name(row.created_by)} · {showTime(row.created_at)}</small>
                  {row.status === "READY" && row.reviewed_by && <small>Reviewed by {name(row.reviewed_by)} · {showTime(row.reviewed_at)}</small>}
                  <small>{conflict ? "Clock conflict — not counted again" : paid ? `Approved · ${paid.hours.toFixed(2)}h` :
                    row.status === "NEEDS_REVIEW" ? "Needs review · not included in payroll" : "Pay details unavailable"}</small>
                  {row.status === "NEEDS_REVIEW" && <button type="button" className={styles.primary}
                    disabled={loading || conflict} onClick={() => approve(row)}>Approve Work Record</button>}
                </li>;
              })}
            </ul>
          </section>
          {missing.length > 0 && <details className={styles.panel}>
            <summary>Roster References · {missing.length} without an attendance record</summary>
            <p>Planned times are not recorded attendance.</p>
            <ul className={styles.shiftList}>{missing.map(shift => <li key={shift.id} className={styles.workCard} id={`shift-${shift.id}`}>
              <strong>{name(shift.staff_id)}</strong>
              <span>{showTime(shift.shift_start)} – {showTime(shift.shift_end)}</span>
              {shift.parent_shift_id ? <small>Cover shift — check the roster relationship before adding a record.</small> :
                <button type="button" disabled={loading || data?.manual === null}
                  onClick={() => setManual({ date: melbourneDate(Date.parse(shift.shift_start)), shift })}>Add Missing Work</button>}
            </li>)}</ul>
          </details>}
        </>}
      </>}
      {manual && <ManualWorkDialog date={manual.date}
        staff={manual.shift ? [{ id: manual.shift.staff_id, name: name(manual.shift.staff_id) }] : staff}
        initialStaff={manual.shift?.staff_id ?? (staff.some(person => person.id === filter) ? filter : undefined)}
        shift={manual.shift ? { id: manual.shift.id, start: melbourneTime(Date.parse(manual.shift.shift_start)),
          end: melbourneTime(Date.parse(manual.shift.shift_end)) } : undefined}
        onClose={() => setManual(undefined)} onSave={date => {
          setNotice("Manual work saved for review.");
          if (date < range.start || date > range.end) {
            if (mayDiscard()) { setEdits({}); setRange({ mode: "day", ...clockDates(date, "day") }); }
          } else { void load(); }
        }} />}
    </div>
  </main>;
}
