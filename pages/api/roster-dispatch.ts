import type { NextApiRequest, NextApiResponse } from "next";
import { authorizeStoreRequest } from "../../lib/server/storeAccess";
import { dispatchRosterPush } from "../../lib/server/rosterPush";

export const config = { api: { bodyParser: { sizeLimit: "1kb" } } };

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Cache-Control","private, no-store");
  if (req.method !== "POST") return res.status(405).end();
  if (req.headers["sec-fetch-site"] === "cross-site" ||
      req.headers["content-type"]?.split(";")[0] !== "application/json") return res.status(403).end();
  let actor: string | null = null;
  const wake = req.body?.wake;
  if (wake === undefined) {
    const access = await authorizeStoreRequest(req,{ requireCurrentLogin:true });
    if (!access.allowed || access.role === "STAFF") return res.status(access.allowed ? 403 : access.status).end();
    actor = access.actorId;
  } else if (typeof wake !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(wake)) {
    return res.status(400).end();
  }
  try {
    // An optional DB wake token can only claim its own committed notice, never the whole queue.
    await dispatchRosterPush(actor, wake ?? null);
    return res.status(204).end();
  } catch {
    return res.status(503).end();
  }
}
