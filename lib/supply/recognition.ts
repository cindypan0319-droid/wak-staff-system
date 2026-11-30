import type { Invoice } from "./model";

export const MAX_FILE = 8 * 1024 * 1024;
export async function identifyFile(file: File) {
  if (!file.size || file.size > MAX_FILE) throw new Error("Choose a non-empty PDF, JPG or PNG up to 8 MB.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const starts = (...signature: number[]) => signature.every((byte, index) => byte === bytes[index]);
  const type = starts(37, 80, 68, 70, 45) ? "application/pdf" : starts(255, 216, 255) ? "image/jpeg"
    : starts(137, 80, 78, 71, 13, 10, 26, 10) ? "image/png" : "";
  if (!type || (file.type && type !== file.type)) throw new Error("File contents must match PDF, JPG or PNG.");
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), n => n.toString(16).padStart(2, "0")).join("");
  return { digest, file: new File([bytes], file.name, { type }) };
}

export interface InvoiceTextProvider {
  extract(file: File): Promise<Pick<Invoice, "raw" | "source">>;
}

export type InvoiceEvidence = { text: string; page: number | null; confidence: number | null; polygon?: number[] };
export const recognizedFields = ["supplierDetected", "number", "orderReferences", "date", "currency", "total", "gst", "shipping", "discount"] as const;
type RecognizedHeader = typeof recognizedFields[number];
export type InvoiceRecognitionResult = {
  provider: "pdf_text" | "mock" | "external";
  fields: Partial<Record<RecognizedHeader, InvoiceEvidence & { value: string }>>;
  lines: { values: Partial<Pick<Invoice["lines"][number], "code" | "description" | "pack" | "unit" | "qty" | "price" | "amount" | "gst" | "basis">>;
    evidence: InvoiceEvidence }[];
  raw: Invoice["raw"];
};
export interface InvoiceOcrProvider {
  recognize(files: readonly File[]): Promise<InvoiceRecognitionResult>;
}

// Narrow, label-based parsing: unknown layouts, ambiguous dates, tax basis and invoice rows remain editable blanks.
export function recognizePdfText(raw: Invoice["raw"]): InvoiceRecognitionResult {
  const fields: InvoiceRecognitionResult["fields"] = {};
  const labels: [RecognizedHeader, RegExp][] = [
    ["number", /^invoice\s+(?:number|no\.?|#)\s*:?\s*([\w/-]+)\s*$/i],
    ["orderReferences", /^(?:purchase order|order|po)\s+(?:number|no\.?|#)\s*:?\s*([\w/-]+)\s*$/i],
    ["date", /^invoice date\s*:?\s*(\d{4}-\d{2}-\d{2})\s*$/i],
    ["currency", /^currency\s*:?\s*([A-Z]{3})\s*$/],
    ["supplierDetected", /^supplier\s*:\s*(.{1,120})$/i],
    ["total", /^(?:grand total|total incl\.? gst)\s*:?\s*\$?([\d,]+\.\d{2})\s*$/i],
    ["gst", /^total gst\s*:?\s*\$?([\d,]+\.\d{2})\s*$/i],
    ["shipping", /^(?:shipping|freight) ex gst\s*:?\s*\$?([\d,]+\.\d{2})\s*$/i],
    ["discount", /^discount ex gst\s*:?\s*\$?([\d,]+\.\d{2})\s*$/i],
  ];
  const conflicting = new Set<RecognizedHeader>();
  for (const page of raw) for (const paragraph of page.text.split(/\r?\n/)) {
    for (const [field, pattern] of labels) {
      const matched = pattern.exec(paragraph.trim());
      if (!matched || conflicting.has(field)) continue;
      const value = (["gst", "total", "discount", "shipping"].includes(field) ? matched[1].replaceAll(",", "") : matched[1]).trim();
      if (fields[field] && fields[field]?.value !== value) { delete fields[field]; conflicting.add(field); continue; }
      fields[field] = { value, text: paragraph.trim(), page: page.page, confidence: null };
    }
  }
  return { provider: "pdf_text", raw, fields, lines: [] };
}

export const mockInvoiceOcr: InvoiceOcrProvider = {
  async recognize() {
    const raw = [{ page: 1, text: "SIMULATION ONLY — no actual file content was read." }];
    const evidence = { page: 1, text: "Synthetic test data, not from the original", confidence: 0.7 };
    return {
      provider: "mock", raw,
      fields: { supplierDetected: { ...evidence, value: "Sample OCR supplier" }, number: { ...evidence, value: "SIMULATED-OCR" },
        orderReferences: { ...evidence, value: "SAMPLE-PO" }, currency: { ...evidence, value: "AUD" }, total: { ...evidence, value: "36.30" },
        gst: { ...evidence, value: "3.30" }, shipping: { ...evidence, value: "0.00" }, discount: { ...evidence, value: "0.00" } },
      lines: [{ evidence, values: { code: "SAMPLE-SKU", description: "Sample supply", unit: "CTN", pack: "6 x 1 L", qty: "1",
        price: "33.00", amount: "33.00", gst: "3.30", basis: "net" } }],
    };
  },
};
export const localTextProvider: InvoiceTextProvider = {
  async extract(file) {
    if (file.type !== "application/pdf") return { raw: [], source: "manual" };
    const response = await fetch("/api/supply-demo/pdf", { method: "POST", body: file, headers: { "Content-Type": "application/pdf" } });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? "PDF extraction failed.");
    const raw = result.raw as Invoice["raw"];
    return { raw, source: raw.some(page => page.text.trim()) ? "pdf_text" : "manual" };
  },
};

export const browserTextProvider: InvoiceTextProvider = {
  async extract(file) {
    if (file.type !== "application/pdf") return { raw: [], source: "manual" };
    const pdf = await import("pdfjs-dist");
    // PDF.js registers the on-demand in-page worker; no CDN or external document endpoint.
    await import("pdfjs-dist/build/pdf.worker.mjs");
    const loading = pdf.getDocument({ data: new Uint8Array(await file.arrayBuffer()), useSystemFonts: false, disableFontFace: true });
    try {
      const document = await loading.promise;
      if (document.numPages > 20) throw new Error("PDF exceeds 20 pages.");
      const raw: Invoice["raw"] = [];
      for (let page = 1; page <= document.numPages; page++) {
        const content = await (await document.getPage(page)).getTextContent();
        raw.push({ page, text: content.items.map(item => "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "").join("").trim().slice(0, 30000) });
      }
      return { raw, source: raw.some(page => page.text.trim()) ? "pdf_text" : "manual" };
    } finally { await loading.destroy(); }
  },
};
