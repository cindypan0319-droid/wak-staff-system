import { supabase } from "./supabaseClient";

export type NetworkChange = { id: number; ip: string; changed_at: string; approved_name: string | null };
export type NetworkSettings = { history: NetworkChange[]; currentIp: string };
export type NetworkReview = {
  requestId: string; requestedBy: string; requestedAt: string; expiresAt: string; previousIp: string; ip: string;
};
type NetworkCode = { code: string; expiresAt: string };

export function storeTime(time: string) {
  return new Date(time).toLocaleString("en-AU", {
    timeZone: "Australia/Melbourne", day: "numeric", month: "short", year: "numeric",
    hour: "numeric", minute: "2-digit",
  });
}

type Operation = { action: "request" } | { action: "review"; code: string }
  | { action: "approve"; code: string; requestId: string };

export function storeNetwork(): Promise<NetworkSettings>;
export function storeNetwork(operation: { action: "request" }): Promise<NetworkCode>;
export function storeNetwork(operation: { action: "review"; code: string }): Promise<NetworkReview>;
export function storeNetwork(operation: { action: "approve"; code: string; requestId: string }): Promise<NetworkChange>;
export async function storeNetwork(operation?: Operation) {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  const login = localStorage.getItem("wak_single_login_token");
  if (!token || !login) throw new Error("Please sign in again.");
  const response = await fetch("/api/store-network", {
    method: operation ? "POST" : "GET", cache: "no-store",
    headers: { Authorization: `Bearer ${token}`, "X-WAK-Login": login, "Content-Type": "application/json" },
    body: operation ? JSON.stringify(operation) : undefined,
  }).catch(() => { throw new Error("Connection interrupted. Refresh to check the current status."); });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(result?.error || "Could not check the store network. Try again.");
  return result;
}
