import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  isRosterDate, melbourneTime, rosterDateLabel, rosterShiftTimes, shiftsPresets, staffingCoverage,
  type RosterShift, type StaffingTarget,
} from "../lib/rosterCalendar";
import { saveRosterShift } from "../lib/saveRosterShift";
import styles from "./RosterControls.module.css";

export function RosterDateNav({ date, end, dayView, onShift, onPick, onToday, disabled }: {
  date: string; end: string; dayView: boolean; onShift: (days: number) => void; onPick: (date: string) => void;
  onToday: () => void; disabled?: boolean;
}) {
  return <div className={styles.navigation}>
    <strong className={styles.dateLabel}>{rosterDateLabel(date)}{end !== date ? ` – ${rosterDateLabel(end)}` : ""}</strong>
    <div className={styles.controls}>
      <button type="button" disabled={disabled} onClick={() => onShift(dayView ? -1 : -7)}>{dayView ? "Previous Day" : "Previous Week"}</button>
      <button type="button" disabled={disabled} onClick={onToday}>{dayView ? "Today" : "This Week"}</button>
      <button type="button" disabled={disabled} onClick={() => onShift(dayView ? 1 : 7)}>{dayView ? "Next Day" : "Next Week"}</button>
      {dayView && <input aria-label="Choose Date" type="date" value={date} disabled={disabled}
        onChange={e => { if (isRosterDate(e.target.value)) onPick(e.target.value); }} />}
    </div>
  </div>;
}

export function CoverageSummary({ date, rows, target, compact = false }: {
  date: string; rows: RosterShift[]; target: StaffingTarget; compact?: boolean;
}) {
  return <div className={compact ? styles.coverageCompact : styles.coverage} aria-label="Staffing coverage">
    {staffingCoverage(date, rows, target).map(({ label, needed, min, max, exceptions }) => {
      const tone = needed === null ? "unset" : min < needed ? "short" : max > needed ? "excess" : "enough";
      const status = needed === null ? "Not set" : tone === "short" ? `Short ${needed - min}` :
        tone === "excess" ? `Over by ${max - needed}` : "Covered";
      const count = min === max ? min : `${min}–${max}`;
      const caption = <strong>{label} {count}/{needed ?? "—"} · {status}</strong>;
      return <div key={label} data-tone={tone}>
        {needed !== null && exceptions.length ? <details>
          <summary>{caption}</summary>
          <ul>{exceptions.map(interval => <li key={interval.start}>
            {melbourneTime(interval.start)}–{melbourneTime(interval.end)} · {interval.count < needed ? "Short" : "Over by"} {Math.abs(interval.count - needed)}
          </li>)}</ul>
        </details> : caption}
      </div>;
    })}
  </div>;
}

export type RosterStaff = { id: string; name: string };
export function ShiftPresets({ selected, onSelect, disabled }: {
  selected: string; onSelect: (label: string) => void; disabled?: boolean;
}) {
  return <div className={styles.presets} aria-label="Shift presets">
    {shiftsPresets.map(({ label, start, end }) => <button key={label} type="button" aria-pressed={selected === label}
      disabled={disabled} onClick={() => onSelect(label)}><strong>{label}</strong><span>{start}–{end}</span></button>)}
    <button type="button" aria-pressed={selected === "custom"} disabled={disabled} onClick={() => onSelect("custom")}>Custom</button>
  </div>;
}

export function CreateRosterShift({ date, staff, initialStaff, cover, unavailable, onClose, onSaved }: {
  date: string; staff: RosterStaff[]; initialStaff?: string;
  cover?: { id: number; staffName: string; start: string; end: string };
  unavailable?: (staffId: string, start: string, end: string) => string | null;
  onClose: () => void; onSaved: (message: string) => Promise<void> | void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const lock = useRef(false);
  const [staffId, setStaffId] = useState(initialStaff ?? "");
  const [choice, setChoice] = useState(cover ? "full-cover" : "");
  const [start, setStart] = useState(cover?.start ?? "17:00");
  const [end, setEnd] = useState(cover?.end ?? "21:00");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const name = staff.find(person => person.id === staffId)?.name;
  const dirty = staffId !== (initialStaff ?? "") || (cover
    ? start !== cover.start || end !== cover.end || choice !== "full-cover" : !!choice);
  const range = choice ? rosterShiftTimes(date, start, end) : null;
  const conflict = name && range ? unavailable?.(staffId, range.startISO, range.endISO) : null;
  useEffect(() => { ref.current?.showModal(); }, []);
  useEffect(() => {
    const protect = (e: BeforeUnloadEvent) => { if (dirty || saving) e.preventDefault(); };
    window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, [dirty, saving]);
  function close() {
    if (!lock.current && (!dirty || window.confirm("Discard this unsaved shift?"))) onClose();
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (lock.current || !name || !range) return;
    lock.current = true;
    setSaving(true);
    setError("");
    let body;
    try {
      body = await saveRosterShift({ date, staffId, start, end, ...(cover ? { coverShiftId: cover.id } : {}) });
    } catch (cause) {
      lock.current = false;
      setSaving(false);
      setError(cause instanceof Error ? cause.message : "Unable to save the shift.");
      return;
    }
    onClose();
    await onSaved(body.duplicate ? "This shift already exists. No duplicate was created." :
      cover ? "Cover saved. Clock records were not changed." : "Shift created.");
  }
  return <dialog ref={ref} className={styles.dialog} aria-labelledby="roster-create-title"
    onCancel={e => { e.preventDefault(); close(); }}>
    <form className={styles.form} onSubmit={submit}>
      <header><h2 id="roster-create-title">{cover ? "Arrange Cover" : "Add Shift"}</h2>
        <button type="button" disabled={saving} onClick={close}>Close</button></header>
      <p className={styles.dateLabel}>{rosterDateLabel(date)} · Melbourne</p>
      {cover && <p>Original shift: {cover.staffName} · {cover.start}–{cover.end}. This does not create or change a clock record.</p>}
      <label>Employee<select aria-label="Employee" value={staffId} onChange={e => setStaffId(e.target.value)} required disabled={saving}>
        <option value="">Select employee</option>
        {staff.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}
      </select></label>
      {cover ? <div className={styles.controls}>
        <button type="button" aria-pressed={choice === "full-cover"} disabled={saving} onClick={() => {
          setChoice("full-cover"); setStart(cover.start); setEnd(cover.end);
        }}>Whole Shift</button>
        <button type="button" aria-pressed={choice === "custom"} disabled={saving} onClick={() => setChoice("custom")}>Specific Times</button>
      </div> : <ShiftPresets selected={choice} disabled={saving} onSelect={label => {
        setChoice(label);
        const preset = shiftsPresets.find(item => item.label === label);
        if (preset) { setStart(preset.start); setEnd(preset.end); }
      }} />}
      {choice === "custom" && <div className={styles.customTimes}>
        <label>Start time<input type="time" value={start} onChange={e => setStart(e.target.value)} disabled={saving} required /></label>
        <label>End time<input type="time" value={end} onChange={e => setEnd(e.target.value)} disabled={saving} required /></label>
      </div>}
      {name && range && <div className={styles.preview}>{name} · {rosterDateLabel(date)} · {start}–{end}{end < start ? " (next day)" : ""}</div>}
      {conflict && <p role="status">{conflict}. You must confirm before saving an overlap.</p>}
      {choice && start && end && !range && <p role="alert">Use different times and avoid ambiguous daylight-saving times.</p>}
      {error && <p role="alert">{error}</p>}
      <button className={styles.primary} type="submit" disabled={!name || !range || saving}>
        {saving ? "Saving…" : cover ? "Save Cover" : "Create Shift"}
      </button>
    </form>
  </dialog>;
}
