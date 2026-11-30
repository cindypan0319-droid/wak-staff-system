import type { NextApiRequest, NextApiResponse } from "next";
import { allowSupplyDemo } from "../../../lib/supply/demo-access";

export const config = { api: { bodyParser: false } };
const sizeLimit = 8 * 1024 * 1024;
const pageLimit = 20;

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!allowSupplyDemo(req)) return res.status(404).end();
  if (req.method !== "POST") return res.status(405).end();
  if (req.headers["sec-fetch-site"] === "cross-site" || req.headers["content-type"] !== "application/pdf"
    || !(Number(req.headers["content-length"]) > 0 && Number(req.headers["content-length"]) <= sizeLimit)) {
    return res.status(400).json({ error: "A PDF up to 8 MB is required." });
  }
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > sizeLimit) return res.status(413).json({ error: "PDF exceeds 8 MB." });
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    if (bytes.subarray(0, 5).toString() !== "%PDF-") return res.status(400).json({ error: "File is not a PDF." });
    const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = getDocument({ data: Uint8Array.from(bytes), useSystemFonts: false, disableFontFace: true, stopAtErrors: true });
    try {
      const document = await task.promise;
      if (document.numPages > pageLimit) return res.status(400).json({ error: "PDF exceeds 20 pages." });
      const raw = [];
      for (let page = 1; page <= document.numPages; page++) {
        const content = await (await document.getPage(page)).getTextContent();
        const text = content.items.map(item => "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "").join("").trim();
        raw.push({ page, text: text.slice(0, 30000) });
      }
      return res.status(200).json({ raw });
    } finally { await task.destroy(); }
  } catch {
    return res.status(422).json({ error: "Could not read the PDF. Check for corruption or password protection and retry with an unlocked copy." });
  }
}
