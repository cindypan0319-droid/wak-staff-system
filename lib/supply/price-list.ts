import { PRICE_BATCH_LIMIT } from "./reference-prices.ts";

export type PriceListRow = { position: string; supplier: string; code: string; name: string; amount: string; unit: string; currency: string; basis: string; effective: string };
const fields = {
  supplier: ["supplier", "suppliername", "供应商"], code: ["code", "sku", "productcode", "商品编码", "编码"],
  name: ["name", "product", "productname", "商品名", "商品名称"], amount: ["price", "unitprice", "amount", "单价", "参考单价", "价格"],
  unit: ["unit", "purchaseunit", "购买单位", "单位"], currency: ["currency", "币种"],
  basis: ["gst", "basis", "gstbasis", "taxbasis", "gst口径", "税口径"], effective: ["effective", "effectivedate", "date", "生效日期"],
};
const header = (text: string) => text.normalize("NFKC").trim().toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
export function readPriceTable(table: string[][], source: string, defaultSupplier: string): PriceListRow[] {
  const heading = table.findIndex(row => row.some(value => value.trim()));
  if (heading < 0) throw new Error("清单为空。");
  const titles = table[heading].map(header);
  const indices = Object.fromEntries(Object.entries(fields).map(([field, aliases]) => [field, titles.findIndex(value => aliases.includes(value))]));
  if (indices.amount < 0 || (indices.code < 0 && indices.name < 0)) throw new Error("找不到列标题。需要单价和商品编码／名称，并填写单位、币种、GST 口径、生效日期。");
  const rows = table.slice(heading + 1).flatMap((row, index) => {
    if (!row.some(value => value.trim())) return [];
    const read = (field: keyof typeof fields) => row[indices[field]]?.trim() ?? "";
    const tax = header(read("basis"));
    const basis = ["net", "exgst", "未含gst", "未税", "不含gst"].includes(tax) ? "net" :
      ["gross", "inclgst", "含gst", "含税"].includes(tax) ? "gross" : read("basis");
    return [{ position: `${source} · 第 ${heading + index + 2} 行`, supplier: read("supplier") || defaultSupplier, code: read("code"), name: read("name"),
      amount: read("amount"), unit: read("unit"), currency: read("currency"), basis, effective: read("effective") }];
  });
  if (!rows.length || rows.length > PRICE_BATCH_LIMIT) throw new Error("每份价格清单需要 1 至 200 条数据。");
  return rows;
}

/** CSV/TSV with quoting, including quoted delimiters and doubled quotes. */
export function parsePriceText(text: string) {
  const separator = text.split(/\r?\n/, 1)[0].includes("\t") ? "\t" : ",";
  const rows: string[][] = [], row: string[] = [];
  let value = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      if (quoted && text[i + 1] === '"') { value += '"'; i++; }
      else if (quoted || value === "") quoted = !quoted;
      else value += char;
    } else if (!quoted && (char === separator || char === "\n" || char === "\r")) {
      row.push(value); value = "";
      if (char !== separator) { rows.push(row.splice(0)); if (char === "\r" && text[i + 1] === "\n") i++; }
    } else value += char;
  }
  if (quoted) throw new Error("清单中有未关闭的引号。");
  rows.push([...row, value]);
  return rows;
}
