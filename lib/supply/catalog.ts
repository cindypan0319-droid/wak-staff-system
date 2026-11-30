import type { Workbook, Cell } from "exceljs";

export type Price = { amount: string; basis: "net" | "gross" | "unknown"; currency: string | null; effective: string | null };
export type Product = {
  id: string; supplier: string; code: string; name: string; unit: string | null;
  description?: string | null;
  origin?: "manual";
  inactive?: boolean;
  editedLocally?: boolean;
  referenceTerms?: Pick<Price, "currency" | "basis">;
  pack: string | null; step: string; price: Price | null; base: string | null;
  revision: string | null; gst: string | null; source: number[]; issues: string[];
};
export type Catalog = { products: Product[]; sheets: { name: string; headers: string[]; rows: number; formulas: number; skipped: number[] }[] };

type Layout = { header: number; price: number; unit?: number; pack?: number; gst?: number; revision?: number; revisedGst?: number; net?: boolean };
const layouts: Record<string, Layout> = {
  "Extra Foods": { header: 2, unit: 4, price: 6, revision: 7 },
  Schweppes: { header: 2, price: 4, gst: 5, revision: 6, revisedGst: 7, net: true },
  "Tek Food": { header: 2, price: 4, gst: 5, revision: 6, revisedGst: 7 },
  "O'Kelly": { header: 2, unit: 4, pack: 5, price: 6, gst: 7, net: true },
  OPACK: { header: 2, pack: 4, price: 5, gst: 6 },
  "DC Packaging": { header: 6, pack: 4, price: 5, gst: 6 },
};

export const normal = (value: string) => value.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
const knownUnits = new Set(["BAG", "TUB", "CAN", "CTN", "BKT", "PACK", "BTL", "DRUM", "SQ.TIN", "JAR", "PKT", "ROLL", "CONT", "REAM", "EA", "KG"]);

function cellValue(cell: Cell): string {
  if (!cell.formula) return cell.text.trim();
  const result = cell.result;
  return typeof result === "string" || typeof result === "number" ? String(result).trim() : "";
}

export function readCatalog(workbook: Workbook): Catalog {
  const products: Product[] = [];
  const bySourceValues = new Map<string, Product>();
  const sheets: Catalog["sheets"] = [];
  for (const sheet of workbook.worksheets) {
    const layout = layouts[sheet.name];
    if (!layout) throw new Error("Workbook contains an unmapped supplier sheet.");
    const header = sheet.getRow(layout.header);
    if (!/description/i.test(cellValue(header.getCell(3))) || !cellValue(header.getCell(layout.price))) {
      throw new Error("Workbook headers do not match the supplier template.");
    }
    const stats = { name: sheet.name, headers: Array.from({ length: sheet.columnCount - 1 }, (_, i) => cellValue(header.getCell(i + 2))), rows: 0, formulas: 0, skipped: [] as number[] };
    sheet.eachRow((row) => {
      row.eachCell((cell) => { if (cell.formula) stats.formulas++; });
      if (row.number <= layout.header) return;
      const get = (col?: number) => col ? cellValue(row.getCell(col)) : "";
      const code = get(2), name = get(3);
      if (!code || !name) { stats.skipped.push(row.number); return; }
      stats.rows++;
      const base = get(layout.price) || null;
      const revision = get(layout.revision) || null;
      const amount = revision ?? base;
      const gst = get(revision ? layout.revisedGst : layout.gst) || null;
      const valid = amount !== null && /^\d+(\.\d{1,4})?$/.test(amount);
      const unit = get(layout.unit) || null;
      const pack = get(layout.pack) || null;
      const issues = [];
      if (!unit || !knownUnits.has(unit.toUpperCase())) issues.push("Purchase unit needs confirmation");
      if (!pack) issues.push("Pack size not stated separately");
      if (!valid) issues.push("Price missing or invalid");
      if (valid && Number(amount) === 0) issues.push("Source price is zero");
      if (!layout.net) issues.push("GST basis unconfirmed");
      if (revision) issues.push("2026 price column has no exact effective date");
      if (layout.net && gst && Number(gst) !== 0 && Math.abs(Number(gst) - Number(amount) * 0.1) > 0.006) issues.push("GST differs from 10% of stated ex-GST price");
      if (sheet.name === "DC Packaging" && gst && Math.abs(Number(gst) - Number(amount) * 0.1) > 0.006) issues.push("Check stated GST against price");
      if (row.values && Array.isArray(row.values) && row.values.some((_, i) => i > 0 && row.getCell(i).formula)) issues.push("Contains formula cells, using available cached values");
      const id = JSON.stringify([normal(sheet.name), normal(code), normal(name), normal(unit ?? ""), normal(pack ?? "")]);
      const sourceValues = JSON.stringify([id, base, revision, gst]);
      const duplicate = bySourceValues.get(sourceValues);
      if (duplicate) { duplicate.source.push(row.number); return; }
      const product: Product = { id: products.some(p => p.id === id) ? sourceValues : id, supplier: sheet.name, code, name, unit, pack, step: unit?.toUpperCase() === "KG" ? "0.001" : unit && knownUnits.has(unit.toUpperCase()) ? "1" : "0.001",
        price: valid ? { amount, basis: layout.net ? "net" : "unknown", currency: null, effective: null } : null, base, revision, gst, source: [row.number], issues };
      bySourceValues.set(sourceValues, product);
      products.push(product);
    });
    sheets.push(stats);
  }
  for (const product of products) {
    const siblings = products.filter(p => p !== product && p.supplier === product.supplier);
    if (siblings.some(p => normal(p.code) === normal(product.code))) product.issues.push("Supplier code is ambiguous");
    if (siblings.some(p => normal(p.name) === normal(product.name))) product.issues.push("Same description on multiple records");
    if (product.source.length > 1) product.issues.push("Identical source rows merged");
  }
  return { products, sheets };
}
