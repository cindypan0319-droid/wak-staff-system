import type { NextApiRequest, NextApiResponse } from "next";
import { authenticateWakUser } from "../../lib/server/storeAccess";
import { sessionStatusFromDecision, type SessionStatus } from "../../lib/sessionGuard";

export default async function handler(req: NextApiRequest, res: NextApiResponse<SessionStatus>) {
  res.setHeader("Cache-Control", "private, no-store");
  if (req.method !== "POST") return res.status(405).json({ state: "unavailable" });
  // The JWT, not a browser-supplied user ID, identifies the profile. The stored
  // current-device token is compared here and never returned to a browser.
  const decision = await authenticateWakUser(req, {
    requireCurrentLogin: true,
    sessionStatusProbe: true,
  });
  const reply = sessionStatusFromDecision(decision);
  return res.status(reply.http).json(reply.result);
}
