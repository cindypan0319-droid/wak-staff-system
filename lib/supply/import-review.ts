import { emptyData, key, type Data } from "./model.ts";

export type ReviewChoice = { id: string; label: string; type: "Product" | "Supplier profile" | "Draft" | "Order"; dependencies: string[] };
export const importChoice = (type: ReviewChoice["type"], id: string) => key(type, id);

function supplierName(value: string) {
  try {
    const parts: unknown = JSON.parse(value);
    return Array.isArray(parts) && parts.every(part => typeof part === "string") ? parts.join(" · ") : value;
  } catch { return value; }
}

export function importChoices(data: Data): ReviewChoice[] {
  const productIds = (ids: string[]) => [...new Set(ids.map(id => importChoice("Product", id)))];
  return [
    ...data.catalog.products.map(product => ({ id: importChoice("Product", product.id), type: "Product" as const,
      label: [product.supplier, product.name, product.code].filter(Boolean).join(" · "), dependencies: [] })),
    ...Object.keys(data.methods).map(id => ({ id: importChoice("Supplier profile", id), type: "Supplier profile" as const,
      label: supplierName(id), dependencies: [] })),
    ...Object.entries(data.draft).map(([id, draft]) => ({ id: importChoice("Draft", id), type: "Draft" as const,
      label: `${supplierName(id)} · ${Object.keys(draft.lines).length} lines`, dependencies: productIds(Object.keys(draft.lines)) })),
    ...data.orders.map(order => ({ id: importChoice("Order", order.id), type: "Order" as const,
      label: [order.supplier, order.number || "No order number", order.at.slice(0, 10), order.cancelledAt ? "Cancelled" : ""].filter(Boolean).join(" · "),
      dependencies: productIds(order.lines.map(line => line.id)) })),
  ];
}

/** Creates a new export, never changes local data and cannot carry approved costs or invoices. */
export function reviewedImportBundle(data: Data, selected: ReadonlySet<string>): Data {
  const choices = importChoices(data);
  if (!selected.size || [...selected].some(id => !choices.some(choice => choice.id === id))) {
    throw new Error("Choose real catalogue records, draft or order rows before creating a reviewed copy.");
  }
  if (choices.some(choice => selected.has(choice.id) && choice.dependencies.some(id => !selected.has(id)))) {
    throw new Error("Select the products referenced by each selected draft or order, or leave that record out.");
  }
  const products = data.catalog.products.filter(row => selected.has(importChoice("Product", row.id)));
  const ids = new Set(products.map(row => row.id));
  const pick = <T>(records?: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(records ?? {}).filter(([id]) => ids.has(id)));
  return {
    ...emptyData(),
    catalog: { products, sheets: [] }, productPhotos: pick(data.productPhotos),
    productDetails: pick(data.productDetails), productPreferences: pick(data.productPreferences),
    methods: Object.fromEntries(Object.entries(data.methods).filter(([id]) => selected.has(importChoice("Supplier profile", id)))),
    draft: Object.fromEntries(Object.entries(data.draft).filter(([id]) => selected.has(importChoice("Draft", id)))),
    orders: data.orders.filter(row => selected.has(importChoice("Order", row.id))),
  };
}
