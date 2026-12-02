import type { Product } from "./catalog";
import { addDays, daysBetween, melbourneDay, possibleDelivery, type SupplierProfile } from "./delivery.ts";
import { canonical, decimal, decimalText, invoiceNumber, key, quantity, validDate, type Data, type Order } from "./model.ts";
import { stepForProduct } from "./purchase-quantity.ts";

export type StockItem = { store: string; productId: string; unit: string; pack: string };
export type StockCount = StockItem & { id: string; date: string; qty: string; note: string; coverageFrom?: string };
export type Receipt = StockItem & { id: string; orderId: string; date: string; qty: string };
export type StockAdjustment = StockItem & { id: string; date: string; qty: string; kind: "waste" | "increase" | "decrease"; reason: string };
export type ReorderSettings = { safety: string; coverDays: string; packMultiple: string; maxStock: string; shelfLife: string };

const format = (value: bigint) => (value < 0n ? "-" : "") + decimalText(value < 0n ? -value : value, 3);
export { format as stockQty };
const same = (a: StockItem, b: StockItem) => a.store === b.store && a.productId === b.productId &&
  canonical(a.unit) === canonical(b.unit) && canonical(a.pack) === canonical(b.pack);

export function uniqueOrders(data: Pick<Data, "orders">, store: string, supplier: string) {
  const seenIds = new Set<string>(), seenNumbers = new Set<string>();
  return data.orders.filter(o => o.store === store && o.supplier === supplier)
    .sort((a, b) => a.at.localeCompare(b.at)).filter(order => {
      const number = invoiceNumber(order.number);
      if (seenIds.has(order.id) || (number && seenNumbers.has(number))) return false;
      seenIds.add(order.id);
      if (number) seenNumbers.add(number);
      return !order.cancelledAt && Number.isFinite(Date.parse(order.at));
    });
}

export function purchaseHistory(orders: Order[], from: string, through: string) {
  if (!validDate(from) || !validDate(through) || from > through) return [];
  const weeks = Math.ceil((daysBetween(from, through) + 1) / 7);
  const groups = new Map<string, { name: string; unit: string; pack: string; total: bigint; dates: Set<string>;
    timeline: Map<number, bigint>; latest: { at: string; date: string; qty: bigint } }>();
  for (const order of orders) {
    const date = melbourneDay(new Date(order.at));
    if (date < from || date > through) continue;
    for (const line of order.lines) {
      const qty = decimal(line.qty, 3);
      if (!qty) continue;
      // Unknown pack/unit records remain separate so they cannot inflate a compatible group.
      const id = key(line.id, canonical(line.unit ?? ""), canonical(line.pack ?? ""), line.unit && line.pack ? "" : order.id);
      const group = groups.get(id) ?? { name: line.name, unit: line.unit ?? "Unconfirmed", pack: line.pack ?? "Unconfirmed",
        total: 0n, dates: new Set(), timeline: new Map(), latest: { at: order.at, date, qty } };
      group.total += qty;
      group.dates.add(date);
      if (order.at > group.latest.at) group.latest = { at: order.at, date, qty };
      const bin = Math.floor(daysBetween(from, date) / 7);
      group.timeline.set(bin, (group.timeline.get(bin) ?? 0n) + qty);
      groups.set(id, group);
    }
  }
  return [...groups.entries()].map(([id, group]) => {
    const dates = [...group.dates].sort();
    const intervals = dates.slice(1).map((date, index) => daysBetween(dates[index], date)).sort((a, b) => a - b);
    const middle = Math.floor(intervals.length / 2);
    const typical = intervals.length === 0 ? null : (intervals.length % 2 === 1 ? intervals[middle] : (intervals[middle - 1] + intervals[middle]) / 2);
    return { id, name: group.name, unit: group.unit, pack: group.pack, total: group.total,
      perWeek: group.total * 7n / BigInt(daysBetween(from, through) + 1), typical, recent: group.latest.date,
      recentQty: group.latest.qty, trend: Array.from({ length: Math.min(8, weeks) }, (_, i) => {
        const bin = Math.max(0, weeks - 8) + i, start = addDays(from, bin * 7), end = addDays(start, 6);
        return { start, end: end <= through ? end : through, qty: group.timeline.get(bin) ?? 0n };
      }),
    };
  }).sort((a, b) => a.name.localeCompare(b.name) || a.unit.localeCompare(b.unit));
}

export function stockItem(store: string, product: Product): StockItem | null {
  if (!product.unit || !product.pack || product.issues.includes("Purchase unit needs confirmation")) return null;
  return { store, productId: product.id, unit: product.unit, pack: product.pack };
}
export function stockKey(item: StockItem) {
  return key(item.store, item.productId, canonical(item.unit), canonical(item.pack));
}
export function outstanding(data: Data, item: StockItem, order: Order) {
  const line = order.lines.find(line => line.id === item.productId && line.unit && line.pack && same(item, {
    store: order.store, productId: line.id, unit: line.unit, pack: line.pack,
  }));
  if (!line || order.cancelledAt) return null;
  const ordered = decimal(line.qty, 3);
  if (ordered === null) return null;
  const received = (data.receipts ?? []).filter(row => row.orderId === order.id && same(row, item))
    .reduce((sum, row) => sum + (decimal(row.qty, 3) ?? 0n), 0n);
  return { ordered, received, remaining: ordered > received ? ordered - received : 0n };
}
export function recordReceipt(data: Data, item: StockItem, order: Order, id: string, date: string, qty: string, today: string) {
  if (data.receipts?.some(row => row.id === id)) return data;
  const amount = decimal(qty, 3), open = outstanding(data, item, order);
  if (!open || !amount || amount > open.remaining || !validDate(date) || date > today || date < melbourneDay(new Date(order.at))) {
    throw new Error("Use a valid actual receipt date and a quantity no greater than the unreceived balance.");
  }
  return { ...data, receipts: [...data.receipts ?? [], { ...item, orderId: order.id, id, date, qty }] };
}
export function stockRecords(data: Data, item: StockItem) {
  return {
    counts: (data.counts ?? []).filter(row => same(row, item)).sort((a, b) => a.date.localeCompare(b.date)),
    receipts: (data.receipts ?? []).filter(row => same(row, item)),
    adjustments: (data.adjustments ?? []).filter(row => same(row, item)),
  };
}
const sumQty = (rows: { qty: string }[]) => rows.reduce((sum, row) => sum + (decimal(row.qty, 3) ?? 0n), 0n);

type MeasuredStock = {
  first?: StockCount; latest?: StockCount; days?: number; decrease?: bigint; use?: bigint; available?: bigint; age?: number;
  period?: { received: bigint; increases: bigint; decreases: bigint; waste: bigint };
  message: string | null;
};
export function measureStock(data: Data, item: StockItem, today: string): MeasuredStock {
  const { counts, receipts, adjustments } = stockRecords(data, item);
  const latest = counts.at(-1), first = counts.at(-2);
  if (!latest) return { latest, first, message: "Record a stock count for this exact purchase unit and pack." };
  const tally = (after: string, through: string) => {
    const r = receipts.filter(row => row.date > after && row.date <= through);
    const a = adjustments.filter(row => row.date > after && row.date <= through);
    return { received: sumQty(r), increases: sumQty(a.filter(row => row.kind === "increase")),
      decreases: sumQty(a.filter(row => row.kind === "decrease")), waste: sumQty(a.filter(row => row.kind === "waste")) };
  };
  const since = tally(latest.date, today);
  if (!first) return { latest, first, message: "A second count and complete receipt and loss records are needed to estimate usage." };
  const period = tally(first.date, latest.date), days = daysBetween(first.date, latest.date);
  const initial = decimal(first.qty, 3)!, ending = decimal(latest.qty, 3)!;
  const decrease = initial + period.received + period.increases - ending;
  const use = decrease - period.waste - period.decreases;
  const observed = { latest, first, period, days, decrease };
  if (days < 7) return { ...observed, message: "At least seven days between counts are needed for a usage estimate." };
  if (latest.coverageFrom !== first.id) return { ...observed, message: "Receipt, waste and adjustment coverage for this period has not been confirmed." };
  if (use < 0n) return { ...observed, message: "Stock movements do not reconcile. Check counts, receipts and adjustments." };
  // Estimate the stock in between counts using the observed rate and subsequently recorded movements.
  const age = daysBetween(latest.date, today);
  const available = ending + since.received + since.increases - since.waste - since.decreases - use * BigInt(age) / BigInt(days);
  return { ...observed, use, available, age, message: age > 3
    ? "The last count is more than three days old. Update it before using a reorder quantity."
    : available < 0n ? "Estimated stock is negative. Check movements or recount before using a reorder quantity." : null };
}

export function suggestOrder(data: Data, item: StockItem, product: Product, orders: Order[], profile: SupplierProfile | undefined,
  settings: ReorderSettings | undefined, now: Date) {
  const today = melbourneDay(now);
  const stock = measureStock(data, item, today);
  const open = orders.flatMap(order => {
    const status = outstanding(data, item, order);
    return status?.remaining ? [{ date: order.expectedDelivery, remaining: status.remaining }] : [];
  });
  const pending = open.reduce((sum, row) => sum + row.remaining, 0n);
  if (product.inactive) return { stock, pending, message: "商品已停用。仍可查看库存和收货记录，但不会推荐补货。" };
  if (stock.message || !stock.days || stock.use === undefined || stock.available === undefined) {
    return { stock, pending, message: stock.message ?? "More stock records are needed." };
  }
  const date = possibleDelivery(profile, now);
  if (!date) return { stock, pending, message: "Confirm delivery days, lead time and cutoff before estimating a reorder quantity." };
  const safety = decimal(settings?.safety ?? "", 3);
  const increment = stepForProduct(product);
  const cover = Number(settings?.coverDays), multiple = quantity(settings?.packMultiple || increment, increment);
  const max = decimal(settings?.maxStock ?? "", 3), life = Number(settings?.shelfLife);
  if (safety === null || !Number.isInteger(cover) || cover < 1 || cover > 90 || !multiple ||
      (settings?.maxStock && max === null) || (settings?.shelfLife && (!Number.isInteger(life) || life < 1 || life > 365))) {
    return { stock, pending, message: "Set coverage days, safety stock and a valid purchase multiple in the reorder settings." };
  }
  const ahead = daysBetween(today, date), coverage = ahead + cover;
  const use = stock.use, observedDays = BigInt(stock.days);
  const forecast = (days: number) => (use * BigInt(days) + observedDays - 1n) / observedDays;
  const target = forecast(coverage) + safety;
  const timely = open.filter(row => row.date && row.date >= today && row.date <= date).reduce((sum, row) => sum + row.remaining, 0n);
  const net = target - stock.available - timely;
  let suggested = net > 0n ? (net + multiple - 1n) / multiple * multiple : 0n;
  const atDelivery = stock.available + timely - forecast(ahead);
  const onArrival = atDelivery > 0n ? atDelivery : 0n;
  const maxOrderFromStorage = max === null ? suggested : max - onArrival;
  const limits = [maxOrderFromStorage, life > 0 ? forecast(life) : suggested];
  const cap = limits.reduce((min, value) => value < min ? value : min, suggested);
  const warns = [];
  if (cap < suggested) { suggested = cap > 0n ? cap / multiple * multiple : 0n; warns.push("Quantity limited by storage or shelf life."); }
  if (atDelivery < 0n) warns.push("Stock may run short before the earliest delivery under saved rules.");
  if (timely < pending) warns.push("Outstanding quantities with no confirmed timely date are excluded.");
  return { stock, pending, timely, date, coverage, target, suggested, multiple, warns, message: null };
}
