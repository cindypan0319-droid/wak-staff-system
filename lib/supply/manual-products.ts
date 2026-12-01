import type { Price, Product } from "./catalog";
import { canonical, decimal, validDate } from "./model.ts";
import { wholePurchaseUnit } from "./purchase-quantity.ts";

export const supplierNames = (products: Product[]) => [...new Set(products.map(p => p.supplier))];

export function findProductDuplicate(products: Product[], value: Pick<Product, "id" | "supplier" | "name" | "code" | "pack">, original?: Product) {
  const candidate = (p: Product) => p.id !== value.id && canonical(p.supplier) === canonical(value.supplier);
  const code = canonical(value.code);
  if (code && (!original || code !== canonical(original.code) || canonical(value.supplier) !== canonical(original.supplier))) {
    const found = products.find(p => candidate(p) && canonical(p.code) === code);
    if (found) return { product: found, type: "code" as const };
  }
  const sameNameAndPack = (p: Product) => canonical(p.name) === canonical(value.name) && canonical(p.pack ?? "") === canonical(value.pack ?? "");
  if (!code && (!original || canonical(original.code) || !sameNameAndPack(original))) {
    const found = products.find(p => candidate(p) && sameNameAndPack(p));
    if (found) return { product: found, type: "possible" as const };
  }
  return null;
}

export type ProductInput = {
  id: string; supplier: string; code: string; name: string; pack: string; unit: string; step: string;
  amount: string; currency: string; basis: Price["basis"]; effective: string; inactive: boolean; stepExplicit?: boolean;
};

export function validateManualProduct(input: ProductInput, original?: Product, lockedPrice = false): Product {
  const name = input.name.trim(), supplier = input.supplier.trim(), unit = input.unit.trim(), pack = input.pack.trim();
  const code = input.code.trim(), step = input.step.trim(), amount = input.amount.trim(), effective = input.effective.trim();
  const currency = input.currency.trim().toUpperCase();
  if (!name || !supplier || !unit || !decimal(step, 3)) throw new Error("Enter a supplier, product name, purchase unit and a positive quantity increment (up to 3 decimals).");
  if (wholePurchaseUnit(unit) && decimal(step, 3)! % 1000n !== 0n) throw new Error(`${unit} 按完整单位采购，每次加减数量必须是正整数。`);
  if (name.length > 200 || supplier.length > 100 || code.length > 80 || unit.length > 40 || pack.length > 160) throw new Error("Shorten the supplier or product fields.");
  if (!lockedPrice && ((amount && !decimal(amount, 4)) || (currency && !/^[A-Z]{3}$/.test(currency)) || (effective && !validDate(effective)))) {
    throw new Error("Enter a positive reference price or leave it blank. Check the currency and effective date.");
  }
  const price = lockedPrice ? original?.price ?? null :
    amount ? { amount, currency: currency || null, basis: input.basis, effective: effective || null } : null;
  return {
    ...(original ?? { origin: "manual", base: null, revision: null, gst: null, source: [], issues: [] }),
    id: input.id, supplier, name, unit, code, step, stepExplicit: input.stepExplicit || original?.stepExplicit || undefined,
    pack: pack || null, price, inactive: input.inactive, editedLocally: true,
    referenceTerms: lockedPrice ? original?.referenceTerms :
      !price && (currency || input.basis !== "unknown") ? { currency: currency || null, basis: input.basis } : undefined,
    issues: (original?.issues ?? []).filter(issue => issue !== "Purchase unit needs confirmation"),
  };
}
