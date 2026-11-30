import { useState } from "react";
import { DAYS, profileSummary, type Cutoff, type SupplierProfile } from "../../lib/supply/delivery";
import { decimal, validDate } from "../../lib/supply/model";
import styles from "../../styles/Supply.module.css";
import type { Product } from "../../lib/supply/catalog";
import { emailTemplateFields } from "../../lib/supply/order-email";

const emptyCutoff: Cutoff = { mode: "relative", daysBefore: "", weekday: 1, time: "" };
const shortDay = (value: string) => /^\d{1,2}$/.test(value);
const week = ["日", "一", "二", "三", "四", "五", "六"];
function conciseRules(profile?: SupplierProfile) {
  if (!profile) return [];
  const delivery = profile.cadence === "on_demand" ? "按需送货" : profile.cadence === "other" ? profile.scheduleNote :
    profile.days?.length ? `${profile.cadence === "fortnightly" ? "隔周" : ""}${profile.days.map(day => `周${week[day]}`).join("、")}送货` : undefined;
  const cutoff = profile.cutoff;
  const overrides = Object.values(profile.byDay ?? {}).some(Boolean);
  const deadline = cutoff && !overrides ? (cutoff.mode === "weekday" ? `周${week[cutoff.weekday]} ${cutoff.time} 截单` :
    `${cutoff.daysBefore === "0" ? "送货当天" : `送货前 ${cutoff.daysBefore} 天`} ${cutoff.time} 截单`) :
    overrides ? "截单时间随送货日而定" : undefined;
  return [delivery, deadline,
    profile.minimum?.trim() && `最低 ${profile.amountCurrency || "AUD"} ${profile.minimum}`,
    profile.minQuantity?.trim() && profile.minUnit && `最少 ${profile.minQuantity} ${profile.minUnit}`].filter(Boolean);
}
function validate(profile: SupplierProfile) {
  if (profile.url) {
    try { if (!["http:", "https:"].includes(new URL(profile.url).protocol)) throw new Error(); }
    catch { return "Enter an http:// or https:// ordering website."; }
  }
  if (profile.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.email)) return "Check the ordering email address.";
  if (profile.orderEmail?.recipient && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.orderEmail.recipient)) return "Check the email template recipient address.";
  const schedule = profile.cadence === "weekly" || profile.cadence === "fortnightly";
  if (schedule && !profile.days?.length) return "Select at least one delivery day.";
  if (profile.cadence === "fortnightly" && !validDate(profile.anchor ?? "")) return "Choose a date in a known active delivery week.";
  if (profile.effective && !validDate(profile.effective)) return "Check the effective date.";
  if (profile.lead && (!shortDay(profile.lead) || !profile.dayType)) return "Enter a lead time from 0 to 99 and choose the day type.";
  for (const rule of [profile.cutoff, ...Object.values(profile.byDay ?? {})]) {
    if (!rule) continue;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(rule.time) || (rule.mode === "relative" && !shortDay(rule.daysBefore))) {
      return "Complete each cutoff with a time and a valid offset or weekday.";
    }
  }
  if ([profile.minimum, profile.freeAt, profile.freight].some(value => value && decimal(value) === null)) return "Enter non-negative amounts with up to two decimals.";
  if ((profile.minimum || profile.freeAt) && !profile.amountBasis) return "Choose the tax basis for the order thresholds.";
  if (profile.amountCurrency && !/^[A-Z]{3}$/.test(profile.amountCurrency)) return "Use a three-letter threshold currency code, such as AUD.";
  if (profile.minQuantity && (decimal(profile.minQuantity, 3) === null || !profile.minUnit)) return "Enter a valid minimum quantity and its unit.";
  if (profile.minQuantity && (profile.minQuantityScope === "product" && profile.minProductIds?.length !== 1 ||
    profile.minQuantityScope === "group" && !profile.minProductIds?.length)) return "Select the product or group subject to the minimum quantity.";
}

export function SupplierRules({ saved, products, busy, onSave, shared }: { saved?: SupplierProfile; products: Product[]; busy: boolean; onSave: (profile: SupplierProfile) => Promise<boolean>; shared?: boolean }) {
  const [profile, setProfile] = useState<SupplierProfile>(saved ?? { url: "", note: "" });
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const summary = conciseRules(saved);
  const set = (patch: Partial<SupplierProfile>) => { setProfile(previous => ({ ...previous, ...patch })); setError(""); };
  const fields = [
    ["url", "Ordering website", "url"], ["phone", "Ordering phone", "tel"], ["email", "Ordering email", "email"],
    ["other", "Other ordering method", "text"], ["contact", "Contact", "text"], ["effective", "Rules effective date", "date"],
  ] as const;
  return <section className={styles.supplierRules} aria-label="供应商规则">
    <div className={styles.supplierRuleRow}>
      {!!summary.length && <span>{summary.join(" · ")}</span>}
      <details><summary>供应商详情</summary>
        <div className={styles.supplierDetail}>
          {saved ? <>
            {profileSummary(saved) && <p>{profileSummary(saved)}</p>}
            {!![saved.contact, saved.phone, saved.email, saved.other].filter(Boolean).length && <p>{[saved.contact, saved.phone, saved.email, saved.other].filter(Boolean).join(" · ")}</p>}
            {saved.note && <p>{saved.note}</p>}
            {saved.url && <p>订购网站：{saved.url}</p>}
            {saved.effective && <p>规则生效：{saved.effective}</p>}
            {saved.scheduleNote && <p>{saved.scheduleNote}</p>}
            {saved.lead && saved.dayType && <p>提前 {saved.lead} {saved.dayType === "business" ? "个工作日" : "天"}</p>}
            {saved.minQuantity && saved.minUnit && <p>最低数量：{saved.minQuantity} {saved.minUnit} · {saved.minQuantityScope === "product" ? "指定商品" : saved.minQuantityScope === "group" ? "指定商品组" : "整单"}</p>}
            {saved.freight && <p>记录的运费：{saved.amountCurrency || "AUD"} {saved.freight}</p>}
            {saved.amountBasis && <p>金额门槛：{saved.amountBasis === "gross" ? "含 GST" : "未含 GST"}</p>}
            {!!Object.entries(saved.orderEmail ?? {}).filter(([, value]) => value).length && <details><summary>订购邮件模板</summary>
              {emailTemplateFields.map(([field, label]) => saved.orderEmail?.[field] && <p key={field}><strong>{label}：</strong> {saved.orderEmail[field]}</p>)}
            </details>}
          </> : <p>尚未记录供应商规则。</p>}
          <button type="button" disabled={busy} aria-expanded={editing} onClick={() => {
            if (!editing) setProfile(saved ?? { url: "", note: "" });
            setError("");
            setEditing(!editing);
          }}>{editing ? "关闭编辑" : "编辑供应商"}</button>
        </div>
        {editing && <form className={styles.supplierForm} onSubmit={event => {
        event.preventDefault();
        const candidate = { ...profile, url: profile.url.trim(), email: profile.email?.trim(), minUnit: profile.minUnit?.trim(),
          amountCurrency: profile.amountCurrency?.trim().toUpperCase() || "AUD" };
        const issue = validate(candidate);
        if (issue) setError(issue);
        else void onSave(candidate).then(ok => { if (ok) setEditing(false); });
      }}>
        <p>规则将保留在{shared ? "当前门店" : "本浏览器"}，下次选同一供应商可继续用。留空表示待确认。</p>
        <fieldset disabled={busy}>
          <div className={styles.grid}>
            {fields.map(([field, label, type]) => <label key={field}>{label}<input type={type} value={profile[field] ?? ""} onChange={e => set({ [field]: e.target.value })} /></label>)}
            <label>Delivery schedule<select aria-label="Delivery schedule" value={profile.cadence ?? ""} onChange={e => set({ cadence: e.target.value as SupplierProfile["cadence"] })}>
              <option value="">Unconfirmed</option><option value="weekly">Weekly</option><option value="fortnightly">Fortnightly</option>
              <option value="on_demand">By arrangement</option><option value="other">Other</option>
            </select></label>
            <label>Delivery schedule notes<input value={profile.scheduleNote ?? ""} onChange={e => set({ scheduleNote: e.target.value })} /></label>
            {profile.cadence === "fortnightly" && <label>Known delivery week date<input type="date" value={profile.anchor ?? ""} onChange={e => set({ anchor: e.target.value })} /></label>}
            <label>Order lead time<input inputMode="numeric" value={profile.lead ?? ""} onChange={e => set({ lead: e.target.value })} /></label>
            <label>Lead time day type<select aria-label="Lead time day type" value={profile.dayType ?? ""} onChange={e => set({ dayType: e.target.value as SupplierProfile["dayType"] })}>
              <option value="">Unconfirmed</option><option value="calendar">Calendar days</option><option value="business">Business days (Mon–Fri)</option>
            </select></label>
          </div>
          {(profile.cadence === "weekly" || profile.cadence === "fortnightly") && <fieldset>
            <legend>Delivery weekdays</legend>
            <div className={styles.actions}>{DAYS.map((day, index) => <label key={day} className={styles.check}>
              <input type="checkbox" checked={profile.days?.includes(index) ?? false} onChange={e => set({ days: e.target.checked
                ? [...profile.days ?? [], index].sort((a, b) => a - b) : profile.days?.filter(value => value !== index) })} />{day}
            </label>)}</div>
          </fieldset>}
          <CutoffFields label="Default cutoff" rule={profile.cutoff} onChange={cutoff => set({ cutoff })} />
          {profile.days?.map(day => <CutoffFields key={day} label={`${DAYS[day]} delivery cutoff override`}
            rule={profile.byDay?.[day]} onChange={rule => {
              const byDay = { ...profile.byDay };
              if (rule) byDay[day] = rule;
              else delete byDay[day];
              set({ byDay });
            }} />)}
          <div className={styles.grid}>
            {([["minimum", "Minimum order (AUD)"], ["minQuantity", "Minimum quantity"], ["minUnit", "Minimum quantity unit"], ["freeAt", "Free freight from (AUD)"], ["freight", "Freight below threshold (AUD)"]] as const).map(([field, label]) =>
              <label key={field}>{label.replace("(AUD)", `(${profile.amountCurrency || "AUD"})`)}<input value={profile[field] ?? ""} inputMode={field === "minUnit" ? "text" : "decimal"} onChange={e => set({ [field]: e.target.value })} /></label>)}
            <label>Threshold currency<input maxLength={3} value={profile.amountCurrency ?? "AUD"} onChange={e => set({ amountCurrency: e.target.value })} /></label>
            <label>Minimum quantity scope<select value={profile.minQuantityScope ?? "order"} onChange={e =>
              set({ minQuantityScope: e.target.value as SupplierProfile["minQuantityScope"], minProductIds: [] })}>
              <option value="order">Order (matching purchase units only)</option><option value="product">One product</option><option value="group">Selected product group (combined)</option>
            </select></label>
            {profile.minQuantityScope && profile.minQuantityScope !== "order" && <label>Products subject to minimum
              <select multiple={profile.minQuantityScope === "group"} value={profile.minQuantityScope === "group" ? profile.minProductIds ?? [] : profile.minProductIds?.[0] ?? ""}
                onChange={e => set({ minProductIds: Array.from(e.target.selectedOptions).map(option => option.value).filter(Boolean) })}>
                {profile.minQuantityScope === "product" && <option value="">Choose product</option>}
                {products.map(product => <option key={product.id} value={product.id}>{product.code} {product.name} · {product.unit ?? "Unit unknown"}</option>)}
              </select></label>}
            <label>Threshold GST basis<select aria-label="Threshold GST basis" value={profile.amountBasis ?? ""} onChange={e => set({ amountBasis: e.target.value as SupplierProfile["amountBasis"] })}>
              <option value="">Unconfirmed</option><option value="net">Ex GST</option><option value="gross">Incl GST</option>
            </select></label>
            <label>Additional supplier notes<textarea value={profile.note} onChange={e => set({ note: e.target.value })} /></label>
          </div>
          <p>Threshold amounts use merchandise only, before freight and discounts. Free-freight thresholds do not block ordering.</p>
          <details><summary>订购邮件模板</summary>
            <p>English by default. Optional placeholders: {"{supplier}, {reference}, {deliveryDate}, {shop}"}. The current draft’s delivery details and items are appended automatically.</p>
            <div className={styles.grid}>{emailTemplateFields.map(([field, label]) => {
              const change = (value: string) => set({ orderEmail: { ...profile.orderEmail, [field]: value } });
              return <label key={field}>{label}{["body", "address", "signature", "instructions"].includes(field)
                ? <textarea aria-label={label} rows={3} maxLength={2000} value={profile.orderEmail?.[field] ?? ""} onChange={e => change(e.target.value)} />
                : <input maxLength={300} type={field === "recipient" ? "email" : "text"} value={profile.orderEmail?.[field] ?? ""} onChange={e => change(e.target.value)} />}
            </label>;
            })}</div>
          </details>
          {error && <p role="alert" className={styles.error}>{error}</p>}
          <button className={styles.primary} type="submit">保存供应商</button>
        </fieldset>
        </form>}
      </details>
    </div>
  </section>;
}

function CutoffFields({ label, rule, onChange }: { label: string; rule?: Cutoff; onChange: (rule?: Cutoff) => void }) {
  return <fieldset className={styles.line}>
    <legend>{label} · Melbourne time</legend>
    <div className={styles.grid}>
      <label>Rule<select aria-label={`${label} rule`} value={rule?.mode ?? ""} onChange={e => onChange(e.target.value
        ? { ...emptyCutoff, ...rule, mode: e.target.value as Cutoff["mode"] } : undefined)}>
        <option value="">Unconfirmed / use default</option><option value="relative">Days before delivery</option><option value="weekday">Previous named weekday</option>
      </select></label>
      {rule?.mode === "relative" && <label>Calendar days before<input aria-label={`${label} days before`} inputMode="numeric" value={rule.daysBefore} onChange={e => onChange({ ...rule, daysBefore: e.target.value })} /></label>}
      {rule?.mode === "weekday" && <label>Cutoff weekday<select aria-label={`${label} weekday`} value={rule.weekday} onChange={e => onChange({ ...rule, weekday: Number(e.target.value) })}>
        {DAYS.map((day, index) => <option value={index} key={day}>{day}</option>)}
      </select></label>}
      {rule && <label>Cutoff time<input aria-label={`${label} time`} type="time" value={rule.time} onChange={e => onChange({ ...rule, time: e.target.value })} /></label>}
    </div>
  </fieldset>;
}
