import { canonical, decimal, decimalText, lineSubtotal, money, quantity, validDate, type selectedLines } from "./model.ts";

export const TIME_ZONE = "Australia/Melbourne";
export const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
export type Cutoff = { mode: "relative" | "weekday" | "day_before_end"; daysBefore: string; weekday: number; time: string };
export type SupplierProfile = {
  url: string; note: string; phone?: string; email?: string; other?: string; contact?: string;
  cadence?: "weekly" | "fortnightly" | "on_demand" | "other" | "";
  days?: number[]; anchor?: string; scheduleNote?: string;
  lead?: string; dayType?: "calendar" | "business" | "";
  cutoff?: Cutoff; byDay?: Partial<Record<number, Cutoff>>;
  minimum?: string; minQuantity?: string; minUnit?: string; freeAt?: string; freight?: string;
  amountBasis?: "net" | "gross" | ""; effective?: string;
  amountCurrency?: string;
  minQuantityScope?: "order" | "product" | "group";
  minProductIds?: string[];
  orderEmail?: import("./order-email").OrderEmailTemplate;
};

const dateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
function zonedParts(instant: Date) {
  const parts = Object.fromEntries(dateFormatter.formatToParts(instant).map(p => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}
export const melbourneDay = (instant: Date) => zonedParts(instant).date;
export function addDays(date: string, days: number) {
  const instant = new Date(`${date}T00:00:00Z`);
  instant.setUTCDate(instant.getUTCDate() + days);
  return instant.toISOString().slice(0, 10);
}
export const daysBetween = (first: string, last: string) => (Date.parse(last) - Date.parse(first)) / 86400000;
const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
const monday = (date: string) => addDays(date, -((weekday(date) + 6) % 7));
const has = (value: string | undefined) => value !== undefined && value !== "";

function wallClock(date: string, time: string) {
  const nominal = Date.parse(`${date}T${time}:00Z`);
  const choices = [10, 11].map(offset => new Date(nominal - offset * 3600000)).filter(instant => {
    const local = zonedParts(instant);
    return local.date === date && local.time === time;
  });
  return choices.length === 1 ? choices[0] : null;
}
function subtractLead(date: string, lead: number, business: boolean) {
  if (!business) return addDays(date, -lead);
  let result = date;
  for (let remaining = lead; remaining > 0;) {
    result = addDays(result, -1);
    if (weekday(result) !== 0 && weekday(result) !== 6) remaining--;
  }
  return result;
}
function cutoffDate(date: string, rule: Cutoff) {
  if (rule.mode === "day_before_end") return date;
  if (rule.mode === "relative") return addDays(date, -Number(rule.daysBefore));
  const gap = (weekday(date) - rule.weekday + 7) % 7;
  return addDays(date, -(gap || 7));
}
export function deliveryCutoffAt(profile: SupplierProfile | undefined, date: string) {
  if (!profile || !validDate(date) || (profile.effective && date < profile.effective)) return null;
  const rule = profile.byDay?.[weekday(date)] ?? profile.cutoff;
  if (!rule || (rule.mode === "relative" && !/^\d{1,2}$/.test(rule.daysBefore)) ||
      (rule.mode === "weekday" && (!Number.isInteger(rule.weekday) || rule.weekday < 0 || rule.weekday > 6))) return null;
  return wallClock(cutoffDate(date, rule), rule.mode === "day_before_end" ? "00:00" : rule.time);
}
export function deliveryCheck(profile: SupplierProfile | undefined, date: string, now: Date) {
  const messages: string[] = [];
  const blockers: string[] = [];
  if (!validDate(date)) return { eligible: false, known: false, messages: ["Enter a valid requested date."], blockers: ["请选择有效的送货日期。"] };
  const today = melbourneDay(now);
  if (date < today) return { eligible: false, known: true, messages: ["Requested delivery date has already passed in Melbourne."], blockers: ["该日期在墨尔本已过去。"] };
  if (!profile || (profile.effective && date < profile.effective)) {
    return { eligible: true, known: false, messages: ["Supplier rules are unconfirmed for this date. Check with the supplier."], blockers };
  }
  const day = weekday(date);
  const scheduled = profile.cadence === "weekly" || profile.cadence === "fortnightly";
  const cadenceKnown = scheduled && !!profile.days?.length &&
    (profile.cadence !== "fortnightly" || !!profile.anchor && validDate(profile.anchor));
  const block = (message: string, chinese: string) => { messages.push(message); blockers.push(chinese); };
  if (!cadenceKnown) messages.push("Delivery schedule is unconfirmed for this date. Check with the supplier.");
  else {
    if (!profile.days!.includes(day)) block("Requested date is outside the saved supplier delivery days.", "供应商在该星期不送货。");
    if (profile.cadence === "fortnightly" && (daysBetween(monday(profile.anchor!), monday(date)) % 14 !== 0 || date < monday(profile.anchor!))) {
      block("Requested date is outside the saved fortnightly delivery cycle.", "该日期不在供应商的隔周送货周期内。");
    }
  }
  const leadKnown = /^\d{1,2}$/.test(profile.lead ?? "") && (profile.dayType === "calendar" || profile.dayType === "business");
  if (leadKnown) {
    const latest = subtractLead(date, Number(profile.lead), profile.dayType === "business");
    if (today > latest) block(`Lead time missed. Latest ordering date was ${latest}.`, `提前期不足，最迟下单日为 ${latest}。`);
    else messages.push(`Latest day under lead-time rule: ${latest}${profile.dayType === "business" ? " (Mon–Fri, public holidays not included)" : ""}.`);
  }
  const rule = profile.byDay?.[day] ?? profile.cutoff;
  let cutoffKnown = false;
  if (rule) {
    const clock = deliveryCutoffAt(profile, date);
    cutoffKnown = !!clock;
    if (!clock) messages.push("Cutoff time is ambiguous or invalid during a Melbourne clock change. Check with the supplier.");
    else {
      const boundary = zonedParts(clock);
      if (now >= clock) block(`Cutoff missed: ${boundary.date} at ${boundary.time} (Melbourne).`, `已过截单：${boundary.date} ${boundary.time}（墨尔本）。`);
      else messages.push(`Saved rule cutoff: ${boundary.date} at ${boundary.time} (Melbourne).`);
    }
  } else messages.push("Cutoff is unconfirmed.");
  return { eligible: blockers.length === 0, known: cadenceKnown && leadKnown && cutoffKnown, messages, blockers };
}

export const requestedDeliveryIssue = (profile: SupplierProfile | undefined, date: string | undefined, now: Date) =>
  date ? deliveryCheck(profile, date, now).blockers.join(" ") || null : null;

export function possibleDelivery(profile: SupplierProfile | undefined, now: Date) {
  const today = melbourneDay(now);
  for (let offset = 0; offset <= 90; offset++) {
    const date = addDays(today, offset);
    const result = deliveryCheck(profile, date, now);
    if (result.known && result.eligible) return date;
  }
  return null;
}

export function profileSummary(profile: SupplierProfile) {
  const showCutoff = (cutoff: Cutoff) => cutoff.mode === "day_before_end" ? "Before delivery day begins (Melbourne)" :
    cutoff.mode === "weekday" ? `${DAYS[cutoff.weekday]} ${cutoff.time} cutoff`
    : `${cutoff.daysBefore} day(s) before at ${cutoff.time}`;
  return [
    profile.cadence === "on_demand" ? "By arrangement" : profile.cadence === "other" ? "Custom schedule" :
      profile.days?.length ? `${profile.days.map(day => DAYS[day]).join(", ")} delivery${profile.cadence === "fortnightly" ? " (fortnightly)" : ""}` : "Delivery schedule unconfirmed",
    profile.cutoff ? showCutoff(profile.cutoff) : undefined,
    ...Object.entries(profile.byDay ?? {}).flatMap(([day, cutoff]) =>
      cutoff && profile.days?.includes(Number(day)) ? [`${DAYS[Number(day)]} delivery: ${showCutoff(cutoff)}`] : []),
    has(profile.minimum) ? `Minimum ${profile.amountCurrency ?? "AUD"} ${profile.minimum}` : undefined,
    has(profile.freeAt) ? `Free freight from ${profile.amountCurrency ?? "AUD"} ${profile.freeAt}` : undefined,
  ].filter(Boolean).join(" · ");
}

type Lines = ReturnType<typeof selectedLines>;
function comparableTotal(profile: SupplierProfile, lines: Lines) {
  if (!profile.amountBasis || !lines.every(line => line.price?.currency === (profile.amountCurrency ?? "AUD") &&
    line.price.basis === profile.amountBasis && line.unit && !line.issues.includes("Purchase unit needs confirmation"))) return null;
  let total = 0n;
  for (const line of lines) {
    const subtotal = lineSubtotal(line);
    if (subtotal === null) return null;
    total += subtotal;
  }
  return total;
}

export function minimumOrderBlocks(profile: SupplierProfile | undefined, lines: Lines, requested: string, now: Date, language: "en" | "zh" = "en") {
  const today = melbourneDay(now);
  if (!profile || (profile.effective && today < profile.effective && (!validDate(requested) || requested < profile.effective))) return [];
  const blocks: string[] = [];
  if (profile.minimum?.trim()) {
    const minimum = decimal(profile.minimum);
    const total = comparableTotal(profile, lines), currency = profile.amountCurrency ?? "AUD";
    const tax = profile.amountBasis === "gross" ? "incl. GST" : "ex GST";
    if (minimum === null) blocks.push(language === "zh" ? "最低订单金额无效，请修改供应商规则。" : "The saved minimum order amount is invalid. Update the supplier rule.");
    else if (minimum > 0n && total === null) blocks.push(language === "zh"
      ? `无法核验最低金额：请确认每项的购买单位、单价、${currency} 币种和 GST 口径。`
      : `Cannot verify the minimum amount. Confirm purchase units, prices, and matching ${currency} / GST basis for every line. No unverified conversion is applied.`);
    else if (total !== null && total < minimum) blocks.push(language === "zh"
      ? `最低 ${currency} ${money(minimum)}（${profile.amountBasis === "gross" ? "含" : "未含"} GST），当前 ${money(total)}，还差 ${money(minimum - total)}。不计运费和折扣。`
      : `Minimum order ${currency} ${money(minimum)} (${tax}); current ${currency} ${money(total)}; short by ${currency} ${money(minimum - total)}. Merchandise only, before freight and discounts.`);
  }
  if (profile.minQuantity?.trim()) {
    const threshold = decimal(profile.minQuantity, 3), unit = canonical(profile.minUnit ?? "");
    const scope = profile.minQuantityScope ?? "order";
    const ids = profile.minProductIds ?? [];
    const scoped = scope === "order" ? lines : lines.filter(line => ids.includes(line.id));
    const label = scope === "product" ? "for the selected product" : scope === "group" ? "across the selected product group" : "across the order";
    const scopeLabel = scope === "product" ? "指定商品" : scope === "group" ? "指定商品组" : "整单";
    if (threshold === null || !unit || (scope === "product" && ids.length !== 1) || (scope === "group" && !ids.length)) {
      blocks.push(language === "zh" ? "最低数量规则不完整，请确认范围、商品和购买单位。" : "The saved minimum quantity is incomplete. Set the scope, products and purchase unit in the supplier profile.");
    } else if (threshold > 0n) {
      const unclear = scoped.some(line => !line.unit || line.issues.includes("Purchase unit needs confirmation") ||
        (scope !== "order" && canonical(line.unit) !== unit) || quantity(line.qty, line.step) === null);
      const current = scoped.filter(line => canonical(line.unit ?? "") === unit)
        .reduce((sum, line) => sum + (quantity(line.qty, line.step) ?? 0n), 0n);
      if (unclear) blocks.push(language === "zh" ? `无法核验${scopeLabel}的最低数量，请确认购买单位和数量。` :
        `Cannot verify the minimum quantity ${label}. Confirm eligible units and quantities; unverified unit conversions are not allowed.`);
      else if (current < threshold) blocks.push(language === "zh"
        ? `${scopeLabel}最少 ${decimalText(threshold, 3)} ${profile.minUnit}，当前 ${decimalText(current, 3)}，还差 ${decimalText(threshold - current, 3)}。`
        : `Minimum ${decimalText(threshold, 3)} ${profile.minUnit} ${label}; current ${decimalText(current, 3)}; short by ${decimalText(threshold - current, 3)}.`);
    }
  }
  return blocks;
}

export function orderRuleMessages(profile: SupplierProfile | undefined, lines: Lines, requested: string, now: Date) {
  if (!profile) return ["Supplier order rules are unconfirmed."];
  if (profile.effective && (requested || melbourneDay(now)) < profile.effective) return [`Saved rules take effect ${profile.effective}. Check earlier orders with the supplier.`];
  const messages: string[] = [];
  if (requested) messages.push(...deliveryCheck(profile, requested, now).messages);
  if (!lines.length) return messages;
  const total = comparableTotal(profile, lines);
  const currency = profile.amountCurrency ?? "AUD", freeAt = decimal(profile.freeAt ?? "");
  if (freeAt !== null && total === null) messages.push("Cannot check the free-freight threshold until prices, purchase units, currency and GST basis are confirmed.");
  if (total !== null && freeAt !== null) {
    messages.push(total >= freeAt ? "Draft reaches the saved free-freight threshold."
      : has(profile.freight) ? `Possible freight: ${currency} ${profile.freight} under the saved threshold rule.` : "Below the free-freight threshold. Freight amount is unconfirmed.");
  } else if (freeAt === null && has(profile.freight)) messages.push(`Recorded freight ${currency} ${profile.freight}. When it applies is unconfirmed.`);
  return messages;
}
