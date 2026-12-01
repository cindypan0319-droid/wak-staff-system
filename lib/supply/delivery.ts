import { canonical, decimal, decimalText, lineSubtotal, money, quantity, validDate, type selectedLines } from "./model.ts";

export const TIME_ZONE = "Australia/Melbourne";
export const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
export type Cutoff = { mode: "relative" | "weekday" | "day_before_end"; daysBefore: string; weekday: number; time: string };
export const orderChannels = ["url", "phone", "email", "other"] as const;
export type OrderChannel = typeof orderChannels[number];
export type MinimumMode = "amount" | "quantity" | "both" | "none" | "unknown";
export type FreightMode = "charged" | "none" | "unknown";
export type SupplierProfile = {
  url: string; note: string; phone?: string; email?: string; other?: string; contact?: string;
  cadence?: "weekly" | "fortnightly" | "on_demand" | "other" | "";
  days?: number[]; anchor?: string; scheduleNote?: string;
  repeatWeeks?: number;
  orderChannels?: OrderChannel[];
  lead?: string; dayType?: "calendar" | "business" | "";
  cutoff?: Cutoff; byDay?: Partial<Record<number, Cutoff>>;
  minimum?: string; minQuantity?: string; minUnit?: string; freeAt?: string; freight?: string;
  amountBasis?: "net" | "gross" | ""; effective?: string;
  amountCurrency?: string;
  minimumMode?: MinimumMode;
  freightMode?: FreightMode; freightBasis?: "net" | "gross" | ""; freightCurrency?: string;
  minQuantityScope?: "order" | "product" | "group";
  minProductIds?: string[];
  orderEmail?: import("./order-email").OrderEmailTemplate;
};

const dateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
export function melbourneDateTime(instant: Date) {
  const parts = Object.fromEntries(dateFormatter.formatToParts(instant).map(p => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}
export const melbourneDay = (instant: Date) => melbourneDateTime(instant).date;
export function addDays(date: string, days: number) {
  const instant = new Date(`${date}T00:00:00Z`);
  instant.setUTCDate(instant.getUTCDate() + days);
  return instant.toISOString().slice(0, 10);
}
export const daysBetween = (first: string, last: string) => (Date.parse(last) - Date.parse(first)) / 86400000;
export const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
const monday = (date: string) => addDays(date, -((weekday(date) + 6) % 7));
const has = (value: string | undefined) => value !== undefined && value !== "";
export const supplierChannels = (profile: SupplierProfile) =>
  profile.orderChannels ?? orderChannels.filter(channel => !!profile[channel]?.trim());
export const supplierOrderingContact = (profile: SupplierProfile | undefined, channel: OrderChannel) =>
  profile && supplierChannels(profile).includes(channel) ? profile[channel] : undefined;
export function supplierMinimumMode(profile: SupplierProfile): MinimumMode {
  const amount = !!profile.minimum?.trim(), quantity = !!profile.minQuantity?.trim();
  return profile.minimumMode ?? (amount ? quantity ? "both" : "amount" : quantity ? "quantity" : "unknown");
}
export function supplierFreightMode(profile: SupplierProfile): FreightMode {
  return profile.freightMode ?? (has(profile.freeAt) || has(profile.freight) ? "charged" : "unknown");
}
export const minimumCurrency = (profile: SupplierProfile) => profile.amountCurrency ?? (profile.minimumMode ? "" : "AUD");
export const freightTerms = (profile: SupplierProfile) => ({
  currency: profile.freightCurrency ?? (profile.freightMode ? "" : profile.amountCurrency ?? "AUD"),
  basis: profile.freightBasis ?? (profile.freightMode ? "" : profile.amountBasis),
});

function wallClock(date: string, time: string) {
  const nominal = Date.parse(`${date}T${time}:00Z`);
  const choices = [10, 11].map(offset => new Date(nominal - offset * 3600000)).filter(instant => {
    const local = melbourneDateTime(instant);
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
export function deliveryLeadDate(profile: SupplierProfile, date: string) {
  if (!validDate(date) || (profile.effective && date < profile.effective) ||
      !/^\d{1,2}$/.test(profile.lead ?? "") || (profile.dayType !== "calendar" && profile.dayType !== "business")) return null;
  return subtractLead(date, Number(profile.lead), profile.dayType === "business");
}
export const repeatWeeks = (profile: SupplierProfile) => profile.repeatWeeks ?? 2;
function scheduledDaysKnown(profile: SupplierProfile) {
  if (!profile.days?.length) return false;
  if (profile.cadence === "weekly") return true;
  return profile.cadence === "fortnightly" && validDate(profile.anchor ?? "") &&
    Number.isInteger(repeatWeeks(profile)) && repeatWeeks(profile) >= 2 && repeatWeeks(profile) <= 52;
}
export function deliveryScheduleMatches(profile: SupplierProfile, date: string): boolean | null {
  if (!validDate(date) || !scheduledDaysKnown(profile)) return null;
  if (!profile.days!.includes(weekday(date))) return false;
  if (profile.cadence === "weekly") return true;
  const elapsed = daysBetween(monday(profile.anchor!), monday(date));
  return elapsed >= 0 && elapsed % (repeatWeeks(profile) * 7) === 0;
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
  const time = rule.mode === "day_before_end" ? "00:00" : rule.time;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return null;
  return wallClock(cutoffDate(date, rule), time);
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
  const cadenceKnown = scheduledDaysKnown(profile);
  const block = (message: string, chinese: string) => { messages.push(message); blockers.push(chinese); };
  if (!cadenceKnown) messages.push("Delivery schedule is unconfirmed for this date. Check with the supplier.");
  else {
    if (!profile.days!.includes(day)) block("Requested date is outside the saved supplier delivery days.", "供应商在该星期不送货。");
    if (profile.cadence === "fortnightly" && profile.days!.includes(day) && deliveryScheduleMatches(profile, date) === false) {
      block("Requested date is outside the saved delivery cycle.", "该日期不在供应商的送货周周期内。");
    }
  }
  const latest = deliveryLeadDate(profile, date);
  if (latest) {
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
      const boundary = melbourneDateTime(clock);
      if (now >= clock) block(`Cutoff missed: ${boundary.date} at ${boundary.time} (Melbourne).`, `已过截单：${boundary.date} ${boundary.time}（墨尔本）。`);
      else messages.push(`Saved rule cutoff: ${boundary.date} at ${boundary.time} (Melbourne).`);
    }
  } else messages.push("Cutoff is unconfirmed.");
  return { eligible: blockers.length === 0, known: cadenceKnown && !!latest && cutoffKnown, messages, blockers };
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
      scheduledDaysKnown(profile) ? `${profile.days!.map(day => DAYS[day]).join(", ")} delivery${profile.cadence === "fortnightly" ? ` (every ${repeatWeeks(profile)} weeks)` : ""}` : "Delivery schedule unconfirmed",
    profile.cutoff ? showCutoff(profile.cutoff) : undefined,
    ...Object.entries(profile.byDay ?? {}).flatMap(([day, cutoff]) =>
      cutoff && profile.days?.includes(Number(day)) ? [`${DAYS[Number(day)]} delivery: ${showCutoff(cutoff)}`] : []),
    ["amount", "both"].includes(supplierMinimumMode(profile)) && has(profile.minimum) ? `Minimum ${minimumCurrency(profile) || "(currency unconfirmed)"} ${profile.minimum}` : undefined,
    supplierFreightMode(profile) === "charged" && has(profile.freeAt) ? `Free freight from ${freightTerms(profile).currency || "(currency unconfirmed)"} ${profile.freeAt}` : undefined,
  ].filter(Boolean).join(" · ");
}

type Lines = ReturnType<typeof selectedLines>;
function comparableTotal(currency: string, basis: SupplierProfile["amountBasis"], lines: Lines) {
  if (!currency || !basis || !lines.every(line => line.price?.currency === currency &&
    line.price.basis === basis && line.unit && !line.issues.includes("Purchase unit needs confirmation"))) return null;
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
  const mode = supplierMinimumMode(profile);
  if (mode === "amount" || mode === "both") {
    const minimum = decimal(profile.minimum ?? "");
    const currency = minimumCurrency(profile), total = comparableTotal(currency, profile.amountBasis, lines);
    const tax = profile.amountBasis === "gross" ? "incl. GST" : "ex GST";
    if (minimum === null) blocks.push(language === "zh" ? "最低订单金额无效，请修改供应商规则。" : "The saved minimum order amount is invalid. Update the supplier rule.");
    else if (minimum > 0n && total === null) blocks.push(language === "zh"
      ? `无法核验最低金额：请确认每项的购买单位、单价、${currency ? currency + " 币种" : "币种"}和 GST 口径。`
      : `Cannot verify the minimum amount. Confirm purchase units, prices, and matching ${currency} / GST basis for every line. No unverified conversion is applied.`);
    else if (total !== null && total < minimum) blocks.push(language === "zh"
      ? `最低 ${currency} ${money(minimum)}（${profile.amountBasis === "gross" ? "含" : "未含"} GST），当前 ${money(total)}，还差 ${money(minimum - total)}。不计运费和折扣。`
      : `Minimum order ${currency} ${money(minimum)} (${tax}); current ${currency} ${money(total)}; short by ${currency} ${money(minimum - total)}. Merchandise only, before freight and discounts.`);
  }
  if (mode === "quantity" || mode === "both") {
    const threshold = decimal(profile.minQuantity ?? "", 3), unit = canonical(profile.minUnit ?? "");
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
  if (supplierFreightMode(profile) !== "charged") return messages;
  const { currency, basis } = freightTerms(profile);
  const total = comparableTotal(currency, basis, lines), freeAt = decimal(profile.freeAt ?? "");
  const charged = currency ? `${currency} ${profile.freight}` : `${profile.freight} (currency unconfirmed)`;
  if (freeAt !== null && total === null) messages.push("Cannot check the free-freight threshold until prices, purchase units, currency and GST basis are confirmed.");
  if (total !== null && freeAt !== null) {
    messages.push(total >= freeAt ? "Draft reaches the saved free-freight threshold."
      : has(profile.freight) ? `Possible freight: ${charged} under the saved threshold rule.` : "Below the free-freight threshold. Freight amount is unconfirmed.");
  } else if (freeAt === null && has(profile.freight)) messages.push(`Recorded freight ${charged}. When it applies is unconfirmed.`);
  return messages;
}
