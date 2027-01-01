import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import type { NextApiRequest } from "next";

/** Only trust the Vercel-assigned header when running on Vercel, not arbitrary forwarding headers. */
export function trustedIpDigest(req: Pick<NextApiRequest, "headers">, serverSecret: string) {
  if (process.env.VERCEL !== "1") return null;
  const ip = req.headers["x-vercel-forwarded-for"];
  if (typeof ip !== "string" || !isIP(ip.trim())) return null;
  // Keyed digest, no raw IP retained. Separate namespace from other uses of service key.
  return createHmac("sha256", serverSecret).update("wak-pin-ip:v1:"+ip.trim().toLowerCase()).digest("hex");
}
export function validStaffId(id: unknown): id is string {
  return typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}
export function validPin(pin: unknown): pin is string {
  return typeof pin === "string" && /^[0-9]{4}$/.test(pin);
}
