import { useId, useState, type ReactNode } from "react";
import { freightTerms, minimumCurrency, orderChannels, supplierChannels, supplierFreightMode, supplierMinimumMode,
  type Cutoff, type FreightMode, type MinimumMode, type SupplierProfile } from "../../lib/supply/delivery";
import { canonical } from "../../lib/supply/model";
import { cutoffText, orderingLabels, supplierSettingsIssues, supplierSettingsReport, weekdaysZh } from "../../lib/supply/supplier-settings";
import { purchaseUnitLabel } from "../../lib/supply/unit-label";
import type { Product } from "../../lib/supply/catalog";
import { SupplierEmailTemplate } from "./SupplierEmailTemplate";
import styles from "../../styles/Supply.module.css";

type Props = { supplier: string; saved?: SupplierProfile; products: Product[]; busy: boolean;
  onSave: (profile: SupplierProfile) => Promise<boolean>; shared?: boolean };
type Errors = Record<string, string>;
const blankProfile = (): SupplierProfile => ({ url: "", note: "" });
const basicCutoff: Cutoff = { mode: "relative", daysBefore: "", weekday: -1, time: "" };
const currencyOptions = ["AUD", "NZD", "USD", "EUR", "GBP", "CNY"];
const hours = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, "0"));
const minutes = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, "0"));
const methods = { url: "网站地址", phone: "订购电话", email: "订购邮箱", other: "其他下单方式" };
const hasAmount = (mode: MinimumMode) => mode === "amount" || mode === "both";
const hasQuantity = (mode: MinimumMode) => mode === "quantity" || mode === "both";

export function SupplierRules({ supplier, saved, products, busy, onSave, shared }: Props) {
  const [editing, setEditing] = useState(false);
  const report = saved ? supplierSettingsReport(saved, products, new Date()) : null;
  return <section className={styles.supplierRules} aria-label="供应商规则">
    <div className={styles.supplierRuleRow}>
      {!!report?.short.length && <span>{report.short.join(" · ")}</span>}
      <details><summary>供应商详情</summary>
        <div className={styles.supplierDetail}>
          {report && !editing ? <ExecutionSummary report={report} /> : !saved && !editing && <p>尚未记录供应商规则。</p>}
          {saved && !editing && <details className={styles.settingsContacts}><summary>联系方式与补充说明</summary>
            {supplierChannels(saved).map(channel => <p key={channel}>{methods[channel]}：{saved[channel]}</p>)}
            {saved.contact && <p>联系人：{saved.contact}</p>}
            {saved.note && <p>{saved.note}</p>}
            {saved.scheduleNote && <p>{saved.scheduleNote}</p>}
            {saved.effective && <p>规则生效：{saved.effective}</p>}
          </details>}
          <button type="button" disabled={busy} aria-expanded={editing} onClick={() => setEditing(!editing)}>
            {editing ? "关闭编辑" : "编辑供应商"}
          </button>
          <SupplierEmailTemplate supplier={supplier} saved={saved} busy={busy} onSave={orderEmail =>
            onSave({ ...blankProfile(), ...saved, orderEmail })} />
        </div>
        {editing && <SupplierRuleForm saved={saved} products={products} busy={busy} shared={shared} onSave={async profile => {
          const ok = await onSave({ ...profile, orderEmail: saved?.orderEmail });
          if (ok) setEditing(false);
          return ok;
        }} />}
      </details>
    </div>
  </section>;
}

function ExecutionSummary({ report }: { report: ReturnType<typeof supplierSettingsReport> }) {
  return <section className={styles.ruleExecution} aria-label="执行摘要">
    <h3>按当前填写，系统将这样执行</h3>
    <p>{report.schedule} · {report.cutoff}</p>
    {report.overrides.length > 0 && <p>单独截单：{report.overrides.map(([day, rule]) => `${weekdaysZh[Number(day)]}送货 → ${cutoffText(rule)}`).join("；")}</p>}
    <p><strong>{report.example}</strong></p>
    {report.blockers.length > 0 && <p className={styles.ruleWarning}>这个日期现在不可选：{report.blockers.join(" ")}</p>}
    {report.amount && <p>{report.amount}。</p>}
    {report.savedAmountTerms && <p>{report.savedAmountTerms}</p>}
    {report.quantity && <p>{report.quantity}</p>}
    {report.hasQuantity && (report.included.length ? <details><summary>查看计入最低数量的 {report.included.length} 项商品</summary>
      <ul>{report.included.map(product => <li key={product.id}>{product.name} · {purchaseUnitLabel(product.unit)}</li>)}</ul>
    </details> : <p>目前没有符合所选单位和范围的商品。</p>)}
    {report.minimumNote && <p>{report.minimumNote}。</p>}
    <p>{report.freightNote}。免运费门槛不影响是否能下单。</p>
    {report.pending.length > 0 && <p><strong>仍待核对：</strong>{report.pending.join("；")}。</p>}
    <small>这是按表单推算的结果，不代表供应商已核实或承诺送货。</small>
  </section>;
}

function Field({ label, error, children }: { label: string; error?: string; children: (attrs: { id: string; "aria-invalid"?: true; "aria-describedby"?: string }) => ReactNode }) {
  const id = useId();
  return <div className={styles.ruleField}>
    <label htmlFor={id}>{label}</label>
    {children({ id, "aria-invalid": error ? true : undefined, "aria-describedby": error ? id + "-error" : undefined })}
    {error && <small id={id + "-error"} className={styles.error}>{error}</small>}
  </div>;
}

function CurrencyField({ label, value, error, onChange }: { label: string; value: string; error?: string; onChange: (value: string) => void }) {
  const [other, setOther] = useState(!!value && !currencyOptions.includes(value));
  const [custom, setCustom] = useState(other ? value : "");
  return <Field label={label} error={error}>{attrs => <>
    <select {...attrs} value={other ? "__other" : value} onChange={event => {
      const value = event.target.value;
      setOther(value === "__other"); onChange(value === "__other" ? custom : value);
    }}>
      <option value="">暂不确定</option>{currencyOptions.map(code => <option key={code}>{code}</option>)}<option value="__other">其他币种</option>
    </select>
    {other && <input aria-label={label + "（自定义）"} maxLength={3} value={custom}
      onChange={event => { const value = event.target.value.toUpperCase(); setCustom(value); onChange(value); }} />}
  </>}</Field>;
}

function GstField({ label, value, onChange }: { label: string; value: SupplierProfile["amountBasis"]; onChange: (value: SupplierProfile["amountBasis"]) => void }) {
  return <Field label={label}>{attrs => <select {...attrs} value={value ?? ""} onChange={event => onChange(event.target.value as SupplierProfile["amountBasis"])}>
    <option value="">暂不确定</option><option value="gross">含 GST</option><option value="net">不含 GST</option>
  </select>}</Field>;
}

function SupplierRuleForm({ saved, products, busy, shared, onSave }: Omit<Props, "supplier">) {
  const [profile, setProfile] = useState<SupplierProfile>(() => saved ?? blankProfile());
  const [attempted, setAttempted] = useState(false);
  const [failure, setFailure] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);
  const [freightOpen, setFreightOpen] = useState(false);
  const [displayOverride, setDisplayOverride] = useState("");
  const [reviewedOverrideDays, setReviewedOverrideDays] = useState<number[]>(() => Object.keys(saved?.byDay ?? {}).map(Number));
  const summaryId = useId();
  const rules = supplierSettingsReport(profile, products, new Date());
  const mode = supplierMinimumMode(profile);
  const delivery = profile.cadence ?? "";
  const scheduled = delivery === "weekly" || delivery === "fortnightly";
  const freight = supplierFreightMode(profile);
  const terms = freightTerms(profile);
  const selectedChannels = supplierChannels(profile);
  const units = [...new Map(products.flatMap(product => product.unit?.trim() ? [[canonical(product.unit), product.unit.trim()] as const] : [])).values()].sort();
  const [customUnit, setCustomUnit] = useState(!!saved?.minUnit && !units.some(unit => canonical(unit) === canonical(saved.minUnit ?? "")));
  const [unitText, setUnitText] = useState(customUnit ? saved?.minUnit ?? "" : "");
  const [scopeChoices, setScopeChoices] = useState<Record<string, string[]>>(() => ({
    [saved?.minQuantityScope ?? "order"]: saved?.minProductIds ?? [],
  }));
  const errors = attempted ? supplierSettingsIssues(profile) : {};
  const scope = profile.minQuantityScope ?? "order";
  const unitSelection = units.find(unit => canonical(unit) === canonical(profile.minUnit ?? "")) ?? "";
  const set = (patch: Partial<SupplierProfile>) => { setProfile(current => ({ ...current, ...patch })); setFailure(""); };
  function setMinimumTerms(patch: Pick<SupplierProfile, "amountCurrency" | "amountBasis">) {
    // The old form shared both fields with freight. Keep the old freight terms when the minimum is edited.
    set({ ...(profile.freightMode === undefined && freight === "charged" ? {
      freightCurrency: profile.freightCurrency ?? terms.currency, freightBasis: profile.freightBasis ?? terms.basis ?? "",
    } : {}), ...patch });
  }
  const text = (field: "url" | "phone" | "email" | "other" | "contact" | "effective" | "lead" | "minimum" | "minQuantity" | "freeAt" | "freight", label: string,
    inputMode?: "url" | "email" | "tel" | "decimal" | "numeric", type = "text") => <Field key={field} label={label} error={errors[field]}>{attrs =>
    <input {...attrs} type={type} inputMode={inputMode} value={profile[field] ?? ""}
      onBlur={field === "email" ? event => { const value = event.target.value.trim(); if (value !== profile.email) set({ email: value }); } : undefined}
      onChange={event => set({ [field]: event.target.value })} />}</Field>;
  const updateIds = (ids: string[]) => { setScopeChoices(previous => ({ ...previous, [scope]: ids })); set({ minProductIds: ids }); };
  const overrideDays = [...reviewedOverrideDays].sort((a, b) => a - b);

  return <form className={`${styles.supplierForm} ${styles.ruleQuestions}`} noValidate onSubmit={async event => {
    event.preventDefault(); setAttempted(true); setFailure("");
    const candidate = { ...profile, url: profile.url.trim(), email: profile.email?.trim(),
      minUnit: profile.minUnit?.trim(), amountCurrency: profile.amountCurrency?.trim(),
      freightCurrency: profile.freightCurrency?.trim() };
    const issues = supplierSettingsIssues(candidate);
    if (Object.keys(issues).length) {
      if (Object.keys(issues).some(field => ["effective", "lead", "dayType", "minProductIds"].includes(field) || field.startsWith("override-"))) setMoreOpen(true);
      if (Object.keys(issues).some(field => ["freeAt", "freight", "freightCurrency"].includes(field))) setFreightOpen(true);
      setFailure("请修正标出的字段，已填写的内容仍保留。"); return;
    }
    if (!await onSave(candidate)) setFailure("未能保存供应商规则。已填写内容仍保留，请核对页面提示后再试。");
  }}>
    <a className={styles.ruleSummaryLink} href={"#" + summaryId}>查看执行摘要 ↓</a>
    <fieldset disabled={busy} className={styles.ruleQuestionSet}>
      <fieldset className={styles.ruleQuestion}>
        <legend>怎么下单？</legend>
        <div className={styles.ruleChoices}>{orderChannels.map(channel => <label className={styles.ruleChoice} key={channel}>
          <input type="checkbox" checked={selectedChannels.includes(channel)} onChange={event => set({ orderChannels: event.target.checked
            ? [...selectedChannels, channel] : selectedChannels.filter(value => value !== channel) })} />{orderingLabels[channel]}
        </label>)}</div>
        {!!selectedChannels.length && <div className={styles.ruleGrid}>{selectedChannels.map(channel =>
          text(channel, methods[channel], channel === "url" ? "url" : channel === "email" ? "email" : channel === "phone" ? "tel" : undefined))}</div>}
      </fieldset>

      <fieldset className={styles.ruleQuestion}>
        <legend>哪天送货？</legend>
        <Field label="送货方式">{attrs => <select {...attrs} value={delivery} onChange={event => {
          const value = event.target.value as SupplierProfile["cadence"];
          set({ cadence: value, ...(value === "fortnightly" && profile.repeatWeeks === undefined && delivery !== "fortnightly" && !profile.anchor
            ? { repeatWeeks: 0 } : {}) });
        }}>
          <option value="">暂不确定</option><option value="weekly">每周固定星期几</option><option value="fortnightly">每隔几周送一次</option>
          <option value="on_demand">另外商量</option>{(delivery === "other" || saved?.cadence === "other") && <option value="other">其他（保留旧设置）</option>}
        </select>}</Field>
        {scheduled && <fieldset>
          <legend className={styles.ruleSmallLegend}>送货星期（可多选）</legend>
          <div className={styles.ruleChoices}>{[1, 2, 3, 4, 5, 6, 0].map(day => <label className={styles.ruleChoice} key={day}>
            <input type="checkbox" checked={profile.days?.includes(day) ?? false} onChange={event => set({ days: event.target.checked
              ? [...profile.days ?? [], day].sort((a, b) => a - b) : profile.days?.filter(value => value !== day) })} />{weekdaysZh[day]}
          </label>)}</div>
          {errors.days && <small className={styles.error}>{errors.days}</small>}
        </fieldset>}
        {delivery === "fortnightly" && <div className={styles.ruleGrid}>
          <Field label="隔几周送一次" error={errors.weeks}>{attrs => <input {...attrs} inputMode="numeric" type="number" min="2" max="52"
            value={profile.repeatWeeks === 0 ? "" : profile.repeatWeeks ?? 2}
            onChange={event => set({ repeatWeeks: Number(event.target.value) })} />}</Field>
          <Field label="一个已知送货周中的日期" error={errors.anchor}>{attrs => <input {...attrs} type="date" value={profile.anchor ?? ""}
            onChange={event => set({ anchor: event.target.value })} />}</Field>
        </div>}
      </fieldset>

      <fieldset className={styles.ruleQuestion}>
        <legend>最晚什么时候下单？</legend>
        <CutoffFields label="截单方式" rule={profile.cutoff} errors={errors} prefix="cutoff-" onChange={cutoff => set({ cutoff })} />
      </fieldset>

      <fieldset className={styles.ruleQuestion}>
        <legend>至少买多少？</legend>
        <Field label="最低订单要求">{attrs => <select {...attrs} value={mode} onChange={event => {
          const minimumMode = event.target.value as MinimumMode;
          set({ minimumMode, ...(hasAmount(mode) && profile.amountCurrency === undefined ? { amountCurrency: minimumCurrency(profile) } : {}) });
        }}>
          <option value="unknown">暂不确定</option><option value="amount">按金额</option><option value="quantity">按数量</option>
          <option value="both">金额和数量都需要满足</option><option value="none">无限制</option>
        </select>}</Field>
        {hasAmount(mode) && <div className={styles.ruleGrid}>
          {text("minimum", "最低金额", "decimal")}
          <CurrencyField label="最低金额币种" value={minimumCurrency(profile)} error={errors.amountCurrency} onChange={amountCurrency => setMinimumTerms({ amountCurrency })} />
          <GstField label="最低金额 GST 口径" value={profile.amountBasis} onChange={amountBasis => setMinimumTerms({ amountBasis })} />
          <p className={styles.muted}>只核算商品金额，不含运费和折扣。</p>
        </div>}
        {hasQuantity(mode) && <div className={styles.ruleGrid}>
          {text("minQuantity", "最低数量", "decimal")}
          <Field label="最低数量单位" error={errors.minUnit}>{attrs => <>
            <select {...attrs} value={customUnit ? "__custom" : unitSelection} onChange={event => {
              const value = event.target.value;
              setCustomUnit(value === "__custom");
              set({ minUnit: value === "__custom" ? unitText : value });
            }}>
              <option value="">请选择单位</option>
              {units.map(unit => <option key={unit} value={unit}>{purchaseUnitLabel(unit)}</option>)}
              <option value="__custom">自定义单位</option>
            </select>
            {customUnit && <input aria-label="自定义单位" maxLength={40} value={unitText} onChange={event => {
              setUnitText(event.target.value); set({ minUnit: event.target.value });
            }} />}
          </>}</Field>
          <p className={styles.muted}>{scope === "order" ? "默认整单，只累计相同购买单位。" : "沿用指定商品范围，可在更多设置中修改。"}</p>
        </div>}
      </fieldset>

      <details className={styles.ruleFold} open={moreOpen} onToggle={event => setMoreOpen(event.currentTarget.open)}>
        <summary>更多设置</summary>
        <div className={styles.ruleGrid}>
          {text("contact", "联系人")}
          {text("effective", "规则生效日期", undefined, "date")}
          {text("lead", "提前期天数", "numeric")}
          <Field label="提前期按什么算" error={errors.dayType}>{attrs => <select {...attrs} value={profile.dayType ?? ""} onChange={event =>
            set({ dayType: event.target.value as SupplierProfile["dayType"] })}>
            <option value="">暂不确定</option><option value="calendar">自然日</option><option value="business">工作日（周一至周五，不排除公假）</option>
          </select>}</Field>
          <Field label="送货安排说明">{attrs => <input {...attrs} value={profile.scheduleNote ?? ""} onChange={event => set({ scheduleNote: event.target.value })} />}</Field>
          <Field label="额外说明">{attrs => <textarea {...attrs} value={profile.note} onChange={event => set({ note: event.target.value })} />}</Field>
        </div>
        <fieldset className={styles.ruleQuestion}>
          <legend className={styles.ruleSmallLegend}>特定送货日的截单规则</legend>
          <Field label="添加或查看送货日">{attrs => <select {...attrs} value={displayOverride} onChange={event => {
            const value = event.target.value; setDisplayOverride(value);
            if (value !== "") setReviewedOverrideDays(previous => [...new Set([...previous, Number(value)])]);
          }}>
            <option value="">选择送货日</option>{[1, 2, 3, 4, 5, 6, 0].map(day => <option key={day} value={day}>{weekdaysZh[day]}</option>)}
          </select>}</Field>
          {overrideDays.map(day => <CutoffFields key={day} label={weekdaysZh[day] + "送货的截单方式"} override rule={profile.byDay?.[day]}
            errors={errors} prefix={"override-" + day + "-"} onChange={rule => {
              const byDay = { ...profile.byDay };
              if (rule) byDay[day] = rule; else delete byDay[day];
              set({ byDay });
            }} />)}
        </fieldset>
        {hasQuantity(mode) && <fieldset className={styles.ruleQuestion}>
          <legend className={styles.ruleSmallLegend}>最低数量适用范围</legend>
          <Field label="计入最低数量的商品">{attrs => <select {...attrs} value={scope} onChange={event => {
            const target = event.target.value as "order" | "product" | "group";
            set({ minQuantityScope: target, minProductIds: scopeChoices[target] ?? (target === "order" ? profile.minProductIds : []) });
          }}><option value="order">整单中的同单位商品</option><option value="product">指定单品</option><option value="group">指定商品组</option></select>}</Field>
          {scope === "product" && <Field label="指定单品" error={errors.minProductIds}>{attrs => <select {...attrs} value={profile.minProductIds?.[0] ?? ""}
            onChange={event => updateIds(event.target.value ? [event.target.value] : [])}>
            <option value="">选择商品</option>
            {products.map(product => <option key={product.id} value={product.id}>{product.name} · {purchaseUnitLabel(product.unit)}</option>)}
          </select>}</Field>}
          {scope === "group" && <fieldset className={styles.ruleProductGroup}>
            <legend>指定商品组（可多选）</legend>
            {products.map(product => <label key={product.id} className={styles.check}>
              <input type="checkbox" checked={profile.minProductIds?.includes(product.id) ?? false} onChange={event => updateIds(event.target.checked
                ? [...profile.minProductIds ?? [], product.id] : (profile.minProductIds ?? []).filter(id => id !== product.id))} />
              {product.name} · {purchaseUnitLabel(product.unit)}
            </label>)}
            {errors.minProductIds && <small className={styles.error}>{errors.minProductIds}</small>}
          </fieldset>}
          <p className={styles.muted}>只累计与所选单位匹配的商品，不换算。</p>
        </fieldset>}
      </details>

      <details className={styles.ruleFold} open={freightOpen} onToggle={event => setFreightOpen(event.currentTarget.open)}>
        <summary>设置运费规则</summary>
        <Field label="是否收运费">{attrs => <select {...attrs} value={freight} onChange={event => set({
          freightMode: event.target.value as FreightMode,
          ...(profile.freightMode === undefined && freight === "charged" ? { freightCurrency: terms.currency, freightBasis: terms.basis } : {}),
        })}><option value="unknown">暂不确定</option><option value="none">无运费</option><option value="charged">有运费</option></select>}</Field>
        {freight === "charged" && <div className={styles.ruleGrid}>
          {text("freeAt", "免运费门槛（可留空）", "decimal")}
          {text("freight", "未达门槛时的运费", "decimal")}
          <CurrencyField label="运费币种" value={terms.currency} error={errors.freightCurrency} onChange={freightCurrency => set({ freightCurrency })} />
          <GstField label="运费 GST 口径" value={terms.basis} onChange={freightBasis => set({ freightBasis })} />
        </div>}
        <p className={styles.muted}>免运费门槛单独计算，未达到通常只提示运费，不阻止下单。</p>
      </details>

      <div id={summaryId} className={styles.ruleSummaryAnchor}><ExecutionSummary report={rules} /></div>
      {failure && <p role="alert" className={styles.error}>{failure}</p>}
      <div className={styles.rulesSave}><button className={styles.primary} type="submit">{busy ? "正在保存…" : "保存供应商"}</button>
        <small>保存到{shared ? "当前门店" : "本浏览器"}，不表示规则已向供应商核实。</small>
      </div>
    </fieldset>
  </form>;
}

function CutoffFields({ label, rule, prefix, errors, onChange, override }: { label: string; rule?: Cutoff; prefix: string; errors: Errors;
  onChange: (value?: Cutoff) => void; override?: boolean }) {
  const [last, setLast] = useState(rule);
  const parts = (rule?.time ?? "").split(":");
  const update = (value?: Cutoff) => { if (value) setLast(value); onChange(value); };
  return <div className={styles.cutoffFields}>
    <Field label={label}>{attrs => <select {...attrs} value={rule?.mode ?? ""} onChange={event => update(event.target.value
      ? { ...basicCutoff, ...last, ...rule, mode: event.target.value as Cutoff["mode"] } : undefined)}>
      <option value="">{override ? "使用默认截单规则" : "暂不确定"}</option><option value="day_before_end">送货前一天结束前</option>
      <option value="relative">提前几天、几点</option><option value="weekday">固定星期几、几点</option>
    </select>}</Field>
    {rule?.mode === "day_before_end" && <p className={styles.muted}>例如周五送货，周四全天可以下单；周五 00:00 起不可下单（墨尔本时间）。</p>}
    {rule && rule.mode !== "day_before_end" && <div className={styles.ruleGrid}>
      {rule.mode === "relative" && <Field label="提前几天（自然日）" error={errors[prefix + "days"]}>{attrs =>
        <input {...attrs} inputMode="numeric" value={rule.daysBefore} onChange={event => update({ ...rule, daysBefore: event.target.value })} />}</Field>}
      {rule.mode === "weekday" && <Field label="截单星期" error={errors[prefix + "weekday"]}>{attrs =>
        <select {...attrs} value={rule.weekday < 0 ? "" : rule.weekday} onChange={event => update({ ...rule, weekday: event.target.value === "" ? -1 : Number(event.target.value) })}>
          <option value="">请选择</option>{[1, 2, 3, 4, 5, 6, 0].map(day => <option key={day} value={day}>{weekdaysZh[day]}</option>)}
        </select>}</Field>}
      <Field label="小时（24 小时制）" error={errors[prefix + "time"]}>{attrs => <select {...attrs} value={parts[0] ?? ""} onChange={event =>
        update({ ...rule, time: event.target.value + ":" + (parts[1] ?? "") })}>
        <option value="">小时</option>{hours.map(hour => <option key={hour}>{hour}</option>)}
      </select>}</Field>
      <Field label="分钟">{attrs => <select {...attrs} value={parts[1] ?? ""} onChange={event =>
        update({ ...rule, time: (parts[0] ?? "") + ":" + event.target.value })}>
        <option value="">分钟</option>{minutes.map(minute => <option key={minute}>{minute}</option>)}
      </select>}</Field>
      <p className={styles.muted}>{rule.mode === "weekday" ? "使用送货日之前最近的该星期；不含送货当天。" : "从送货日往前按自然日数。"}
        {" "}墨尔本时间，00:00 是该天刚开始。</p>
    </div>}
  </div>;
}
