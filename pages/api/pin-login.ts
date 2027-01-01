import type { NextApiRequest, NextApiResponse } from "next";
import { createClient } from "@supabase/supabase-js";
import { generateSingleLoginToken, hashPin } from "../../lib/server/authCredentials";
import { trustedIpDigest, validStaffId, validPin } from "../../lib/server/pinThrottle";

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const SITE_URL =
  process.env.VERCEL_ENV === "preview" && process.env.VERCEL_URL
    ? `https://${process.env.VERCEL_URL}`
    : process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";

const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const { staff_id, pin } = req.body ?? {};

    if (!validStaffId(staff_id) || !validPin(pin)) {
      return res.status(400).json({ error: "Please select your name and enter your 4-digit PIN." });
    }

    const pinStr = pin;
    const reservation = await admin.rpc("wak_pin_reserve", {
      p_staff_id: staff_id,
      p_ip_digest: trustedIpDigest(req, SERVICE_ROLE_KEY),
    });
    const attempt = Array.isArray(reservation.data) ? reservation.data[0] : null;
    if (reservation.error || !attempt) {
      return res.status(503).json({ error: "Login is temporarily unavailable. Please try again shortly." });
    }
    if (attempt.outcome === "limited") {
      const retry = Math.max(1, Number(attempt.retry_after) || 300);
      res.setHeader("Retry-After", String(retry));
      return res.status(429).json({ error: "Too many login attempts. Please try again in " + Math.ceil(retry / 60) + " minute(s)." });
    }
    if (attempt.outcome === "invalid") {
      return res.status(401).json({ error: "Login not available for this account." });
    }
    if (attempt.outcome !== "allowed" || typeof attempt.account_expires_at !== "string") {
      return res.status(503).json({ error: "Login is temporarily unavailable. Please try again shortly." });
    }

    const p = await admin
      .from("profiles")
      .select("id, is_active, pin_hash, pin_salt")
      .eq("id", staff_id)
      .single();

    if (p.error) return res.status(503).json({ error: "Login is temporarily unavailable." });
    if (!p.data) return res.status(404).json({ error: "Profile not found" });
    if (p.data.is_active !== true) {
      return res.status(403).json({ error: "Account is inactive" });
    }

    if (!p.data.pin_hash || !p.data.pin_salt) {
      return res
        .status(401)
        .json({ error: "PIN not set. Please ask manager to set your PIN." });
    }

    const expected = hashPin(pinStr, p.data.pin_salt);
    if (expected !== p.data.pin_hash) {
      return res.status(401).json({ error: "Wrong PIN" });
    }

    const u = await admin.auth.admin.getUserById(staff_id);

    const email = u.data?.user?.email;
    if (!email) {
      return res.status(400).json({ error: "User email not found" });
    }

    const loginToken = generateSingleLoginToken();

    const updateToken = await admin
      .from("profiles")
      .update({ single_login_token: loginToken })
      .eq("id", staff_id)
      .eq("pin_hash", p.data.pin_hash)
      .eq("pin_salt", p.data.pin_salt)
      .eq("is_active", true)
      .select("id, single_login_token")
      .single();

    if (updateToken.error) {
      return res.status(409).json({ error: "Account changed or login unavailable. Please try again." });
    }

    if (!updateToken.data) {
      return res.status(400).json({ error: "Update token failed: no row returned" });
    }

    const redirectTo = `${SITE_URL}/auth/callback?single_login_token=${encodeURIComponent(
      loginToken
    )}`;

    const link = await admin.auth.admin.generateLink({
      type: "magiclink",
      email,
      options: {
        redirectTo,
      },
    });

    if (link.error) return res.status(503).json({ error: "Login is temporarily unavailable." });

    const action_link = link.data.properties?.action_link;
    if (!action_link) {
      return res.status(400).json({ error: "No action_link returned" });
    }

    // A successful issuance releases only its own reservation, never concurrent failures
    // or the shared-network bucket. If release fails, login still succeeds conservatively.
    try {
      await admin.rpc("wak_pin_release_success", {
        p_staff_id: staff_id,
        p_account_expires_at: attempt.account_expires_at,
      });
    } catch { /* reservation expires automatically */ }

    return res.status(200).json({
      ok: true,
      action_link,
    });
  } catch {
    return res.status(503).json({ error: "Login is temporarily unavailable." });
  }
}
