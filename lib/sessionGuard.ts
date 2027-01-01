// Shared public contract only; do not import server clients here.
// This module never exposes another login token to a browser.
export type GuardRole = "STAFF" | "MANAGER" | "OWNER";
export type SessionStatus =
  | { state: "valid"; role: GuardRole }
  | { state: "inactive" | "invalid" | "no-profile" | "unavailable" };

export type SessionProbe = SessionStatus | { state: "no-session" };

export function sessionStatusFromDecision(decision:
  | { allowed: true; role: GuardRole }
  | { allowed: false; reason: string }
): { http: number; result: SessionStatus } {
  if (decision.allowed) return { http: 200, result: { state: "valid", role: decision.role } };
  switch (decision.reason) {
    case "PROFILE_INACTIVE":
      return { http: 403, result: { state: "inactive" } };
    case "AUTH_REQUIRED":
    case "AUTH_INVALID":
      return { http: 401, result: { state: "invalid" } };
    case "PROFILE_NOT_FOUND":
    case "ROLE_NOT_ALLOWED":
      return { http: 403, result: { state: "no-profile" } };
    default:
      return { http: 503, result: { state: "unavailable" } };
  }
}

export function decodeSessionStatus(http: number, body: unknown): SessionStatus {
  if (!body || typeof body !== "object") return { state: "unavailable" };
  const value = body as Record<string, unknown>;
  if (http === 200 && value.state === "valid" &&
      (value.role === "STAFF" || value.role === "MANAGER" || value.role === "OWNER")) {
    return { state: "valid", role: value.role };
  }
  if (http === 403 && value.state === "inactive") return { state: "inactive" };
  if (http === 401 && value.state === "invalid") return { state: "invalid" };
  if (http === 403 && value.state === "no-profile") return { state: "no-profile" };
  // Never treat a generic proxy error / malformed response as a confirmed logout.
  return { state: "unavailable" };
}

export async function requestSessionStatus(bearer: string, localToken: string | null,
  request: typeof fetch = fetch): Promise<SessionStatus> {
  try {
    const response = await request("/api/session-status", {
      method: "POST",
      cache: "no-store",
      credentials: "same-origin",
      headers: {
        authorization: "Bearer " + bearer,
        "x-wak-login": localToken || "",
      },
    });
    return decodeSessionStatus(response.status, await response.json());
  } catch {
    return { state: "unavailable" };
  }
}
