import { useEffect, useState, type FormEvent } from "react";
import { supabase } from "../lib/supabaseClient";
import { isRosterDate, melbourneDate, rosterDateLabel, type StaffingTarget } from "../lib/rosterCalendar";
import { initialStaffing, staffingForDate, weekdays, type StaffingChange } from "../lib/rosterStaffing";
import styles from "./RosterControls.module.css";

export async function staffingRequest(payload?: object): Promise<StaffingChange[]> {
  const { data } = await supabase.auth.getSession();
  if (!data.session?.access_token) throw new Error("Sign in again to load staffing requirements.");
  const res = await fetch("/api/manager/roster-staffing", {
    method: payload ? "POST" : "GET", cache: "no-store",
    headers: { Authorization: `Bearer ${data.session.access_token}`, "Content-Type": "application/json" },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const result = await res.json();
  if (!res.ok) throw new Error(result.error ?? "Staffing requirements are unavailable.");
  return result.changes;
}
function count(text: FormDataEntryValue | null) { return text === "" || text === null ? null : Number(text); }
function values(form: FormData, label: string): StaffingTarget {
  return { day: count(form.get(label + "Day")), night: count(form.get(label + "Night")) };
}

export default function RosterStaffingEditor({ changes, activeDate, onSaved, onDirty, onRefresh }: {
  changes: StaffingChange[]; activeDate: string; onSaved: (rows: StaffingChange[]) => void;
  onDirty: (dirty: boolean) => void; onRefresh: () => void;
}) {
  const today = melbourneDate();
  const [weekDate, setWeekDate] = useState(today);
  const [date, setDate] = useState(activeDate);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState({ weekly: false, date: false });
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [previousBrowserOverrides, setPreviousBrowserOverrides] = useState<Record<string, StaffingTarget>>({});
  useEffect(() => onDirty(dirty.weekly || dirty.date), [dirty, onDirty]);
  useEffect(() => {
    try {
      const old = JSON.parse(localStorage.getItem("wak-roster-coverage:MOOROOLBARK") ?? "{}");
      setPreviousBrowserOverrides(Object.fromEntries(Object.entries(old ?? {}).filter(([key, value]) =>
        isRosterDate(key) && !!value && ["day", "night"].every(period => {
          const number = (value as Record<string, unknown>)[period];
          return typeof number === "number" && Number.isInteger(number) && number >= 0 && number <= 99;
        }))) as Record<string, StaffingTarget>);
    } catch { /* The legacy data is left untouched. */ }
  }, []);
  const weeklyRule = staffingForDate(changes, weekDate).weekly;
  const current = staffingForDate(changes, activeDate);
  const dayRule = staffingForDate(changes, date);
  const weeklyKey = `${weekDate}:${weeklyRule?.id ?? 0}`, dateKey = `${date}:${dayRule.exact?.id ?? dayRule.weekly?.id ?? 0}`;
  const activeDayRule = dayRule.exact?.override;
  const description = current.exact?.override ? "Date override" : "Weekly rule";
  async function save(kind: "weekly" | "date", effective: string, data: StaffingTarget[] | StaffingTarget | null) {
    if (busy || !isRosterDate(effective)) return;
    const expected = changes.find(row => row.kind === kind && row.effective_date === effective)?.id ?? null;
    setBusy(true); setError(""); setMessage("");
    try {
      onSaved(await staffingRequest({ kind, date: effective, expected, values: data }));
      setDirty(state => ({ ...state, [kind]: false }));
      setMessage(data === null ? "Date override removed. The weekly rule now applies." : "Staffing requirements saved.");
    } catch (err) { setError(err instanceof Error ? err.message : "Unable to save staffing requirements."); }
    finally { setBusy(false); }
  }
  function submit(e: FormEvent<HTMLFormElement>, kind: "weekly" | "date") {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    void save(kind, kind === "weekly" ? weekDate : date,
      kind === "weekly" ? weekdays.map(day => values(form, day)) : values(form, "override"));
  }
  function numberField(key: string, label: string, defaultValue: number | null) {
    return <input aria-label={label} name={key} type="number" min={0} max={99} step={1} inputMode="numeric"
      defaultValue={defaultValue ?? ""} disabled={busy} placeholder="Not set" />;
  }
  return <details className={styles.staffingEditor}><summary>Staffing Requirements</summary>
    <p><strong>{rosterDateLabel(activeDate)}</strong> · {description} · Day {current.target.day ?? "not set"}, Night {current.target.night ?? "not set"}</p>
    {current.weekly && <p>Weekly rule effective {rosterDateLabel(current.weekly.effective_date)} ·
      {current.weekly.actor_name ? ` last saved by ${current.weekly.actor_name} ·` : ""} {rosterDateLabel(melbourneDate(Date.parse(current.weekly.changed_at)))}</p>}
    {!current.weekly && <p>Initial weekly rule applies. Coverage is advisory only.</p>}
    <p>Leave a number blank if not set. Enter 0 when nobody is required. Changes do not modify shifts, clock records or payroll.</p>
    <h3>Weekly Rule</h3>
    <label>Effective from <input type="date" min={today} value={weekDate} disabled={busy} required
      onChange={e => {
        if (isRosterDate(e.target.value) && (!dirty.weekly || confirm("Discard unsaved weekly changes?"))) {
          setWeekDate(e.target.value); setDirty(state => ({ ...state, weekly: false }));
        }
      }} /></label>
    <form key={weeklyKey} onSubmit={e => submit(e, "weekly")} onChange={() => setDirty(state => ({ ...state, weekly: true }))}>
      <div className={styles.staffingGrid}>
        <span /><strong>Day</strong><strong>Night</strong>
        {weekdays.map((day, i) => {
          const target = weeklyRule?.weekly?.[i] ?? initialStaffing[i];
          return <div className={styles.staffingRow} key={day}>
            <span>{day}</span>{numberField(day + "Day", day + " Day", target.day)}
            {numberField(day + "Night", day + " Night", target.night)}
          </div>;
        })}
      </div>
      <button type="submit" disabled={busy || weekDate < today}>Save Weekly Rule</button>
    </form>
    <h3>Date Override</h3>
    <label>Override Date <input type="date" value={date} disabled={busy} required onChange={e => {
      if (isRosterDate(e.target.value) && (!dirty.date || confirm("Discard the unsaved date override?"))) {
        setDate(e.target.value); setDirty(state => ({ ...state, date: false }));
      }
    }} /></label>
    {dayRule.exact?.override && <p>Override in use{dayRule.exact.actor_name ? ` · saved by ${dayRule.exact.actor_name}` : ""}.</p>}
    {Object.keys(previousBrowserOverrides).length > 0 && <details>
      <summary>Previous browser-only settings</summary>
      <p>These values are still on this device. Nothing is uploaded until you save an override.</p>
      <ul>{Object.entries(previousBrowserOverrides).sort(([a], [b]) => a.localeCompare(b))
        .map(([day, value]) => <li key={day}>{rosterDateLabel(day)} · Day {value.day}, Night {value.night}
          {day === date && <button type="button" disabled={busy || !!dayRule.exact?.override} onClick={() => {
            if (confirm("Save this older browser override for this date?")) void save("date", date, value);
          }}>Use This Override</button>}</li>)}</ul>
    </details>}
    <form key={dateKey} onSubmit={e => submit(e, "date")} onChange={() => setDirty(state => ({ ...state, date: true }))}>
      <div className={styles.controls}>
        <label>Day {numberField("overrideDay", "Override Day", dayRule.target.day)}</label>
        <label>Night {numberField("overrideNight", "Override Night", dayRule.target.night)}</label>
        <button type="submit" disabled={busy}>Save Date Override</button>
        {activeDayRule && <button type="button" disabled={busy} onClick={() => {
          if (confirm("Remove this date override and use the weekly rule?")) void save("date", date, null);
        }}>Use Weekly Rule</button>}
      </div>
    </form>
    {busy && <p role="status">Saving…</p>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error} <button type="button" onClick={() => {
      if ((!dirty.weekly && !dirty.date) || confirm("Discard unsaved staffing changes and reload?")) onRefresh();
    }}>Reload Rules</button></p>}
    {changes.some(row => row.kind === "weekly") && <details><summary>Weekly Rule Dates</summary>
      <ul>{changes.filter(row => row.kind === "weekly").sort((a, b) => b.effective_date.localeCompare(a.effective_date))
        .map(row => <li key={row.id}>{rosterDateLabel(row.effective_date)}{row.actor_name ? ` · ${row.actor_name}` : ""}</li>)}</ul>
    </details>}
  </details>;
}
