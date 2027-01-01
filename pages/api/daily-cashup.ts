import type { NextApiRequest, NextApiResponse } from "next";
import { authorizeStoreRequest, serverSupabaseAdmin } from "../../lib/server/storeAccess";
import { parseCashupRequest } from "../../lib/cashupContract";

const domainMessages = [
  "DAILY_CLOSE_ALREADY_EXISTS_USE_CORRECTION", "DAILY_CLOSE_LEGACY_PARTIAL_REQUIRES_MANAGER",
  "DAILY_CLOSE_REVISION_CONFLICT", "STAFF_DAILY_CLOSE_CURRENT_DATE_ONLY",
  "STAFF_DAILY_CLOSE_NOT_ORIGINAL_SUBMITTER", "Employee profile is inactive",
  "Authentication required", "DAILY_CLOSE_LEGACY_MORNING_COUNTS_CONFLICT",
  "morning_counts", "cash_difference.reason is required", "cash_difference.note is required",
  "FEE_RECALCULATION_CONFIRMATION_REQUIRED", "PLATFORM_PARTIAL", "CANONICAL_ALIAS_COLLISION",
  "Active platform configuration contains canonical alias duplicates",
  "Platform is not active or present for this date", "DAILY_CLOSE_NOTES_TARGET_MISSING",
  "MORNING_AFTER_CLOSE_REQUIRES_MANAGER", "STAFF may only update a MORNING",
  "STAFF_DAILY_CLOSE_PLATFORM_REMOVE_FORBIDDEN", "Store is not authorized for this operation",
];
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Cache-Control", "private, no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({error: "Method not allowed"});
  }
  const request = parseCashupRequest(req.body);
  if (!request) return res.status(400).json({error:"Invalid Daily Cashup request"});
  const access = await authorizeStoreRequest(req, {requireCurrentLogin: true});
  if (!access.allowed) {
    const error = access.reason === "PROFILE_INACTIVE" ? "Employee profile is inactive" :
      access.status === 401 ? "Authentication required" :
      access.reason === "STORE_NETWORK_REQUIRED" || access.reason === "STORE_NETWORK_UNAVAILABLE" ?
        "Store access could not be verified. Check the store network and try again." :
        "Daily Cashup access could not be verified.";
    return res.status(access.status).json({error});
  }
  try {
    // actorId solely from verified JWT, never from the request JSON.
    const {data,error} = await serverSupabaseAdmin.rpc("wak_cashup_for_actor", {
      p_actor: access.actorId, p_action: request.action, p_args: request.args,
    });
    if (error) {
      // Preserve known existing domain errors (including revision conflict); never return
      // raw database internals, details, hints, query text, or unexpected server errors.
      const known = error.code === "42501" || error.code === "22023" || error.code === "P0001";
      const status = error.code === "42501" ? 403 : error.code === "22023" ? 400 :
        error.code === "P0001" ? 409 : 503;
      const message=known ? domainMessages.find(m=>error.message?.includes(m)) : undefined;
      return res.status(status).json({error:message ?? "Daily Cashup could not be saved or loaded. Refresh and try again."});
    }
    if (data === null) return res.status(503).json({error:"Daily Cashup response unavailable"});
    return res.status(200).json({data});
  } catch {
    return res.status(503).json({error:"Daily Cashup could not be saved or loaded. Refresh and try again."});
  }
}
