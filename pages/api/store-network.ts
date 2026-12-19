import type { NextApiRequest, NextApiResponse } from "next";
import { authorizeStoreRequest, readStoreNetworks, serverSupabaseAdmin } from "../../lib/server/storeAccess";

export const config = { api: { bodyParser: { sizeLimit: "2kb" } } };

function failure(res: NextApiResponse, status: number, error: string) {
  return res.status(status).json({ error });
}

function rpcFailure(res: NextApiResponse, error: { message: string }) {
  switch (error.message) {
    case "NETWORK_ALREADY_ACTIVE":
      return failure(res, 409, "This network is already approved. Check access again.");
    case "NETWORK_REQUEST_STALE":
      return failure(res, 409, "Invalid or expired code, or the store network changed. Refresh and get a new code at the store.");
    case "NETWORK_ADDRESS_INVALID":
      return failure(res, 400, "No single public address detected. Connect to the store network and try again.");
    case "NETWORK_DENIED":
      return failure(res, 403, "Access denied.");
    default:
      return failure(res, 503, "Network settings unavailable. Refresh to check the current address.");
  }
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Cache-Control", "private, no-store");
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return failure(res, 405, "Method not allowed.");
  }
  if (req.headers["sec-fetch-site"] === "cross-site") return failure(res, 403, "Access denied.");
  if (req.method === "POST" && req.headers["content-type"]?.split(";")[0] !== "application/json") {
    return failure(res, 415, "Expected JSON.");
  }
  const access = await authorizeStoreRequest(req, { requireCurrentLogin: true });
  const action = req.method === "POST" ? req.body?.action : "read";
  const canRequest = !access.allowed && access.reason === "STORE_NETWORK_REQUIRED";
  if (!access.allowed && !canRequest) {
    return failure(res, access.status, access.status === 401 ? "Please sign in again."
      : access.status === 403 ? "Access denied." : "Could not verify store access. Try again.");
  }
  if (!access.actorId || (action !== "request" && (!access.allowed || access.role !== "OWNER"))) {
    return failure(res, 403, "Owner access required.");
  }

  try {
    if (action === "request") {
      if (!access.ip || Object.keys(req.body).length !== 1) return failure(res, 400, "Invalid network request.");
      // Issuing a code never adds a network, and returns no owner settings.
      const { data, error } = await serverSupabaseAdmin.rpc("wak_request_store_network", {
        p_actor: access.actorId, p_ip: access.ip,
      });
      if (error) return rpcFailure(res, error);
      return res.status(200).json({ code: data.code, expiresAt: data.expiresAt });
    }
    if (req.method === "GET") {
      const history = await readStoreNetworks(10);
      if (!history) return failure(res, 503, "Could not read the approved store network. Try again.");
      return res.status(200).json({ history, currentIp: access.ip });
    }
    const { code, requestId } = req.body ?? {};
    if ((action !== "review" && action !== "approve") || typeof code !== "string" || !/^[A-F0-9]{8}$/.test(code)
      || (action === "approve" && (typeof requestId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(requestId)))) {
      return failure(res, 400, "Please review a valid store code first.");
    }
    const { data, error } = await serverSupabaseAdmin.rpc("wak_review_store_network", {
      p_actor: access.actorId, p_code: code, p_request_id: action === "approve" ? requestId : null,
    });
    if (error) return rpcFailure(res, error);
    return res.status(200).json(data);
  } catch {
    return failure(res, 503, "Network settings unavailable. Refresh to check the current address.");
  }
}
