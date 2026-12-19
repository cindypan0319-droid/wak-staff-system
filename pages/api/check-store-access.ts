import type { NextApiRequest, NextApiResponse } from "next";
import {
  authorizeStoreRequest,
  isStoreNetworkIp,
  type StoreAccessDeniedReason,
  type StoreAccessMode,
  type StoreAccessRole,
} from "../../lib/server/storeAccess";

type StoreAccessResponse = {
  allowed: boolean;
  role: StoreAccessRole | null;
  accessMode: StoreAccessMode;
  reason?: StoreAccessDeniedReason;
  // Temporary compatibility fields for existing callers.
  isStoreDevice: boolean;
  isStoreIp: boolean | null;
  isOwner: boolean;
  ip: string;
};

function responseBody(
  ip: string,
  isStoreIp: boolean | null,
  allowed: boolean,
  role: StoreAccessRole | null,
  accessMode: StoreAccessMode,
  reason?: StoreAccessDeniedReason
): StoreAccessResponse {
  return {
    allowed,
    role,
    accessMode,
    ...(reason ? { reason } : {}),
    isStoreDevice: allowed,
    isStoreIp,
    isOwner: role === "OWNER",
    ip,
  };
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<StoreAccessResponse>
) {
  res.setHeader("Cache-Control", "private, no-store");
  const decision = await authorizeStoreRequest(req);
  // A direct browser visit has no bearer token; don't misreport an unchecked IP as denied.
  const isStoreIp = decision.allowed
    ? decision.accessMode === "STORE_NETWORK" || await isStoreNetworkIp(decision.ip)
    : decision.reason === "STORE_NETWORK_REQUIRED" ? false : null;
  return res.status(decision.status).json(
    responseBody(
      decision.ip,
      isStoreIp,
      decision.allowed,
      decision.role,
      decision.accessMode,
      decision.allowed ? undefined : decision.reason
    )
  );
}
