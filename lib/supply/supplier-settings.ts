import type { Product } from "./catalog";
import { addDays, deliveryCheck, deliveryCutoffAt, deliveryLeadDate, deliveryScheduleMatches, freightTerms, melbourneDateTime, melbourneDay,
  minimumCurrency, repeatWeeks, supplierChannels, supplierFreightMode, supplierMinimumMode, weekday, type Cutoff, type SupplierProfile } from "./delivery.ts";
import { canonical, decimal, validDate } from "./model.ts";
import { templateAddressValid } from "./order-email.ts";
import { purchaseUnitLabel } from "./unit-label.ts";

export const weekdaysZh = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
export const orderingLabels = { url: "网站", phone: "电话", email: "邮箱", other: "其他" };
export const currencyValid = (value: string) => /^[A-Z]{3}$/.test(value);
export const shortDay = (value: string) => /^\d{1,2}$/.test(value);
export const shortTime = (value: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
export const gstLabel = (basis: SupplierProfile["amountBasis"]) => basis === "gross" ? "含 GST" : basis === "net" ? "不含 GST" :
  basis === "" ? "GST 暂不确定" : "GST 未填写";

export function cutoffIssues(rule?: Cutoff) {
  const errors: Record<string, string> = {};
  if (!rule || rule.mode === "day_before_end") return errors;
  if (rule.mode === "relative" && !shortDay(rule.daysBefore)) errors.days = "请输入提前几天（0 至 99）。";
  if (rule.mode === "weekday" && (!Number.isInteger(rule.weekday) || rule.weekday < 0 || rule.weekday > 6)) errors.weekday = "请选择截单星期。";
  if (!shortTime(rule.time)) errors.time = "请选择小时和分钟。";
  return errors;
}

export function supplierSettingsIssues(profile: SupplierProfile) {
  const errors: Record<string, string> = {};
  for (const channel of supplierChannels(profile)) {
    if (!profile[channel]?.trim()) errors[channel] = "请填写" + orderingLabels[channel] + "。";
  }
  if (supplierChannels(profile).includes("url") && profile.url) {
    try { if (!["http:", "https:"].includes(new URL(profile.url).protocol)) throw new Error(); }
    catch { errors.url = "请输入以 https:// 或 http:// 开头的网站。"; }
  }
  if (supplierChannels(profile).includes("email") && profile.email?.trim() && !templateAddressValid(profile.email))
    errors.email = "邮箱格式不正确，请核对地址。";
  if ((profile.cadence === "weekly" || profile.cadence === "fortnightly") && !profile.days?.length) errors.days = "请至少选择一个送货日。";
  if (profile.cadence === "fortnightly") {
    if (!Number.isInteger(repeatWeeks(profile)) || repeatWeeks(profile) < 2 || repeatWeeks(profile) > 52) errors.weeks = "请输入 2 至 52 周。";
    if (!validDate(profile.anchor ?? "")) errors.anchor = "请选择一次已知送货周中的日期。";
  }
  if (profile.effective && !validDate(profile.effective)) errors.effective = "请选择有效的生效日期。";
  if (profile.lead && !shortDay(profile.lead)) errors.lead = "请输入提前期（0 至 99 天）。";
  if (profile.lead && !profile.dayType) errors.dayType = "请选择自然日或工作日。";
  const addCutoff = (prefix: string, rule?: Cutoff) => {
    for (const [field, message] of Object.entries(cutoffIssues(rule))) errors[prefix + field] = message;
  };
  addCutoff("cutoff-", profile.cutoff);
  for (const [day, rule] of Object.entries(profile.byDay ?? {})) addCutoff("override-" + day + "-", rule);
  const minimum = supplierMinimumMode(profile);
  if (minimum === "amount" || minimum === "both") {
    if (decimal(profile.minimum ?? "") === null) errors.minimum = "请输入最低金额，最多两位小数。";
    if (profile.amountCurrency && !currencyValid(profile.amountCurrency)) errors.amountCurrency = "请输入三位币种代码，如 AUD。";
  }
  if (minimum === "quantity" || minimum === "both") {
    if (decimal(profile.minQuantity ?? "", 3) === null) errors.minQuantity = "请输入最低数量，最多三位小数。";
    if (!profile.minUnit?.trim()) errors.minUnit = "请选择最低数量单位。";
    if (profile.minQuantityScope === "product" && profile.minProductIds?.length !== 1 ||
        profile.minQuantityScope === "group" && !profile.minProductIds?.length) errors.minProductIds = "请选择适用商品。";
  }
  if (supplierFreightMode(profile) === "charged") {
    if (profile.freeAt && decimal(profile.freeAt) === null) errors.freeAt = "请输入有效的免运费金额，最多两位小数。";
    if (profile.freight && decimal(profile.freight) === null) errors.freight = "请输入有效的运费，最多两位小数。";
    if (profile.freightCurrency && !currencyValid(profile.freightCurrency)) errors.freightCurrency = "请输入三位币种代码，如 AUD。";
  }
  return errors;
}

export function cutoffText(rule?: Cutoff) {
  if (!rule || Object.keys(cutoffIssues(rule)).length) return "";
  if (rule.mode === "day_before_end") return "送货前一天结束前";
  if (rule.mode === "weekday") return `上一个${weekdaysZh[rule.weekday]} ${rule.time}`;
  return `${Number(rule.daysBefore) ? "送货前 " + Number(rule.daysBefore) + " 天" : "送货当天"} ${rule.time}`;
}

const dateText = (date: string) => `${date}（${weekdaysZh[weekday(date)]}）`;
export function supplierSettingsReport(profile: SupplierProfile, products: Product[], now: Date) {
  const week = profile.days?.map(day => weekdaysZh[day]).filter(Boolean).join("、");
  const scheduled = profile.cadence === "weekly" || profile.cadence === "fortnightly";
  const cycleKnown = profile.cadence !== "fortnightly" || (validDate(profile.anchor ?? "") && repeatWeeks(profile) >= 2);
  const schedule = profile.cadence === "on_demand" ? "送货需另约，不承诺固定送货日" :
    profile.cadence === "other" ? "沿用其他送货安排" : scheduled && week ? `${profile.cadence === "weekly" ? "每" : `每 ${repeatWeeks(profile) || "?"} 周 · `}${week}送货` :
    profile.cadence === undefined ? "送货日未填写" : "送货日暂不确定";
  const validCutoff = cutoffText(profile.cutoff);
  const overrides = Object.entries(profile.byDay ?? {}).filter(([, rule]) => !!cutoffText(rule));
  const cutoff = validCutoff ? `${validCutoff}截单（墨尔本时间）` : "默认截单时间暂不确定";
  const minimum = supplierMinimumMode(profile);
  const freight = supplierFreightMode(profile);
  const hasAmount = minimum === "both" || minimum === "amount";
  const hasQuantity = minimum === "both" || minimum === "quantity";
  const minCurrency = minimumCurrency(profile);
  const unit = profile.minUnit?.trim() ?? "";
  const matching = products.filter(product => !product.inactive && product.unit && !product.issues.includes("Purchase unit needs confirmation") &&
    canonical(product.unit) === canonical(unit));
  const scope = profile.minQuantityScope ?? "order";
  const included = scope === "order" ? matching : matching.filter(product => profile.minProductIds?.includes(product.id));
  const amount = hasAmount ? `订单商品金额至少 ${minCurrency || "币种待确认"} ${profile.minimum || "金额待确认"}（${gstLabel(profile.amountBasis)}），不含运费和折扣` : "";
  const savedAmountTerms = !hasAmount && (profile.amountCurrency || profile.amountBasis)
    ? `已保留的金额口径：${profile.amountCurrency || "币种待确认"}、${gstLabel(profile.amountBasis)}；当前不用于最低数量。` : "";
  const scopeName = scope === "product" ? "指定单品" : scope === "group" ? "指定商品组" : "整单";
  const quantity = hasQuantity ? `${scopeName}至少 ${profile.minQuantity || "数量待确认"} ${purchaseUnitLabel(unit)}。只累计购买单位匹配的商品，不混加、不换算。` : "";
  const minimumNote = minimum === "none" ? "已选择：不设最低订单门槛" : minimum === "unknown" ?
    `最低订单门槛${profile.minimumMode === "unknown" ? "暂不确定" : "未填写"}，当前没有可执行的最低门槛` : "";
  const { currency, basis } = freightTerms(profile);
  const freightNote = freight === "none" ? "已选择：无运费" : freight === "unknown" ? (profile.freightMode === "unknown" ? "运费暂不确定" : "运费未设置") :
    [profile.freeAt && `商品金额满 ${currency || "币种待确认"} ${profile.freeAt}（${gstLabel(basis)}）免运费`,
      profile.freight && `运费 ${currency || "币种待确认"} ${profile.freight}`].filter(Boolean).join("；") || "已选择有运费，金额或条件待填写";
  const pending = [
    (!supplierChannels(profile).length || supplierChannels(profile).some(channel => !profile[channel]?.trim())) && "下单方式",
    (!scheduled || !week || !cycleKnown) && "固定送货日期",
    !validCutoff && "默认截单时间",
    !profile.lead && "提前期天数（不会仅因选了自然日或工作日而限制日期）",
    minimum === "unknown" && "最低订单门槛",
    hasAmount && (!profile.minimum || !minCurrency || !profile.amountBasis) && "最低金额、币种或 GST 口径",
    hasQuantity && (!profile.minQuantity || !unit || (scope !== "order" && (!included.length || included.length !== profile.minProductIds?.length))) && "最低数量、单位或适用商品",
    freight === "unknown" && "运费规则",
    freight === "charged" && (!profile.freight || (!!profile.freeAt && (!currency || !basis))) && "运费金额、币种或 GST 口径",
  ].filter(Boolean);
  const today = melbourneDay(now);
  let base = validDate(profile.effective ?? "") && profile.effective! > today ? profile.effective! : today;
  if (profile.cadence === "fortnightly" && cycleKnown && profile.anchor) {
    const cycleStart = addDays(profile.anchor, -((weekday(profile.anchor) + 6) % 7));
    if (cycleStart > base) base = cycleStart;
  }
  let first: string | undefined, next: string | undefined;
  if (scheduled && cycleKnown && week) for (let offset = 0; offset < 370; offset++) {
    const day = addDays(base, offset);
    if (deliveryScheduleMatches(profile, day) !== true) continue;
    first ??= day;
    if (deliveryCheck(profile, day, now).eligible) { next = day; break; }
  }
  const date = next ?? first ?? addDays(base, (5 - weekday(base) + 7) % 7);
  const deadlineDate = deliveryCutoffAt(profile, date);
  const time = deadlineDate ? melbourneDateTime(deadlineDate) : null;
  const lead = deliveryLeadDate(profile, date);
  const dayAfterLead = lead ? addDays(lead, 1) : "";
  const leadWins = !!lead && (!time || dayAfterLead < time.date || (dayAfterLead === time.date && time.time !== "00:00"));
  const asOf = `${first ? "按表单示例：预计" : "仅作算例：若约在"} ${dateText(date)}送货`;
  let example = asOf + "，截单时间尚不能算出。";
  if (leadWins) example = asOf + `，提前期要求在 ${dateText(lead!)}结束前下单；${dateText(dayAfterLead)} 00:00 起不可下单。`;
  else if (time) {
    const dayBefore = profile.byDay?.[weekday(date)]?.mode ?? profile.cutoff?.mode;
    example = asOf + (dayBefore === "day_before_end"
      ? `，${dateText(addDays(date, -1))} 全天可下单，${dateText(time.date)} 00:00 起不可下单。`
      : `，${dateText(time.date)} ${time.time} 起不可下单。`);
  }
  const blockers = deliveryCheck(profile, date, now).blockers;
  return { schedule, cutoff, overrides, amount, savedAmountTerms, quantity, minimumNote, freightNote,
    included, pending, example, blockers, hasQuantity,
    short: [profile.cadence ? schedule : "", validCutoff ? validCutoff + "截单" : overrides.length ? "按送货日截单" : "",
      hasAmount && profile.minimum ? `最低 ${minCurrency || "币种待确认"} ${profile.minimum}` : "",
      hasQuantity && profile.minQuantity && unit ? `最少 ${profile.minQuantity} ${purchaseUnitLabel(unit)}` : "",
      minimum === "none" ? "无最低门槛" : ""].filter(Boolean) };
}
