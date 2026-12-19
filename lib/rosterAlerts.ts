import { supabase } from "./supabaseClient";

export type RosterAlert = {
  id: string; week_start: string; event: "published" | "changed"; created_at: string; read_at: string | null;
};
export type Receipt = Omit<RosterAlert,"week_start"> & { staff_id: string; batch: number; push: string };
export const pendingRosterNotice = "wak_pending_roster_notice";
export function noticeId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
}
export function noticeUrl(id: string) { return "/staff/my-roster?notice=" + encodeURIComponent(id); }

async function headers() {
  const { data } = await supabase.auth.getSession();
  const login = localStorage.getItem("wak_single_login_token");
  if (!login || !data.session?.access_token) throw new Error("Please sign in again.");
  return { Authorization: "Bearer " + data.session.access_token, "X-WAK-Login":login, "Content-Type":"application/json" };
}

export async function alerts<T>(query: string | Record<string, unknown>): Promise<T> {
  const write = typeof query !== "string";
  const response = await fetch("/api/roster-notifications" + (write ? "" : "?" + query), {
    method:write ? "POST" : "GET", cache:"no-store", headers:await headers(),
    body:write ? JSON.stringify(query) : undefined, keepalive:write,
  });
  const result = await response.json().catch(()=>null);
  if (!response.ok || !result) throw new Error(result?.error || "Could not load roster alerts.");
  return result;
}

// The notification is already in the database. Delivery must not block or
// repeat the roster write, even if the phone provider is temporarily down.
export async function sendQueuedAlerts() {
  try {
    const result = await fetch("/api/roster-dispatch", {
      method:"POST", headers:await headers(), body:"{}", keepalive:true,
    });
    return result.ok;
  } catch { return false; }
}
