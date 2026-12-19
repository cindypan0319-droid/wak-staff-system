import type { NextApiRequest, NextApiResponse } from "next";
import { authenticateWakUser, authorizeStoreRequest, serverSupabaseAdmin as db } from "../../lib/server/storeAccess";
import { senderPublicKey, validPhone } from "../../lib/server/rosterPush";
import { isRosterDate, rosterWeekStart } from "../../lib/rosterCalendar";

const store = "MOOROOLBARK";
const uuid = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s);
const week = (s: unknown): s is string => isRosterDate(s) && rosterWeekStart(s) === s;
const unavailable = { error: "Roster notifications are not available yet." };
export const config = { api: { bodyParser: { sizeLimit: "10kb" } } };

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Cache-Control","private, no-store");
  if (req.method !== "GET" && req.method !== "POST") return res.status(405).end();
  if (req.headers["sec-fetch-site"] === "cross-site" ||
      (req.method === "POST" && req.headers["content-type"]?.split(";")[0] !== "application/json")) {
    return res.status(403).end();
  }
  const action = req.method === "GET" ? req.query.action ?? "feed" : req.body?.action;
  const report = action === "receipts";
  const identity = await (report ? authorizeStoreRequest : authenticateWakUser)(req,{ requireCurrentLogin:true });
  if (!identity.allowed) return res.status(identity.status).json({ error: identity.reason === "STORE_NETWORK_REQUIRED"
    ? "Connect to the store network to view receipts." : "Please check your WAK login." });
  const {actorId,role} = identity;
  const invalid = () => res.status(400).json({error:"Invalid roster request."});
  const mine = () => db.from("wak_roster_notices").select("id,week_start,event,created_at,read_at")
    .eq("store_id",store).eq("staff_id",actorId).is("withdrawn_at",null);
  try {
    if (report) {
      if (role !== "MANAGER" && role !== "OWNER") return res.status(403).end();
      if (req.method !== "GET" || !week(req.query.week)) return invalid();
      const { data,error } = await db.from("wak_roster_notices")
        .select("id,staff_id,event,created_at,read_at,batch,wak_roster_deliveries(accepted_at,failed_at,attempts)")
        .eq("store_id",store).eq("week_start",req.query.week).is("withdrawn_at",null)
        .order("created_at",{ascending:false}).limit(500);
      if (error) throw error;
      const rows = data.map(({ wak_roster_deliveries: jobs, ...row }) => ({
        ...row, push: !jobs.length ? "No device" : jobs.some(j=>j.accepted_at) ? "Push accepted"
          : jobs.every(j=>j.failed_at || j.attempts >= 4) ? "Not delivered" : row.read_at ? "Read in app" : "Pending",
      }));
      return res.status(200).json({ rows });
    }
    if (req.method === "GET") {
      if (action === "open") {
        if (!uuid(req.query.id)) return invalid();
        const { data,error } = await mine().eq("id",req.query.id).maybeSingle();
        if (error) throw error;
        if (!data) return res.status(404).json({error:"This notification is not available for your account."});
        return res.status(200).json({week:data.week_start});
      }
      if (action === "week") {
        if (!week(req.query.week)) return invalid();
        const { data,error } = await mine().eq("week_start",req.query.week).is("read_at",null)
          .order("created_at",{ascending:false}).limit(100);
        if (error) throw error;
        return res.status(200).json({ids:data.map(n=>n.id)});
      }
      if (action !== "feed") return invalid();
      const { data,error } = await mine().order("read_at",{ascending:false,nullsFirst:true})
        .order("created_at",{ascending:false}).limit(50);
      if (error) throw error;
      return res.status(200).json({rows:data});
    }
    if (action === "read") {
      const {ids,week:date}=req.body;
      if (!week(date) || !Array.isArray(ids) || !ids.length || ids.length>100 || !ids.every(uuid)) return invalid();
      // Never acknowledge a newer notification that arrived while the page was loading.
      const {error}=await db.from("wak_roster_notices").update({read_at:new Date().toISOString()})
        .eq("store_id",store).eq("staff_id",actorId).eq("week_start",date).in("id",ids)
        .is("withdrawn_at",null).is("read_at",null);
      if (error) throw error;
      return res.status(200).json({ok:true});
    }
    if (action === "prepare") {
      const publicKey = await senderPublicKey();
      let enabled = false;
      if (uuid(req.body.device)) {
        const {data,error}=await db.from("wak_roster_devices").select("id").eq("id",req.body.device)
          .eq("staff_id",actorId).eq("enabled",true).maybeSingle();
        if (error) throw error;
        enabled = !!data;
      }
      return res.status(200).json({publicKey,enabled});
    }
    if (action === "subscribe") {
      const sub:unknown=req.body.subscription;
      if (!validPhone(sub) || req.body.publicKey !== await senderPublicKey()) return invalid();
      const {data,error}=await db.from("wak_roster_devices").upsert({
        staff_id:actorId,endpoint:sub.endpoint,p256dh:sub.keys.p256dh,auth_key:sub.keys.auth,
        updated_at:new Date().toISOString(),enabled:true,
      },{onConflict:"endpoint"}).select("id").single();
      if (error) throw error;
      return res.status(200).json({device:data.id});
    }
    if (action === "unsubscribe" && uuid(req.body.device)) {
      const {error}=await db.from("wak_roster_devices").update({enabled:false,updated_at:new Date().toISOString()})
        .eq("staff_id",actorId).eq("id",req.body.device);
      if (error) throw error;
      return res.status(200).json({ok:true});
    }
    return invalid();
  } catch (error) {
    // Deploying the UI first must not disable existing roster reads or saves.
    if (req.method === "GET" && ["42P01","PGRST205","PGRST200"].includes((error as {code?:string})?.code ?? "")) {
      if (action === "feed" || report) return res.status(200).json({ready:false,rows:[]});
      if (action === "week") return res.status(200).json({ids:[]});
    }
    return res.status(503).json(unavailable);
  }
}
