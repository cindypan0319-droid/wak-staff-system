import type { NextApiRequest } from "next";
import { createClient, isAuthSessionMissingError } from "@supabase/supabase-js";
import { isIP } from "node:net";

export type StoreAccessRole = "STAFF" | "MANAGER" | "OWNER";
export type StoreAccessMode = "OWNER_REMOTE" | "STORE_NETWORK" | "DENIED";
export type StoreAccessDeniedReason =
  | "AUTH_REQUIRED"
  | "AUTH_INVALID"
  | "PROFILE_NOT_FOUND"
  | "PROFILE_INACTIVE"
  | "PROFILE_READ_ERROR"
  | "ROLE_NOT_ALLOWED"
  | "STORE_NETWORK_REQUIRED"
  | "STORE_NETWORK_UNAVAILABLE"
  | "SERVER_ERROR";

type StoreAccessAllowed = {
  allowed: true;
  status: 200;
  actorId: string;
  role: StoreAccessRole;
  accessMode: Exclude<StoreAccessMode, "DENIED">;
  ip: string;
};

type StoreAccessDenied = {
  allowed: false;
  // Only present for an active user denied solely by the network check.
  actorId?: string;
  status: 401 | 403 | 500 | 503;
  role: StoreAccessRole | null;
  accessMode: "DENIED";
  reason: StoreAccessDeniedReason;
  ip: string;
};

export type StoreAccessDecision = StoreAccessAllowed | StoreAccessDenied;

export const serverSupabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  }
);

function singleIp(value: unknown) {
  if (typeof value !== "string" || value.includes("%")) return "";
  const ip = value.trim();
  if (isIP(ip) === 4) return ip;
  if (isIP(ip) !== 6) return "";
  return new URL(`http://[${ip}]/`).hostname.slice(1, -1);
}

export function getClientIp(req: NextApiRequest) {
  // Vercel supplies the client address. Never select a client-provided
  // entry from a chain or take an address from the submitted form.
  if (process.env.VERCEL === "1") {
    return singleIp(req.headers["x-vercel-forwarded-for"] ?? req.headers["x-forwarded-for"]);
  }
  const peer = req.socket.remoteAddress;
  const local = peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
  return singleIp(local ? req.headers["x-forwarded-for"] ?? peer : peer);
}

export async function readStoreNetworks(limit: 1 | 10) {
  const { data, error } = await serverSupabaseAdmin.from("wak_store_network_changes")
    .select("id,ip,changed_at,approved_name")
    .eq("store_id", "MOOROOLBARK").order("id", { ascending: false }).limit(limit);
  if (error || !data?.length || !singleIp(data[0].ip)) return null;
  return data.map(row => ({ ...row, ip: singleIp(row.ip) }));
}

export async function isStoreNetworkIp(ip: string): Promise<boolean | null> {
  if (!ip) return null;
  try {
    const rows = await readStoreNetworks(1);
    return rows ? rows[0].ip === ip : null;
  } catch {
    return null;
  }
}

// Personal resources such as My Roster require identity, not presence at the store.
// Never use this check alone for a store-restricted operation.
export async function authenticateWakUser(
  req: NextApiRequest,
  { requireCurrentLogin = false, sessionStatusProbe = false } = {}
): Promise<StoreAccessDenied | { allowed: true; actorId: string; role: StoreAccessRole; ip: string }> {
  const ip = getClientIp(req);
  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

  if (!token) {
    return {
      allowed: false,
      status: 401,
      role: null,
      accessMode: "DENIED",
      reason: "AUTH_REQUIRED",
      ip,
    };
  }

  try {
    const { data: userData, error: userError } = await serverSupabaseAdmin.auth.getUser(token);
    if (userError || !userData.user) {
      // Only the periodic session-status probe distinguishes an outage from a
      // confirmed invalid credential. Keep the existing behavior of every
      // other caller: those operations still fail closed.
      const unconfirmed = sessionStatusProbe && userError &&
        !isAuthSessionMissingError(userError) &&
        ![401, 403].includes(userError.status ?? 0) &&
        !["bad_jwt", "session_not_found", "user_not_found"].includes(userError.code ?? "");
      return {
        allowed: false,
        status: unconfirmed ? 503 : 401,
        role: null,
        accessMode: "DENIED",
        reason: unconfirmed ? "SERVER_ERROR" : "AUTH_INVALID",
        ip,
      };
    }

    const { data: profile, error: profileError } = await serverSupabaseAdmin
      .from("profiles")
      .select(requireCurrentLogin ? "role,is_active,single_login_token" : "role,is_active")
      .eq("id", userData.user.id)
      .maybeSingle<{ role: string; is_active: boolean; single_login_token?: string | null }>();

    if (profileError) {
      return {
        allowed: false,
        status: 503,
        role: null,
        accessMode: "DENIED",
        reason: "PROFILE_READ_ERROR",
        ip,
      };
    }

    if (!profile) {
      return {
        allowed: false,
        status: 403,
        role: null,
        accessMode: "DENIED",
        reason: "PROFILE_NOT_FOUND",
        ip,
      };
    }

    if (profile.is_active !== true) {
      return {
        allowed: false,
        status: 403,
        role: null,
        accessMode: "DENIED",
        reason: "PROFILE_INACTIVE",
        ip,
      };
    }

    if (requireCurrentLogin && (!profile.single_login_token ||
        profile.single_login_token !== req.headers["x-wak-login"])) {
      return { allowed: false, status: 401, role: null, accessMode: "DENIED", reason: "AUTH_INVALID", ip };
    }

    const role = profile.role;
    if (role !== "STAFF" && role !== "MANAGER" && role !== "OWNER") {
      return {
        allowed: false,
        status: 403,
        role: null,
        accessMode: "DENIED",
        reason: "ROLE_NOT_ALLOWED",
        ip,
      };
    }

    return { allowed: true, actorId: userData.user.id, role, ip };
  } catch {
    return { allowed: false, status: 500, role: null, accessMode: "DENIED", reason: "SERVER_ERROR", ip };
  }
}

export async function authorizeStoreRequest(
  req: NextApiRequest,
  options: { requireCurrentLogin?: boolean } = {}
): Promise<StoreAccessDecision> {
  const identity = await authenticateWakUser(req, options);
  if (!identity.allowed) return identity;
  const { actorId, role, ip } = identity;
  try {
    if (role === "OWNER") {
      return {
        allowed: true,
        status: 200,
        actorId,
        role,
        accessMode: "OWNER_REMOTE",
        ip,
      };
    }

    const approved = await isStoreNetworkIp(ip);
    if (approved === null) {
      return {
        allowed: false, status: 503, role, accessMode: "DENIED",
        reason: "STORE_NETWORK_UNAVAILABLE", ip,
      };
    }
    if (!approved) {
      return {
        allowed: false,
        actorId,
        status: 403,
        role,
        accessMode: "DENIED",
        reason: "STORE_NETWORK_REQUIRED",
        ip,
      };
    }

    return {
      allowed: true,
      status: 200,
      actorId,
      role,
      accessMode: "STORE_NETWORK",
      ip,
    };
  } catch {
    return {
      allowed: false,
      status: 500,
      role: null,
      accessMode: "DENIED",
      reason: "SERVER_ERROR",
      ip,
    };
  }
}
