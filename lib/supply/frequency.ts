import { addDays, melbourneDay } from "./delivery.ts";
import { decimal, type Order } from "./model.ts";
import type { Product } from "./catalog";
import type { ProductPreference } from "./categories";

export type ProductFrequency = { count: number; count90: number; lastAt: string; lastDate: string };
export type ProductSort = "frequent" | "recent" | "name";

const productNames = new Intl.Collator("en-AU", { sensitivity: "base" });
const productCodes = new Intl.Collator("en-AU", { numeric: true });
const productIds = new Intl.Collator("en-AU");
const byName = (a: Product, b: Product) => productNames.compare(a.name, b.name) ||
  productCodes.compare(a.code, b.code) || productIds.compare(a.id, b.id);

export function compareProducts(a: Product, b: Product, stat: Map<string, ProductFrequency>, sort: ProductSort,
  preferences?: Record<string, ProductPreference>) {
  const left = stat.get(a.id), right = stat.get(b.id);
  const pinned = Number(!!preferences?.[b.id]?.favorite) - Number(!!preferences?.[a.id]?.favorite);
  const frequency = sort === "frequent" ? (right?.count90 ?? 0) - (left?.count90 ?? 0) : 0;
  const latest = sort === "recent" || (sort === "frequent" && (left?.count90 ?? 0) > 0)
    ? (right?.lastAt ?? "").localeCompare(left?.lastAt ?? "") : 0;
  return pinned || frequency || latest || byName(a, b);
}

export function purchaseFrequency(orders: Order[], now: Date, days: number) {
  const today = melbourneDay(now);
  const start = addDays(today, 1 - days);
  const start90 = addDays(today, -89);
  const stats = new Map<string, ProductFrequency>();
  for (const order of orders) {
    const timestamp = new Date(order.at);
    if (!Number.isFinite(timestamp.getTime()) || timestamp > now) continue;
    const date = melbourneDay(timestamp);
    const products = new Set(order.lines.filter(line => (decimal(line.qty, 3) ?? 0n) > 0n).map(line => line.id));
    for (const id of products) {
      const current = stats.get(id) ?? { count: 0, count90: 0, lastAt: "", lastDate: "" };
      if (date >= start) current.count++;
      if (date >= start90) current.count90++;
      const at = timestamp.toISOString();
      if (at > current.lastAt) { current.lastAt = at; current.lastDate = date; }
      stats.set(id, current);
    }
  }
  return stats;
}
