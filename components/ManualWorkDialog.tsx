import { useEffect, useRef, useState, type FormEvent } from "react";
import { supabase } from "../lib/supabaseClient";
import { changeManualWork } from "../lib/manualWork";
import { isRosterDate, melbourneDate, rosterDateLabel, rosterShiftTimes, shiftsPresets } from "../lib/rosterCalendar";
import { ShiftPresets, type RosterStaff } from "./RosterControls";
import styles from "./RosterControls.module.css";

export default function ManualWorkDialog({ date: initialDate, staff, initialStaff, shift, onClose, onSave }: {
  date: string; staff: RosterStaff[]; initialStaff?: string;
  shift?: { id: number; start: string; end: string; cover?: boolean };
  onClose: () => void; onSave: (date: string) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const lock = useRef(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [date, setDate] = useState(initialDate);
  const [employee, setEmployee] = useState(initialStaff ?? "");
  const [start, setStart] = useState(shift?.start ?? "");
  const [end, setEnd] = useState(shift?.end ?? "");
  const [reason, setReason] = useState(shift?.cover ? "Worked the cover shift without a device clock." : "");
  const choice = shiftsPresets.find(preset => preset.start === start && preset.end === end)?.label ?? "custom";
  const [custom, setCustom] = useState(choice === "custom");
  const selected = staff.find(person => person.id === employee);
  const times = isRosterDate(date) ? rosterShiftTimes(date, start, end) : null;
  const complete = !!times && melbourneDate(Date.parse(times.endISO)) === date && Date.parse(times.endISO) <= Date.now();
  const outsideCover = !!shift?.cover && (start < shift.start || end > shift.end);
  useEffect(() => { ref.current?.showModal(); }, []);
  useEffect(() => {
    const protect = (event: BeforeUnloadEvent) => { if (dirty || saving) event.preventDefault(); };
    window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, [dirty, saving]);
  function close() {
    if (!lock.current && (!dirty || window.confirm("Discard this unsaved work record?"))) onClose();
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (lock.current || !selected || !complete || outsideCover || !reason.trim()) return;
    lock.current = true;
    setSaving(true);
    setError("");
    try {
      await changeManualWork(supabase, { action: "add", staffId: employee, date, start, end, reason, shiftId: shift?.id });
    } catch (err) {
      lock.current = false;
      setSaving(false);
      setError(err instanceof Error ? err.message : "Could not save the work record.");
      return;
    }
    onClose();
    onSave(date);
  }
  return <dialog ref={ref} className={styles.dialog} aria-labelledby="manual-work-title"
    onCancel={event => { event.preventDefault(); close(); }}>
    <form className={styles.form} onChange={() => setDirty(true)} onSubmit={submit}>
      <header><h2 id="manual-work-title">{shift?.cover ? "Record Cover Without Clock" : "Add Work Record"}</h2><button type="button" disabled={saving} onClick={close}>Close</button></header>
      <p>{shift?.cover
        ? "This records actual work against the existing cover shift. It does not create a new shift or a device clock. After approval, payroll uses the recorded time instead of the roster estimate."
        : "This is a manual attendance record. It does not create a shift or a device clock. It counts towards payroll only after approval."}</p>
      <label>Employee<select aria-label="Employee" value={employee} onChange={e => setEmployee(e.target.value)} disabled={!!shift || saving} required>
        <option value="">Select employee</option>
        {staff.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}
      </select></label>
      <label>Work date (Melbourne)<input type="date" max={melbourneDate()} value={date}
        onChange={e => setDate(e.target.value)} required disabled={!!shift || saving} /></label>
      <ShiftPresets selected={custom ? "custom" : choice} disabled={saving} onSelect={label => {
        setDirty(true);
        const preset = shiftsPresets.find(item => item.label === label);
        setCustom(!preset);
        if (preset) { setStart(preset.start); setEnd(preset.end); }
      }} />
      {custom && <div className={styles.customTimes}>
        <label>Actual start<input type="time" value={start} onChange={e => setStart(e.target.value)} disabled={saving} required /></label>
        <label>Actual end<input type="time" value={end} onChange={e => setEnd(e.target.value)} disabled={saving} required /></label>
      </div>}
      {start && end && !complete && <p role="alert">Enter completed work within one Melbourne date. Split overnight work by date.</p>}
      {start && end && outsideCover && <p role="alert">Enter times within the cover shift ({shift.start}–{shift.end}).</p>}
      <label>Reason<textarea rows={3} maxLength={500} value={reason} onChange={e => setReason(e.target.value)} disabled={saving} required /></label>
      {complete && selected && <div className={styles.preview}>{selected.name} · {rosterDateLabel(date)} · {start}–{end}</div>}
      {error && <p role="alert">{error}</p>}
      <button type="submit" className={styles.primary} disabled={!complete || outsideCover || !selected || !reason.trim() || saving}>
        {saving ? "Saving…" : "Save for Review"}
      </button>
    </form>
  </dialog>;
}
