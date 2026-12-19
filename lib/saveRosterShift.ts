import { supabase } from "./supabaseClient";
import { sendQueuedAlerts } from "./rosterAlerts";

export async function saveRosterShift(input: object, method: "POST" | "PATCH" = "POST") {
  const { data } = await supabase.auth.getSession();
  if (!data.session?.access_token) throw new Error("Please sign in again before saving.");
  async function save(confirmation?: string) {
    const response = await fetch("/api/manager/roster-shifts", {
      method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session?.access_token}` },
      body: JSON.stringify({ ...input, confirmation }),
    });
    return { response, body: await response.json() };
  }
  let result = await save();
  if (result.response.status === 409 && result.body.code === "UNAVAILABLE") {
    const confirmed = window.confirm("This shift overlaps the employee’s unavailability:\n" +
      result.body.details.join("\n") + "\n\nSchedule anyway?");
    if (!confirmed) throw new Error("Not saved. Choose a time outside the unavailable period.");
    result = await save(result.body.signature);
  }
  if (!result.response.ok) throw new Error(result.body.error ?? "The shift could not be saved.");
  if (!result.body.unchanged && !result.body.duplicate) void sendQueuedAlerts();
  return result.body;
}
