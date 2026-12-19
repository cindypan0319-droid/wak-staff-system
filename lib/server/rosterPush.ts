import { isIP } from "node:net";
import { ECDH } from "node:crypto";
import { generateVAPIDKeys, sendNotification, type PushSubscription } from "web-push";
import { serverSupabaseAdmin as db } from "./storeAccess";

type Sender = { publicKey: string; privateKey: string };
type Job = {
  device_id: string; notice_id: string; staff_id: string; event: string; endpoint: string;
  p256dh: string; auth_key: string; attempts: number;
};

// Never fetch a browser-supplied arbitrary URL or forward a push to a redirect.
export function validPhone(value: unknown): value is PushSubscription {
  const sub = value as PushSubscription | undefined;
  if (typeof sub?.endpoint !== "string" || sub.endpoint.length > 1800 ||
      typeof sub.keys?.auth !== "string" || !/^[\w-]{22}$/.test(sub.keys.auth) ||
      typeof sub.keys.p256dh !== "string" || !/^[\w-]{87}$/.test(sub.keys.p256dh)) return false;
  try {
    const url = new URL(sub.endpoint);
    const host = url.hostname;
    if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash ||
        url.href !== sub.endpoint || url.pathname === "/" || isIP(host)) return false;
    if (!["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"].includes(host)
        && !/^[a-z0-9-]+\.(?:notify\.windows\.com|push\.apple\.com)$/.test(host)) return false;
    const point = Buffer.from(sub.keys.p256dh, "base64url");
    if (point[0] !== 4 || point.length !== 65) return false;
    ECDH.convertKey(point, "prime256v1");
    return true;
  } catch { return false; }
}

async function sender(create = false): Promise<Sender> {
  const read = () => db.from("wak_roster_keys").select("public_key,private_key").eq("singleton",true).maybeSingle();
  let result = await read();
  if (!result.error && !result.data && create) {
    const key = generateVAPIDKeys();
    const { error } = await db.from("wak_roster_keys").insert({ public_key: key.publicKey, private_key: key.privateKey });
    if (error && error.code !== "23505") throw new Error("Could not prepare sender.");
    // Another instance may have initialized the key pair first. Never rotate on conflict.
    result = await read();
  }
  if (result.error || !result.data?.public_key || !result.data?.private_key) throw new Error("Sender unavailable.");
  return { publicKey: result.data.public_key, privateKey: result.data.private_key };
}

export async function senderPublicKey() { return (await sender(true)).publicKey; }

async function deliver(job: Job, keys: Sender) {
  const phone = { endpoint: job.endpoint, keys: { auth: job.auth_key, p256dh: job.p256dh } };
  const result: Record<string, string> = {};
  try {
    if (!validPhone(phone)) throw Object.assign(new Error("Invalid device."), {statusCode: 410});
    // Login may have expired or the phone may be shared. Never include names or shift times.
    await sendNotification(phone, JSON.stringify({ id: job.notice_id, event: job.event }), {
      TTL: 86400, timeout: 4500, urgency: "normal",
      vapidDetails: { subject: "https://wak-staff-system.vercel.app", ...keys },
    });
    result.accepted_at = new Date().toISOString();
  } catch (error) {
    const status = (error as { statusCode?: number })?.statusCode;
    if (status === 404 || status === 410) {
      await db.from("wak_roster_devices").update({ enabled: false }).eq("id",job.device_id)
        .eq("staff_id",job.staff_id).eq("p256dh",job.p256dh);
    }
    if (status === 404 || status === 410 || job.attempts >= 4) result.failed_at = new Date().toISOString();
    else result.retry_at = new Date(Date.now() + 60_000 * 2 ** job.attempts).toISOString();
  }
  const { error } = await db.from("wak_roster_deliveries").update(result).eq("notice_id",job.notice_id)
    .eq("device_id",job.device_id).eq("attempts",job.attempts).is("accepted_at",null);
  if (error) throw new Error("Unable to confirm delivery status.");
}

export async function dispatchRosterPush(actor: string | null, wake: string | null) {
  for (let page = 0; page < 3; page++) {
    const { data,error } = await db.rpc("wak_claim_roster_push", { p_actor: actor, p_wake: wake });
    if (error?.code === "PGRST202") return; // Notification migration not installed yet.
    if (error || !Array.isArray(data)) throw new Error("Delivery queue unavailable.");
    if (!data.length) return;
    const keys = await sender();
    const results = await Promise.allSettled(data.map(job => deliver(job, keys)));
    if (results.some(result => result.status === "rejected")) throw new Error("Delivery status unavailable.");
    if (data.length < 30) return;
  }
}
