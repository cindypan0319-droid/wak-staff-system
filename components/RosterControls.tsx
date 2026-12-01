import { useEffect, useRef, useState, type FormEvent } from "react";
import { supabase } from "../lib/supabaseClient";
import {
  defaultStaffing, isRosterDate, melbourneTime, rosterDateLabel, rosterShiftTimes, shiftsPresets, staffingCoverage,
  type RosterShift, type StaffingTarget,
} from "../lib/rosterCalendar";
import styles from "./RosterControls.module.css";

export function RosterDateNav({ date, end, onShift, onPick, onToday, disabled }: {
  date: string; end?: string; onShift: (days: number) => void; onPick: (date: string) => void;
  onToday: () => void; disabled?: boolean;
}) {
  return <div className={styles.navigation}>
    <strong className={styles.dateLabel}>{rosterDateLabel(date)}{end && end !== date ? ` — ${rosterDateLabel(end)}` : ""}</strong>
    <div className={styles.controls}>
      {([[-7, "上一周"], [-1, "上一天"], [1, "下一天"], [7, "下一周"]] as const).map(([n, name]) =>
        <button type="button" key={n} disabled={disabled} onClick={() => onShift(n)}>{name}</button>)}
      <button type="button" disabled={disabled} onClick={onToday}>今天</button>
      <input aria-label="选择日期" type="date" value={date} disabled={disabled}
        onChange={e => { if (isRosterDate(e.target.value)) onPick(e.target.value); }} />
    </div>
  </div>;
}

const eventName = "wak-roster-staffing-config";
function validTarget(value: StaffingTarget) {
  return [value?.day, value?.night].every(n => Number.isInteger(n) && n >= 0 && n <= 99);
}
export function useStaffingTargets(store: string) {
  const key = `wak-roster-coverage:${store}`;
  const [targets, setTargets] = useState<Record<string, StaffingTarget>>({});
  useEffect(() => {
    function load() {
      try {
        const obj = JSON.parse(localStorage.getItem(key) ?? "{}");
        setTargets(Object.fromEntries(Object.entries(obj ?? {}).filter(([date, value]) =>
          isRosterDate(date) && validTarget(value as StaffingTarget))) as Record<string, StaffingTarget>);
      } catch { setTargets({}); }
    }
    load();
    window.addEventListener(eventName, load);
    window.addEventListener("storage", load);
    return () => {
      window.removeEventListener(eventName, load);
      window.removeEventListener("storage", load);
    };
  }, [key]);
  return {
    targets,
    save(date: string, target: StaffingTarget | null) {
      const next = { ...targets };
      if (target) {
        if (!validTarget(target)) throw new Error("人数须为 0–99 的整数。");
        next[date] = target;
      } else { delete next[date]; }
      localStorage.setItem(key, JSON.stringify(next));
      window.dispatchEvent(new Event(eventName));
    },
  };
}

export function CoverageSummary({ date, rows, target, compact = false }: {
  date: string; rows: RosterShift[]; target?: StaffingTarget; compact?: boolean;
}) {
  const segments = staffingCoverage(date, rows, target);
  return <div className={compact ? styles.coverageCompact : styles.coverage} aria-label="排班覆盖">
    {segments.map(segment => {
      const { label, needed, min, max, exceptions } = segment;
      const tone = min < needed ? "short" : max > needed ? "excess" : "enough";
      const status = tone === "short" ? `缺 ${needed - min} 人` : tone === "excess" ? `多 ${max - needed} 人` : "足够";
      return <div key={label} data-tone={tone}>
        <strong>{label} {min === max ? min : `${min}–${max}`}/{needed} · {status}</strong>
        <span className={styles.sr}>，已排 {min === max ? min : `${min} 到 ${max}`} 人，需要 {needed} 人</span>
        {exceptions.length && !(exceptions.length === 1 && min === max) ?
          <ul>{exceptions.map(interval => <li key={interval.start}>
            {melbourneTime(interval.start)}–{melbourneTime(interval.end)} {interval.count < needed ? "缺" : "多"} {Math.abs(interval.count - needed)} 人
          </li>)}</ul> : null}
      </div>;
    })}
  </div>;
}

export function StaffingOverride({ date, target, onSave, onDirtyChange }: {
  date: string; target?: StaffingTarget; onSave: (target: StaffingTarget | null) => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const value = target ?? defaultStaffing(date);
  const [notice, setNotice] = useState("");
  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const entries = new FormData(e.currentTarget);
    try {
      onSave({ day: Number(entries.get("day")), night: Number(entries.get("night")) });
      onDirtyChange(false);
      setNotice("已保存当日需求。");
    } catch { setNotice("无法保存设置，原有需求未更改。"); }
  }
  return <details className={styles.staffing}><summary>{target ? "当日需求（已调整）" : "调整当日需求"}</summary>
    <p>仅作为排班提示，保存在当前浏览器，不影响考勤或工资。</p>
    <form key={`${date}:${value.day}:${value.night}`} onSubmit={save} onChange={() => onDirtyChange(true)}>
      <label>Day <input required type="number" inputMode="numeric" min={0} max={99} name="day" defaultValue={value.day} /></label>
      <label>Night <input required type="number" inputMode="numeric" min={0} max={99} name="night" defaultValue={value.night} /></label>
      <button type="submit">保存需求</button>
      {target && <button type="button" onClick={() => {
        try { onSave(null); onDirtyChange(false); setNotice("已恢复默认需求。"); }
        catch { setNotice("无法保存设置，原有需求未更改。"); }
      }}>恢复默认</button>}
    </form>
    {notice && <p role="status">{notice}</p>}
  </details>;
}

export type RosterStaff = { id: string; name: string };
export function ShiftPresets({ selected, onSelect, disabled }: {
  selected: string; onSelect: (label: string) => void; disabled?: boolean;
}) {
  return <div className={styles.presets} aria-label="快捷班次">
    {shiftsPresets.map(({ label, start, end }) => <button key={label} type="button" aria-pressed={selected === label}
      disabled={disabled} onClick={() => onSelect(label)}><strong>{label}</strong><span>{start}–{end}</span></button>)}
    <button type="button" aria-pressed={selected === "custom"} disabled={disabled} onClick={() => onSelect("custom")}>自定义时间</button>
  </div>;
}

export function CreateRosterShift({ date, staff, initialStaff, source, cover, unavailable, onClose, onSaved }: {
  date: string; staff: RosterStaff[]; initialStaff?: string; source: "roster" | "clock";
  cover?: { id: number; staffName: string; start: string; end: string };
  unavailable?: (staffId: string, start: string, end: string) => boolean;
  onClose: () => void; onSaved: (message: string) => Promise<void> | void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const lock = useRef(false);
  const [staffId, setStaffId] = useState(initialStaff ?? "");
  const [choice, setChoice] = useState(cover ? "custom" : "");
  const [start, setStart] = useState(cover ? "" : "17:00");
  const [end, setEnd] = useState(cover ? "" : "21:00");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const staffName = staff.find(person => person.id === staffId)?.name;
  const dirty = staffId !== (initialStaff ?? "") || (cover
    ? !!(start || end)
    : !!choice);
  const range = choice ? rosterShiftTimes(date, start, end) : null;
  const overnight = end < start;
  useEffect(() => { ref.current?.showModal(); }, []);
  useEffect(() => {
    function protect(event: BeforeUnloadEvent) { if (dirty || saving) event.preventDefault(); }
    window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, [dirty, saving]);
  function close() {
    if (lock.current) return;
    if (!dirty || window.confirm("班次尚未保存。要放弃并关闭吗？")) onClose();
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (lock.current || !staffName || !range) return;
    lock.current = true;
    setSaving(true);
    setError("");
    let message: string;
    try {
      const { data } = await supabase.auth.getSession();
      if (!data.session?.access_token) throw new Error("请重新登录后保存。");
      const result = await fetch("/api/manager/roster-shifts", {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session.access_token}` },
        body: JSON.stringify({ date, staffId, start, end, source, ...(cover ? { coverShiftId: cover.id } : {}) }),
      });
      const body = await result.json();
      if (!result.ok) throw new Error(body.error ?? "保存失败，请重试。");
      message = body.duplicate ? "此班次已在列表中，未重复创建。" : cover ? "替班已登记，未修改打卡。" : "班次已创建。";
    } catch (cause) {
      lock.current = false;
      setSaving(false);
      setError(cause instanceof Error ? cause.message : "保存失败，请重试。");
      return;
    }
    onClose();
    await onSaved(message);
  }
  return <dialog ref={ref} className={styles.dialog} aria-labelledby="roster-create-title"
    onCancel={event => { event.preventDefault(); close(); }}>
    <form className={styles.form} onSubmit={submit}>
      <header><h2 id="roster-create-title">{cover ? "登记部分替班" : "添加班次"}</h2><button type="button" disabled={saving} onClick={close}>关闭</button></header>
      <p className={styles.dateLabel}>{rosterDateLabel(date)} · Melbourne</p>
      {cover && <p>原班次：{cover.staffName} · {cover.start}–{cover.end}。只登记排班，不创建或关联打卡。</p>}
      <label>员工<select aria-label="员工" value={staffId} onChange={e => setStaffId(e.target.value)} required disabled={saving}>
        <option value="">选择员工</option>
        {staff.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}
      </select></label>
      {!cover && <ShiftPresets selected={choice} disabled={saving} onSelect={label => {
        setChoice(label);
        const preset = shiftsPresets.find(item => item.label === label);
        if (preset) { setStart(preset.start); setEnd(preset.end); }
      }} />}
      {choice === "custom" && <div className={styles.customTimes}>
        <label>开始时间<input type="time" value={start} onChange={e => setStart(e.target.value)} disabled={saving} required /></label>
        <label>结束时间<input type="time" value={end} onChange={e => setEnd(e.target.value)} disabled={saving} required /></label>
      </div>}
      {staffName && range && <div className={styles.preview}>{staffName} · {rosterDateLabel(date)} · {start}–{end}{overnight ? "（次日）" : ""}</div>}
      {staffName && range && unavailable?.(staffId, range.startISO, range.endISO) &&
        <p role="status">该员工的不可用时间与班次重叠，请核对后再创建。</p>}
      {choice && start && end && !range && <p role="alert">请检查班次时间：开始和结束不能相同，也不能使用有歧义的夏令时。</p>}
      {error && <p role="alert">{error}</p>}
      <button className={styles.primary} type="submit" disabled={!staffName || !range || saving}>{saving ? "保存中…" : "确认创建"}</button>
    </form>
  </dialog>;
}
