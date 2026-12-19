import { useEffect, useState } from "react";
import { alerts, noticeUrl, sendQueuedAlerts, type RosterAlert, type Receipt } from "../lib/rosterAlerts";
import { storeTime } from "../lib/storeNetworkClient";
import { shiftRosterDate } from "../lib/rosterCalendar";
import styles from "./RosterAlerts.module.css";

const deviceKey = "wak_roster_device";
const label = (type: string) => type === "published" ? "Roster published" : "Shift changed";
const failure = (e: unknown) => e instanceof Error ? e.message : "Please try again.";
const shortDate = (s: string) => new Date(s).toLocaleDateString("en-AU",{timeZone:"UTC",day:"numeric",month:"short"});

function PhoneAlerts() {
  const [setup,setSetup] = useState<{ key: string; registration: ServiceWorkerRegistration; enabled: boolean }>();
  const [busy,setBusy] = useState(false);
  const [message,setMessage] = useState("");
  const [unsupported,setUnsupported] = useState(false);
  useEffect(()=>{
    let live=true;
    async function prepare() {
      if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
        setUnsupported(true);
        return;
      }
      await navigator.serviceWorker.register("/roster-sw.js", { scope:"/" });
      const [registration, config] = await Promise.all([navigator.serviceWorker.ready,
        alerts<{publicKey:string;enabled:boolean}>({action:"prepare",device:localStorage.getItem(deviceKey)})]);
      const sub = await registration.pushManager.getSubscription();
      if (live) setSetup({key:config.publicKey, registration, enabled:!!sub && config.enabled});
    }
    prepare().catch(()=>{ if(live) setMessage("Could not set up this browser. Reopen Phone alerts to retry."); });
    return ()=>{live=false;};
  },[]);

  async function toggle() {
    if (!setup || busy) return;
    setBusy(true);
    setMessage("");
    const push = setup.registration.pushManager;
    try {
      if (setup.enabled) {
        await alerts({action:"unsubscribe",device:localStorage.getItem(deviceKey)});
        localStorage.removeItem(deviceKey);
        setSetup({...setup,enabled:false});
        await (await push.getSubscription())?.unsubscribe();
      } else {
        const permission = await Notification.requestPermission();
        if (permission !== "granted") {
          setMessage("Notifications were not allowed. Enable them for WAK in your phone or browser settings.");
          return;
        }
        const existing = await push.getSubscription();
        const key = existing?.options.applicationServerKey;
        if (existing && key && btoa(String.fromCharCode(...new Uint8Array(key))).replace(/\+/g,"-")
            .replace(/\//g,"_").replace(/=+$/,"") !== setup.key) await existing.unsubscribe();
        const sub = await push.subscribe({userVisibleOnly:true,applicationServerKey:setup.key});
        const result = await alerts<{device:string}>({action:"subscribe",subscription:sub.toJSON(),publicKey:setup.key});
        localStorage.setItem(deviceKey,result.device);
        setSetup({...setup,enabled:true});
      }
    } catch { setMessage("Could not confirm phone settings. Check notification permissions and try again."); }
    finally {setBusy(false);}
  }
  return <div>
    <p>Use your personal phone, not a shared till. Notifications stay on after sign-out and do not include shift times.</p>
    <p>iPhone: use Safari → Share → Add to Home Screen. Open WAK from that icon, then allow notifications.</p>
    {unsupported ? <p role="status">Push isn’t available in this browser. You can still see alerts here.</p>
      : setup ? <div className={styles.row}>
        <strong>{setup.enabled ? "Phone alerts on" : "Phone alerts off"}</strong>
        <button type="button" disabled={busy} className={styles.primary} onClick={toggle}>
          {busy ? "Saving…" : setup.enabled ? "Turn off on this device" : "Enable phone alerts"}
        </button>
      </div> : !message && <p>Preparing this device…</p>}
    {message && <p className={styles.error} role="alert">{message}</p>}
  </div>;
}

export function StaffRosterAlerts() {
  const [rows,setRows]=useState<RosterAlert[]>([]);
  const [ready,setReady]=useState(false);
  const [error,setError]=useState("");
  const [open,setOpen]=useState(false);
  const [phone,setPhone]=useState(false);
  useEffect(()=>{
    let live=true;
    const load=async()=>{
      if(document.hidden) return;
      try {
        const result=await alerts<{rows:RosterAlert[];ready?:boolean}>("action=feed");
        if(live){ setRows(result.rows); setReady(result.ready!==false); setError(""); }
      } catch(e) { if(live) {setRows([]); setReady(true); setError(failure(e));} }
    };
    void load();
    const timer=window.setInterval(load,60000);
    document.addEventListener("visibilitychange",load);
    window.addEventListener("pageshow",load);
    return ()=>{live=false; clearInterval(timer); document.removeEventListener("visibilitychange",load); window.removeEventListener("pageshow",load);};
  },[]);
  if (!ready) return null;
  const unread=rows.filter(n=>!n.read_at).length;
  return <section className={styles.box} aria-label="Roster alerts">
    <div className={styles.row}>
      <button type="button" aria-expanded={open} onClick={()=>setOpen(!open)}>Roster alerts
        {!!unread && <span className={styles.pill}>{unread}{unread===50?"+":""} unread</span>}
      </button>
      <button type="button" aria-expanded={phone} onClick={()=>setPhone(!phone)}>Phone alerts</button>
    </div>
    {phone && <PhoneAlerts/>}
    {open && error && <p role="alert" className={styles.error}>{error}</p>}
    {open && !error && !rows.length && <p>No roster notifications yet.</p>}
    {open && <div className={styles.scroll}>{rows.map(row=>
      <a key={row.id} href={noticeUrl(row.id)} className={styles.item}>
        <strong>{label(row.event)} · {shortDate(row.week_start)} – {shortDate(shiftRosterDate(row.week_start,6))}
          {!row.read_at && <span className={styles.pill}>New</span>}</strong>
        <small>{storeTime(row.created_at)} · View roster →</small>
      </a>)}</div>}
  </section>;
}

export function RosterReceipts({week,staffName,revision}:{
  week:string;staffName:(id:string)=>string;revision:number;
}) {
  const [open,setOpen]=useState(false);
  const [refresh,setRefresh]=useState(0);
  const [rows,setRows]=useState<Receipt[]>();
  const [available,setAvailable]=useState(false);
  const [error,setError]=useState("");
  useEffect(()=>{
    let live=true;
    const load=async()=>{
      if(document.hidden) return;
      try {
        const result=await alerts<{rows:Receipt[];ready?:boolean}>("action=receipts&week="+week);
        if (live) { setAvailable(result.ready!==false); setRows(result.rows); setError(""); }
      } catch(e) { if(live){setAvailable(true);setError(failure(e));setRows(undefined);} }
    };
    if (open) void sendQueuedAlerts().then(()=>{if(live) void load();});
    else void load();
    const timer=open ? window.setInterval(load,30000) : undefined;
    document.addEventListener("visibilitychange",load);
    return ()=>{live=false; clearInterval(timer); document.removeEventListener("visibilitychange",load);};
  },[week,open,refresh,revision]);
  if(!available) return null;
  const latest=new Map<string,Receipt>();
  for (const entry of rows??[]) if(!latest.has(entry.staff_id)) latest.set(entry.staff_id,entry);
  const entries=[...latest.values()].sort((a,b)=>Number(!!a.read_at)-Number(!!b.read_at));
  const row=(entry:Receipt)=><div className={styles.item} key={entry.id}>
    <div className={styles.row}>
      <strong>{staffName(entry.staff_id)}</strong>
      <span className={entry.read_at?styles.read:styles.pending}>{entry.read_at?"Read · "+storeTime(entry.read_at):"Unread"}</span>
    </div>
    <small>{label(entry.event)} · {storeTime(entry.created_at)} · {entry.push}</small>
  </div>;
  return <details className={styles.box} onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>Roster notifications &amp; read receipts</summary>
    {open && <>
      <div className={styles.row}>
        <strong>{rows ? entries.filter(item=>item.read_at).length+" of "+entries.length+" read the latest update" : "Delivery status"}</strong>
        <button type="button" onClick={()=>setRefresh(n=>n+1)}>Refresh receipts</button>
      </div>
      <p><small>Read means the employee opened this week’s roster after the update. Push accepted does not mean read. Times in Melbourne.</small></p>
      {error ? <p className={styles.error} role="alert">{error}</p> : !rows ? <p>Loading…</p> : !rows.length ?
        <p>No notifications for this publication yet.</p> :
        <><div className={styles.scroll}>{entries.map(row)}</div>
          {rows.length>entries.length && <details><summary>Earlier updates</summary><div className={styles.scroll}>
            {rows.filter(e=>latest.get(e.staff_id)?.id!==e.id).map(row)}
          </div></details>}</>}
    </>}
  </details>;
}
