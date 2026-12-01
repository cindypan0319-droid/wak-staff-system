import { useState } from "react";
import { addDays, deliveryCheck, melbourneDay, requestedDeliveryIssue, type SupplierProfile } from "../../lib/supply/delivery";
import { validDate } from "../../lib/supply/model";
import { LocalDialog } from "./PhotoGallery";
import styles from "../../styles/Supply.module.css";

const days = ["一", "二", "三", "四", "五", "六", "日"];
const dayLabel = new Intl.DateTimeFormat("zh-CN", { timeZone: "UTC", weekday: "long" });
const asDate = (date: string) => new Date(`${date}T00:00:00Z`);
const monthOf = (date: string) => date.slice(0, 7) + "-01";
const shiftMonth = (date: string, offset: number) => {
  const value = asDate(date);
  value.setUTCMonth(value.getUTCMonth() + offset);
  return value.toISOString().slice(0, 10);
};

export function DeliveryCalendar({ value, profile, now, disabled, onChange }: {
  value: string; profile?: SupplierProfile; now: Date; disabled: boolean; onChange: (date: string) => void;
}) {
  const [month, setMonth] = useState<string>();
  const [openedAt, setOpenedAt] = useState<Date>();
  const current = month && openedAt && openedAt > now ? openedAt : now;
  const today = melbourneDay(current);
  const issue = requestedDeliveryIssue(profile, value, current);
  const selected = validDate(value) ? `${value} · ${dayLabel.format(asDate(value))}` : value;
  const first = month ? addDays(month, -((asDate(month).getUTCDay() + 6) % 7)) : "";
  const dates = month ? Array.from({ length: 42 }, (_, i) => addDays(first, i)) : [];
  const blockedDates = new Map(dates.filter(date => date.slice(0, 7) === month?.slice(0, 7))
    .map(date => [date, requestedDeliveryIssue(profile, date, current)] as const)
    .filter((entry): entry is readonly [string, string] => !!entry[1]));
  const monthHasUnknownRules = dates.some(date => date.slice(0, 7) === month?.slice(0, 7) && date >= today && !deliveryCheck(profile, date, current).known);
  return <div>
    <span className={styles.fieldTitle}>希望送货日期</span>
    <button type="button" aria-label={selected ? `希望送货日期：${selected}` : "选择希望送货日期"} className={styles.calendarTrigger}
      disabled={disabled} onClick={() => {
        const instant = new Date(), currentDay = melbourneDay(instant);
        setOpenedAt(instant); setMonth(monthOf(validDate(value) && value >= currentDay ? value : currentDay));
      }}>
      <svg aria-hidden="true" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.75"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18"/></svg>
      {selected || "选择日期"}
    </button>
    {issue ? <p className={styles.ruleWarning}>原日期已保留：{issue}请重新选择后再保存或下单。</p> :
      value && !deliveryCheck(profile, value, now).known && <small className={styles.muted}>供应商规则尚未完整核实，请实际确认送货日。</small>}
    {month && <LocalDialog title="选择希望送货日期" closeLabel="关闭" onClose={() => setMonth(undefined)}>
      <div className={styles.calendarHeader}>
        <button type="button" disabled={month <= monthOf(today)} aria-label="上个月" onClick={() => setMonth(shiftMonth(month, -1))}>‹</button>
        <strong aria-live="polite">{Number(month.slice(0, 4))} 年 {Number(month.slice(5, 7))} 月</strong>
        <button type="button" aria-label="下个月" onClick={() => setMonth(shiftMonth(month, 1))}>›</button>
      </div>
      <div className={styles.calendarGrid} aria-label="墨尔本送货日历">
        {days.map(day => <span key={day}>周{day}</span>)}
        {dates.map(date => {
          if (date.slice(0, 7) !== month.slice(0, 7)) return <span key={date} aria-hidden="true" />;
          const reason = blockedDates.get(date);
          return <button key={date} disabled={disabled || !!reason} type="button" title={reason ?? undefined}
            aria-current={date === today ? "date" : undefined} aria-pressed={date === value}
            aria-label={`${date} ${dayLabel.format(asDate(date))}${reason ? "：" + reason : ""}`}
            onClick={() => { if (!requestedDeliveryIssue(profile, date, new Date())) { onChange(date); setMonth(undefined); } }}>
            {Number(date.slice(8))}
          </button>;
        })}
      </div>
      <p className={styles.muted}>按墨尔本时间。灰色日期不可选：日期已过、当天不送货、提前期不足或已截单。</p>
      {blockedDates.size > 0 && <details><summary>查看日期不可选的具体原因</summary>
        <ul>{[...blockedDates].map(([date, reason]) => <li key={date}>{date}：{reason}</li>)}</ul>
      </details>}
      {monthHasUnknownRules && <p className={styles.muted}>部分供应商规则尚未核实；可选日期不代表供应商已确认送货。</p>}
      {!!value && <button type="button" onClick={() => { onChange(""); setMonth(undefined); }}>清除日期</button>}
    </LocalDialog>}
  </div>;
}
