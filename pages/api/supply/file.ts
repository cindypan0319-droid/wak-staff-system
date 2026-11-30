import type { NextApiRequest, NextApiResponse } from "next";
import { serverSupabaseAdmin } from "../../../lib/server/storeAccess";
import { supplyAccess, SUPPLY_BUCKET } from "../../../lib/server/supplyAccess";
import { assetTypes, FILE_PART_BYTES, MAX_ASSET_BYTES, uuidPattern } from "../../../lib/supply/workspace-wire";

export const config = { api: { bodyParser: false } };
const signatures: Record<string, Buffer> = {
  "image/jpeg": Buffer.from([255, 216, 255]),
  "image/png": Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  "application/pdf": Buffer.from("%PDF-"),
};

async function readChunk(req: NextApiRequest, expected: number) {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const bytes of req) {
    const chunk = Buffer.from(bytes);
    size += chunk.length;
    if (size > expected) throw new Error("Chunk too large");
    parts.push(chunk);
  }
  if (size !== expected) throw new Error("Chunk incomplete");
  return Buffer.concat(parts);
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    const context = await supplyAccess(req, res);
    if (!context) return;
    const { actor, snapshot } = context;
    const { id, part, type, size } = req.query;
    if (typeof id !== "string" || !uuidPattern.test(id) || typeof part !== "string" || !/^(?:[0-5]|finish)$/.test(part)) return res.status(400).end();
    const path = `${snapshot.store}/${id}`;
    const bucket = serverSupabaseAdmin.storage.from(SUPPLY_BUCKET);
    const existing = snapshot.manifest.assets.find(asset => asset.id === id);
    if (req.method === "GET") {
      if (!existing) return res.status(404).end();
      const offset = Number(part) * FILE_PART_BYTES;
      if (!Number.isFinite(offset) || offset >= existing.size) return res.status(416).end();
      const result = await bucket.download(path);
      if (result.error || result.data.size !== existing.size) return res.status(404).end();
      res.setHeader("Content-Type", "application/octet-stream");
      return res.status(200).send(Buffer.from(await result.data.slice(offset, offset + FILE_PART_BYTES).arrayBuffer()));
    }
    if (req.method !== "POST") return res.status(405).end();
    if (existing) return res.status(409).end();
    if (typeof type !== "string" || !assetTypes.includes(type) || typeof size !== "string" || !/^\d{1,8}$/.test(size) ||
      Number(size) < 1 || Number(size) > MAX_ASSET_BYTES) return res.status(400).end();
    const length = Number(size), parts = Math.ceil(length / FILE_PART_BYTES);
    const staged = (index: number) => `_parts/${snapshot.store}/${actor}/${id}/${index}`;
    const expected = (index: number) => Math.min(FILE_PART_BYTES, length - index * FILE_PART_BYTES);
    if (part !== "finish") {
      const index = Number(part);
      if (index >= parts || Number(req.headers["content-length"]) !== expected(index)) return res.status(400).end();
      const bytes = await readChunk(req, expected(index));
      if (parts === 1) {
        if (!bytes.subarray(0, signatures[type].length).equals(signatures[type])) return res.status(422).end();
        const put = await bucket.upload(path, bytes, { contentType: type, upsert: false, cacheControl: "0" });
        return res.status(put.error ? 409 : 201).end();
      }
      const put = await bucket.upload(staged(index), bytes, { contentType: "application/octet-stream", upsert: false, cacheControl: "0" });
      return res.status(put.error ? 409 : 201).end();
    }
    if (parts === 1) return res.status(400).end();
    const paths = Array.from({ length: parts }, (_, index) => staged(index));
    const results = await Promise.all(paths.map(name => bucket.download(name)));
    if (results.some((result,index) => result.error || result.data.size !== expected(index))) return res.status(422).end();
    const bytes = Buffer.concat(await Promise.all(results.map(async item => Buffer.from(await item.data!.arrayBuffer()))));
    if (!bytes.subarray(0, signatures[type].length).equals(signatures[type])) return res.status(422).end();
    const saved = await bucket.upload(path, bytes, { contentType: type, upsert: false, cacheControl: "0" });
    if (saved.error) return res.status(409).end();
    await bucket.remove(paths); // only this uploader's temporary chunks, never declared originals
    return res.status(201).end();
  } catch { return res.status(503).end(); }
}
