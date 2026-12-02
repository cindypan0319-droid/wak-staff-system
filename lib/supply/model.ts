import type { Catalog, Price, Product } from "./catalog";
import type { SupplierProfile } from "./delivery";
import type { StockCount, Receipt, StockAdjustment, ReorderSettings } from "./stock";
import { categoryLabel, effectiveCategory, type ProductCategory, type ProductCategoryDefinition, type ProductPreference } from "./categories.ts";
import { stepForProduct } from "./purchase-quantity.ts";
import type { PhotoIndex, ProductDetails } from "./photos";
import { invoiceOrderReviewError } from "./invoice-orders.ts";

export type Draft = { note: string; orderNumber: string; requestedDelivery?: string; lines: Record<string, { qty: string; note: string }>;
  specialRequest?: { chinese: string; english: string; confirmedEnglish?: string; confirmedChinese?: string; position?: "items" | "end" };
  orderEmail?: { key: string; value: import("./order-email").OrderEmailSnapshot } };
export type Order = { id: string; store: string; supplier: string; at: string; number: string; note: string;
  lines: (ReturnType<typeof selectedLines>[number] & { categoryAtOrder?: ProductCategory; categoryLabelAtOrder?: string })[];
  requestedDelivery?: string; supplierRules?: SupplierProfile;
  expectedDelivery?: string; cancelledAt?: string;
  email?: import("./order-email").OrderEmailSnapshot;
};
export type InvoiceLine = {
  id: string; code: string; description: string; qty: string; unit: string; pack: string;
  price: string; amount: string; gst: string; basis: Price["basis"]; special: string;
  productId: string; reviewedAgainst?: Price | null; decision?: "update" | "keep" | "hold";
  source: string; page: string; confidence: number | null;
  orderAllocations?: { orderId: string; qty: string }[];
};
export type Cost = { number: string; date: string; category: string; currency: string; total: string; gst: string };
export type ApprovedCost = Cost & { at: string; legacyId?: string; adjustmentOf?: string; reason?: string };
export type Invoice = Cost & {
  id: string; store: string; supplier: string; kind: "invoice" | "credit"; against: string;
  digest: string; file?: import("./attachments").InvoiceAttachment; lines: InvoiceLine[]; shipping: string; discount: string;
  imageDigests?: string[];
  source: "manual" | "pdf_text" | "mock"; raw: { page: number; text: string }[];
  scan: "waiting" | "reading" | "review" | "failed"; scanError?: string; cost?: ApprovedCost; audit: string[];
  orderId?: string; payment?: "unpaid" | "paid"; adjustmentReason?: string; distinctReason?: string;
  orderIds?: string[]; orderReferences?: string; supplierDetected?: string; partialBilling?: boolean;
  orderReview?: Record<string, { decision: "accept" | "reject" | "hold"; reason: string; reviewer: string; at: string }>;
  recognition?: import("./recognition").InvoiceRecognitionResult;
};
export type History = { store: string; supplier: string; productId: string; invoiceId: string; lineId: string; old: Price | null; next: Price; pack: string; unit: string; at: string; reviewer: string };
export type Data = {
  version: number; catalog: Catalog;
  draft: Record<string, Draft>; orders: Order[];
  methods: Record<string, SupplierProfile>;
  invoices: Invoice[]; prices: Record<string, Price>; history: History[];
  aliases: Record<string, string>; legacy: (Cost & { id: string; supplier: string; store: string })[];
  storeTransfers?: { source: string; at: string }[];
  archivedDrafts?: { id: string; supplier: string; source: string; draft: Draft }[];
  archivedPrices?: { source: string; productId: string; price: Price }[];
  receipts?: Receipt[];
  counts?: StockCount[];
  adjustments?: StockAdjustment[];
  reorder?: Record<string, ReorderSettings>;
  productPreferences?: Record<string, ProductPreference>;
  productCategories?: ProductCategoryDefinition[];
  productDetails?: Record<string, ProductDetails>;
  productPhotos?: PhotoIndex;
  invoicePhotos?: PhotoIndex;
  referencePriceHistory?: import("./reference-prices").ReferencePriceHistory[];
};
export const emptyData = (): Data => ({
  version: 0, catalog: { products: [], sheets: [] }, draft: {}, orders: [], methods: {},
  invoices: [], prices: {}, history: [], aliases: {}, legacy: [],
});
export const emptyDraft = (): Draft => ({ note: "", orderNumber: "", lines: {} });
export const key = (...parts: string[]) => JSON.stringify(parts);
export const canonical = (text: string) => text.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
export const invoiceNumber = (text: string) => canonical(text).replace(/[\s-]/g, "");

// Integer minor units. Unit prices retain four decimal places.
export function decimal(value: string, scale = 2): bigint | null {
  const match = /^(\d{1,10})(?:\.(\d+))?$/.exec(value.trim());
  if (!match || (match[2]?.length ?? 0) > scale) return null;
  return BigInt(match[1] + (match[2] ?? "").padEnd(scale, "0"));
}
export function money(value: bigint) {
  const absolute = value < 0n ? -value : value;
  return `${value < 0n ? "-" : ""}${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`;
}
export function decimalText(value: bigint, scale: number) {
  const digits = String(value).padStart(scale + 1, "0");
  return `${digits.slice(0, -scale)}.${digits.slice(-scale)}`.replace(/\.?0+$/, "");
}
export function quantity(value: string, step: string) {
  if (!value.trim()) return 0n;
  const amount = decimal(value, 3), increment = decimal(step, 3);
  return amount !== null && increment && amount % increment === 0n ? amount : null;
}
export function priceFor(data: Pick<Data, "prices">, store: string, product: Product): Price | null {
  return data.prices[key(store, product.id)] ?? product.price;
}
export function mergeCatalog(previous: Catalog, incoming: Catalog): Catalog {
  const products = new Map(previous.products.map(p => [p.id, p]));
  const skuKey = (p: Product) => key(canonical(p.supplier), canonical(p.code));
  function bySku(rows: Product[]) {
    const index = new Map<string, Product[]>();
    for (const row of rows) {
      if (!row.code.trim()) continue;
      const id = skuKey(row);
      index.set(id, [...index.get(id) ?? [], row]);
    }
    return index;
  }
  const existingSku = bySku(previous.products), incomingSku = bySku(incoming.products);
  for (const product of incoming.products) {
    if (products.has(product.id)) continue;
    const existing = existingSku.get(skuKey(product));
    // A supplier SKU already entered by hand takes precedence over an incoming Excel row.
    if (existing?.some(item => item.origin === "manual" || item.inactive)) continue;
    const before = existing?.length === 1 && incomingSku.get(skuKey(product))?.length === 1 ? existing[0] : undefined;
    if (before && sourcePackKey(before) === sourcePackKey(product)) {
      // A uniquely identified supplier SKU with unchanged specification may change its source label.
      if (!before.editedLocally) products.set(before.id, { ...before, name: product.name, description: product.description ?? before.description, source: product.source });
    } else products.set(product.id, product);
  }
  return { products: [...products.values()], sheets: incoming.sheets };
}
function sourcePackKey(product: Product) {
  let unit = canonical(product.unit ?? ""), pack = canonical(product.pack ?? "");
  try {
    const id = JSON.parse(product.id);
    if (Array.isArray(id) && id.length === 5 && id[0] === canonical(product.supplier) && id[1] === canonical(product.code)) {
      // Use original workbook fields even if purchase packaging was verified locally later.
      unit = id[3];
      pack = id[4];
    }
  } catch { /* Locally created products use UUIDs. */ }
  const label = canonical(product.name);
  const sizes = (label.match(/\d+(?:[.,]\d+)?(?:\s*(?:kg|mg|gm|g|ml|lt|l|cm|mm|oz|pk|ct|s)\b)?/g) ?? [])
    .map(size => size.replace(/\s/g, ""));
  const containers = label.match(/\b(?:ctn|carton|box|bag|pack|case|packet|pouch|bottle|tub|roll)\b/g) ?? [];
  return key(unit, pack, ...sizes, ...containers);
}
export function selectedLines(data: Pick<Data, "catalog" | "prices">, store: string, supplier: string, draft: Pick<Draft, "lines">) {
  return data.catalog.products.filter(p => p.supplier === supplier).flatMap(p => {
    const selection = draft.lines[p.id];
    return selection && selection.qty && decimal(selection.qty, 3) !== 0n
      ? [{ ...p, step: stepForProduct(p), price: priceFor(data, store, p), qty: selection.qty, note: selection.note }] : [];
  });
}
export function estimate(lines: ReturnType<typeof selectedLines>) {
  const totals = new Map<string, bigint>();
  let incomplete = false;
  for (const line of lines) {
    const subtotal = lineSubtotal(line);
    if (subtotal === null) { incomplete = true; continue; }
    const label = `${line.price?.currency ?? "Currency unconfirmed"} · ${line.price?.basis ?? "unknown"} GST basis`;
    totals.set(label, (totals.get(label) ?? 0n) + subtotal);
    if (!line.price?.currency || line.price.basis === "unknown") incomplete = true;
  }
  return { totals, incomplete };
}
export function lineSubtotal(line: ReturnType<typeof selectedLines>[number]) {
  const qty = quantity(line.qty, line.step);
  const price = line.price ? decimal(line.price.amount, 4) : null;
  return qty && price !== null && line.unit ? (qty * price + 50000n) / 100000n : null;
}
export function snapshot(data: Data, store: string, supplier: string, draft: Draft, id: string, at: string): Order {
  const lines = selectedLines(data, store, supplier, draft);
  if (lines.some(line => line.inactive)) throw new Error("Remove inactive products from the draft before marking the order placed.");
  if (!lines.length || lines.some(line => !quantity(line.qty, line.step) || !line.unit || line.issues.includes("Purchase unit needs confirmation"))) {
    throw new Error("Confirm purchase units and enter valid quantities before marking the order placed.");
  }
  if (draft.requestedDelivery && !validDate(draft.requestedDelivery)) throw new Error("Enter a valid requested delivery date.");
  const rules = data.methods[key(supplier)];
  return { id, at, store, supplier, number: draft.orderNumber, note: draft.note,
    lines: lines.map(line => {
      const categoryAtOrder = effectiveCategory(line, data.productPreferences?.[line.id], data.productCategories);
      return { ...line, categoryAtOrder, categoryLabelAtOrder: categoryLabel(categoryAtOrder, data.productCategories) };
    }),
    requestedDelivery: draft.requestedDelivery || undefined, supplierRules: rules ? structuredClone(rules) : undefined };
}
export function matchProduct(data: Data, supplier: string, line: InvoiceLine) {
  const products = data.catalog.products.filter(product => product.supplier === supplier);
  const codes = products.filter(p => !!line.code.trim() && canonical(p.code) === canonical(line.code));
  if (codes.length === 1) return { exact: codes[0], candidates: codes };
  const alias = data.aliases[key(supplier, canonical(line.description), canonical(line.unit), canonical(line.pack))];
  const known = products.find(p => p.id === alias);
  if (known) return { exact: known, candidates: [known, ...codes.filter(p => p !== known)] };
  const tokens = canonical(line.description).split(/[^\p{L}\p{N}]+/u).filter(word => word.length >= 3);
  const candidates = products.map(p => {
    const name = canonical(p.name);
    const score = tokens.filter(word => name.includes(word)).length;
    return { p, score: score + (score > 0 && line.pack && canonical(p.pack ?? "") === canonical(line.pack) ? 2 : 0) };
  }).filter(p => p.score > 0).sort((a, b) => b.score - a.score).slice(0, 6).map(x => x.p);
  return { exact: null, candidates: [...new Set([...codes, ...candidates])] };
}
export function comparePrice(data: Data, invoice: Invoice, line: InvoiceLine) {
  if (invoice.scan !== "review") return { error: "Finish document review before changing prices." };
  const product = data.catalog.products.find(p => p.id === line.productId && p.supplier === invoice.supplier);
  const old = product ? priceFor(data, invoice.store, product) : null;
  const amount = decimal(line.price, 4);
  if (!product) return { error: "Choose a product before price review." };
  if (invoice.kind === "credit" || line.special !== "standard") return { error: "Credits and exceptional lines require manual handling." };
  if (!product.unit || !product.pack || canonical(product.unit) !== canonical(line.unit) || canonical(product.pack) !== canonical(line.pack)) {
    return { error: "Purchase unit and pack size must both match." };
  }
  if (!old?.effective || old.basis === "unknown" || old.basis !== line.basis || old.currency !== invoice.currency || amount === null || !validDate(invoice.date)) {
    return { error: "Verify the existing price, effective date, currency, tax basis and proposed price first." };
  }
  if (old.effective && invoice.date <= old.effective) return { error: "Invoice date must be later than the current price's effective date." };
  const previous = decimal(old.amount, 4);
  if (previous === null) return { error: "Existing price is invalid." };
  const difference = amount - previous;
  const percent = previous === 0n ? null : Number((difference * 10000n) / previous) / 100;
  return { old, difference, percent, next: { ...old, amount: line.price, effective: invoice.date } satisfies Price };
}
export function validDate(value: string) {
  const date = new Date(value);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
export function duplicateCosts(data: Data, invoice: Invoice) {
  const rows = [...data.invoices.flatMap(i => i.id !== invoice.id && i.cost && !i.cost.adjustmentOf ? [{ ...i.cost, id: i.id, supplier: i.supplier, store: i.store, digest: i.digest, legacy: false }] : []),
    ...data.legacy.map(i => ({ ...i, digest: "", legacy: true }))];
  return rows.flatMap(i => {
    if (i.store !== invoice.store || canonical(i.supplier) !== canonical(invoice.supplier)) return [];
    const hardMatch = (!!invoice.digest && i.digest === invoice.digest)
      || (!!invoiceNumber(invoice.number) && invoiceNumber(i.number) === invoiceNumber(invoice.number));
    const possible = i.date === invoice.date && decimal(i.total) !== null && decimal(i.total) === decimal(invoice.total);
    return hardMatch || possible ? [{ ...i, hardMatch }] : [];
  });
}
export function reconciliation(invoice: Invoice) {
  const shipping = decimal(invoice.shipping), discount = decimal(invoice.discount), gst = decimal(invoice.gst);
  if (!invoice.lines.length || shipping === null || discount === null || gst === null) return null;
  let net = shipping - discount;
  for (const line of invoice.lines) {
    const amount = decimal(line.amount), lineGst = decimal(line.gst);
    if (amount === null || line.basis === "unknown" || (line.basis === "gross" && (lineGst === null || lineGst > amount))) return null;
    const netLine = line.basis === "gross" ? amount - lineGst! : amount;
    net += line.special === "discount" ? -netLine : netLine;
  }
  const total = decimal(invoice.total);
  return total === null ? null : net + gst - total;
}
export function approveCost(data: Data, invoice: Invoice, at: string, acknowledged: boolean, legacyId?: string): ApprovedCost {
  if (invoice.cost) return invoice.cost;
  if (invoice.scan !== "review") throw new Error("Finish document review before confirming cost.");
  const reviewError = invoiceOrderReviewError(data, invoice);
  if (reviewError) throw new Error(reviewError);
  const total = decimal(invoice.total), gst = decimal(invoice.gst);
  if (!invoice.store || !invoice.supplier || !invoiceNumber(invoice.number) || !invoice.category.trim() || !validDate(invoice.date)
    || invoice.currency !== "AUD" || !total || gst === null || gst > total) throw new Error("Check store, supplier, invoice number, date, category, AUD total and GST.");
  const candidates = duplicateCosts(data, invoice);
  if (legacyId) {
    const legacy = candidates.find(i => i.id === legacyId && i.legacy);
    if (!legacy || invoice.kind === "credit" || legacy.date !== invoice.date || invoiceNumber(legacy.number) !== invoiceNumber(invoice.number)
      || decimal(legacy.total) !== total || decimal(legacy.gst) !== gst || legacy.category !== invoice.category || legacy.currency !== invoice.currency) {
      throw new Error("Correct the invoice fields to match the existing receipt before linking.");
    }
  } else if (candidates.some(i => i.hardMatch) || (candidates.length && !invoice.distinctReason?.trim())) {
    throw new Error("Possible duplicate. Review the existing document before confirming.");
  }
  const difference = reconciliation(invoice);
  if ((difference !== 0n || reconciliationNotes(invoice).length) && !acknowledged) {
    throw new Error("Review and acknowledge the line reconciliation before confirming.");
  }
  if (invoice.kind === "credit") {
    if (!invoice.adjustmentReason?.trim()) throw new Error("Enter a reason for the cost adjustment.");
    const original = data.invoices.find(i => i.id === invoice.against && i.store === invoice.store && i.supplier === invoice.supplier && i.kind === "invoice" && i.cost);
    if (!original?.cost || original.cost.currency !== invoice.currency || original.cost.category !== invoice.category || invoice.date < original.cost.date) throw new Error("Select an original confirmed invoice in the same category.");
    const credits = data.invoices.filter(i => i.against === original.id && !!i.cost);
    if (total + credits.reduce((sum, i) => sum + (decimal(i.cost!.total) ?? 0n), 0n) > (decimal(original.cost.total) ?? 0n) ||
        gst + credits.reduce((sum, i) => sum + (decimal(i.cost!.gst) ?? 0n), 0n) > (decimal(original.cost.gst) ?? 0n)) throw new Error("Credits exceed the original invoice total or GST.");
  }
  return { number: invoice.number.trim(), date: invoice.date, category: invoice.category.trim(), currency: invoice.currency, total: invoice.total, gst: invoice.gst, at, legacyId, reason: invoice.adjustmentReason?.trim() };
}

export function reconciliationNotes(invoice: Invoice) {
  const notes: string[] = [];
  let lineTax = 0n;
  let taxesComplete = invoice.lines.length > 0;
  invoice.lines.forEach((line, index) => {
    const tax = decimal(line.gst);
    if (tax === null) taxesComplete = false;
    else lineTax += line.special === "discount" ? -tax : tax;
    if (line.special !== "standard") return;
    const unitPrice = decimal(line.price, 4), qty = decimal(line.qty, 3), amount = decimal(line.amount);
    if (unitPrice !== null && qty !== null && amount !== null && (unitPrice * qty + 50000n) / 100000n !== amount) {
      notes.push(`Line ${index + 1}: quantity × unit price differs from its line amount. Check the unit basis or line discount.`);
    }
  });
  if (decimal(invoice.shipping) && invoice.lines.some(line => line.special === "freight")) notes.push("Freight is present both as a line and in the header.");
  if (decimal(invoice.discount) && invoice.lines.some(line => line.special === "discount")) notes.push("Discount is present both as a line and in the header.");
  if (taxesComplete && !decimal(invoice.shipping) && !decimal(invoice.discount) && decimal(invoice.gst) !== lineTax) {
    notes.push("Sum of line GST differs from the invoice GST.");
  }
  return notes;
}
export function totalCost(data: Data, store: string, from: string, through: string) {
  const inRange = (c: Cost) => (!from || c.date >= from) && (!through || c.date <= through);
  const legacy = data.legacy.filter(i => i.store === store && inRange(i)).reduce((sum, i) => sum + (decimal(i.total) ?? 0n), 0n);
  return data.invoices.reduce((sum, i) => i.store === store && i.cost && !i.cost.legacyId && inRange(i.cost)
    ? sum + (decimal(i.cost.total) ?? 0n) * (i.kind === "credit" ? -1n : 1n) : sum, legacy);
}
