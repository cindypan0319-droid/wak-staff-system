import { melbourneDay } from "./delivery.ts";
import { canonical, decimal, key, priceFor, validDate, type Data } from "./model.ts";
import type { Price, Product } from "./catalog";

export const PRICE_BATCH_LIMIT = 200;
export type ReferencePriceInput = { productId: string; amount: string; unit: string; currency: string; basis: "net" | "gross"; effective: string };
export type ReferencePriceSource = { kind: "manual" | "list"; label: string };
export type ReferencePriceHistory = {
  productId: string; supplier: string; store: string; old: Price | null; next: Price; oldUnit: string | null; unit: string;
  at: string; reviewer: string; source: ReferencePriceSource;
};
export class ReferencePriceError extends Error {}

export function normalizeReferencePrice(row: ReferencePriceInput, now: Date): ReferencePriceInput {
  const amount = row.amount.trim(), unit = row.unit.trim(), currency = row.currency.trim().toUpperCase(), effective = row.effective.trim();
  if (!amount || !decimal(amount, 4)) throw new ReferencePriceError("参考单价须大于零；空白价格不得覆盖旧价。");
  if (!unit || unit.length > 40) throw new ReferencePriceError("请填写购买单位；规格与包装容量不会自动换算。");
  if (!/^[A-Z]{3}$/.test(currency) || (row.basis !== "net" && row.basis !== "gross"))
    throw new ReferencePriceError("请确认三字母币种及含税／未税口径。");
  if (!validDate(effective) || effective > melbourneDay(now)) throw new ReferencePriceError("生效日期必须有效且不能晚于墨尔本今天。");
  return { productId: row.productId, amount, unit, currency, basis: row.basis, effective };
}

export function referenceCandidates(products: Product[], supplier: string, code: string, name: string) {
  const scoped = products.filter(product => canonical(product.supplier) === canonical(supplier));
  const byCode = code.trim() ? scoped.filter(product => canonical(product.code) === canonical(code)) : [];
  if (byCode.length) return { candidates: byCode, exact: byCode.length === 1 };
  const byName = name.trim() ? scoped.filter(product => canonical(product.name) === canonical(name)) : [];
  return { candidates: byName.length ? byName : scoped, exact: false };
}

export function updateReferencePrices(data: Data, store: string, inputs: ReferencePriceInput[], source: ReferencePriceSource, reviewer: string, now: Date) {
  if (!inputs.length || inputs.length > PRICE_BATCH_LIMIT || new Set(inputs.map(input => input.productId)).size !== inputs.length)
    throw new ReferencePriceError("请选择不重复的商品，每批最多 200 项。");
  const label = source.label.trim();
  if (!label || label.length > 180 || !["manual", "list"].includes(source.kind)) throw new ReferencePriceError("请填写价格来源。");
  const previous = data.referencePriceHistory ?? [];
  const records: ReferencePriceHistory[] = [];
  const prices = { ...data.prices }, changed = new Map<string, Product>();
  for (const input of inputs) {
    const row = normalizeReferencePrice(input, now);
    const product = data.catalog.products.find(product => product.id === row.productId);
    if (!product) throw new ReferencePriceError("商品已不存在，请重新打开预览。");
    const old = priceFor(data, store, product);
    const next = { amount: row.amount, currency: row.currency, basis: row.basis, effective: row.effective } satisfies Price;
    if (old?.effective && validDate(old.effective) && row.effective < old.effective)
      throw new ReferencePriceError(`${product.name}：新生效日期早于已有参考价，不能覆盖。`);
    if (old && decimal(old.amount, 4) === decimal(next.amount, 4) && old.currency === next.currency &&
        old.basis === next.basis && old.effective === next.effective && product.unit === row.unit) continue;
    if (product.unit !== row.unit || product.issues.includes("Purchase unit needs confirmation")) {
      changed.set(product.id, { ...product, unit: row.unit, editedLocally: true,
        issues: product.issues.filter(issue => issue !== "Purchase unit needs confirmation") });
    }
    prices[key(store, product.id)] = next;
    records.push({ productId: product.id, supplier: product.supplier, store, old, next, oldUnit: product.unit, unit: row.unit,
      at: now.toISOString(), reviewer, source: { kind: source.kind, label } });
  }
  if (!records.length) throw new ReferencePriceError("没有需要更新的价格。");
  if (previous.length + records.length > 5000) throw new ReferencePriceError("价格历史已达容量限制。请联系管理员；现有历史不会被清除。");
  return { catalog: { ...data.catalog, products: data.catalog.products.map(product => changed.get(product.id) ?? product) },
    prices, referencePriceHistory: [...previous, ...records] };
}
