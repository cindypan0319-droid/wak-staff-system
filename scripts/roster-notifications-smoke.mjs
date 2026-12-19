// Build with NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:4273 and the fixture-only anon key.
// Runs the real WAK pages/API, SQL triggers and Web Push signing with a local transport.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { generateVAPIDKeys } from "web-push";
import { chromium } from "playwright";
import { people, testDb } from "./roster-notifications-db.mjs";

const base="http://127.0.0.1:4272", backend="http://127.0.0.1:4273";
const [owner,manager,staff,other,inactive]=people;
const db=await testDb(), errors=[];
const rows=async(q,args=[]) => (await db.query(q,args)).rows;
const week="2027-01-07";
const ip="192.0.2.12";
const sub={endpoint:"https://fcm.googleapis.com/test-wak/ok",
  keys:{auth:randomBytes(16).toString("base64url"),p256dh:generateVAPIDKeys().publicKey}};
for (const p of [staff,other]) await rows(`insert into shifts(staff_id,shift_start,shift_end,shift_status)
  values($1,'2027-01-06T23:30:00Z','2027-01-07T06:00:00Z','SCHEDULED')`,[p.id]);
let failRoster=false,installed=false;
const fixture=createServer(async(req,res)=>{
  const url=new URL(req.url,backend), params=url.searchParams;
  const actor=people.find(a=>req.headers.authorization==="Bearer "+a.token);
  const table=url.pathname.split("/").at(-1);
  const eq=k=>params.get(k)?.replace(/^eq\./,"");
  res.setHeader("Access-Control-Allow-Origin",base);
  res.setHeader("Access-Control-Allow-Headers","*");
  res.setHeader("Access-Control-Allow-Methods","GET,POST,PATCH,OPTIONS");
  const reply=(s,data)=>res.writeHead(s,{"Content-Type":"application/json"}).end(JSON.stringify(data));
  const list=items=>reply(200,req.headers.accept?.includes("vnd.pgrst.object") ? items[0]??null :items);
  if (req.method==="OPTIONS") return res.writeHead(204).end();
  if(url.pathname==="/auth/v1/user") return actor?reply(200,actor.user):reply(401,{});
  if(table==="profiles") return list(people.filter(p=>!eq("id") || p.id===eq("id")));
  const chunks=[];
  for await (const chunk of req) chunks.push(chunk);
  const body=JSON.parse(Buffer.concat(chunks).toString()||"{}");
  try {
    if(table==="roster_weeks"){
      if(req.method==="POST"){
        await rows("insert into roster_weeks(week_start,published) values($1,$2) on conflict(store_id,week_start) do update set published=excluded.published",
          [body[0].week_start, body[0].published]);
        return reply(201,null);
      }
      return list(await rows("select published from roster_weeks where week_start=$1",[eq("week_start")]));
    }
    if(table==="shifts" || table==="shift_costs") {
      if (failRoster && actor?.id===staff.id) return reply(400,{message:"Fixture unavailable"});
      return list((await rows("select * from shifts")).filter(r=>!eq("staff_id") || r.staff_id===eq("staff_id")));
    }
    if(!table.startsWith("wak_roster_") && table!=="wak_claim_roster_push" && table!=="wak_store_network_changes") return list([]);
    assert.equal(req.headers.apikey,"fixture-only-server");
    if(table==="wak_store_network_changes") return list([{id:1,ip}]);
    if(!installed) return reply(404,{code:table==="wak_claim_roster_push"?"PGRST202":"PGRST205"});
    if(table==="wak_roster_keys"){
      if (req.method==="POST") {await rows("insert into wak_roster_keys(public_key,private_key) values($1,$2)",[body.public_key,body.private_key]);return reply(201,null);}
      return list(await rows("select * from wak_roster_keys"));
    }
    if(table==="wak_roster_devices"){
      if(req.method==="POST") return list(await rows(`insert into wak_roster_devices(staff_id,endpoint,p256dh,auth_key)
        values($1,$2,$3,$4) returning id`,[body.staff_id,body.endpoint,body.p256dh,body.auth_key]));
      if(req.method==="PATCH") {
        await rows("update wak_roster_devices set enabled=false where id=$1 and staff_id=$2",[eq("id"),eq("staff_id")]);
        return reply(200,null);
      }
      return list(await rows("select id from wak_roster_devices where enabled and id=$1 and staff_id=$2",[eq("id"),eq("staff_id")]));
    }
    if(table==="wak_claim_roster_push") return list(await rows("select * from wak_claim_roster_push($1,$2)",[body.p_wake,body.p_actor]));
    if(table==="wak_roster_deliveries"){
      await rows(`update wak_roster_deliveries set accepted_at=$1,failed_at=$2,retry_at=coalesce($3,retry_at)
        where notice_id=$4 and device_id=$5 and attempts=$6`,
        [body.accepted_at??null,body.failed_at??null,body.retry_at??null,eq("notice_id"),eq("device_id"),eq("attempts")]);
      return reply(200,null);
    }
    if(table==="wak_roster_notices"){
      assert.equal(eq("store_id"),"MOOROOLBARK");
      assert.equal(params.get("withdrawn_at"),"is.null");
      if(req.method==="PATCH"){
        assert.equal(params.get("read_at"),"is.null");
        const ids=params.get("id").slice(4,-1).split(",");
        await rows(`update wak_roster_notices set read_at=$1 where staff_id=$2 and week_start=$3
          and id=any($4::uuid[]) and read_at is null`,[body.read_at,eq("staff_id"),eq("week_start"),ids]);
        return reply(200,null);
      }
      const report=params.get("select").includes("wak_roster_deliveries");
      if(!report) assert.ok(eq("staff_id"));
      const data=await rows(`select id,staff_id,event,week_start::text,created_at,read_at,batch from wak_roster_notices
        where withdrawn_at is null order by created_at desc`);
      const match=data.filter(n=>["staff_id","week_start","id"].every(key=>!eq(key)||eq(key)===n[key]));
      if(report) for(const n of match) n.wak_roster_deliveries=await rows("select * from wak_roster_deliveries where notice_id=$1",[n.id]);
      return list(match);
    }
    throw new Error("Unhandled fixture route");
  }catch(e){errors.push(table+": "+e.message); return reply(400,{});}
});
fixture.listen(4273,"127.0.0.1");
await once(fixture,"listening");
const server=spawn(process.execPath,["--require","./scripts/roster-push-fixture.cjs","node_modules/next/dist/bin/next",
  "start","-H","127.0.0.1","-p","4272"],{stdio:"inherit",env:{...process.env,VERCEL:"1",
    NEXT_PUBLIC_SUPABASE_URL:backend,NEXT_PUBLIC_SUPABASE_ANON_KEY:"fixture-only-anon",SUPABASE_SERVICE_ROLE_KEY:"fixture-only-server"}});
let browser;
const api=(user,path,body,onsite=false)=>fetch(base+"/api/roster-"+path,{
  method:body?"POST":"GET",headers:{"content-type":"application/json","x-vercel-forwarded-for":onsite?ip:"192.0.2.21",
    ...(user?{authorization:"Bearer "+user.token,"x-wak-login":user.single_login_token}:{})},body:body?JSON.stringify(body):undefined});
async function device(user,width,route){
  const context=await browser.newContext({viewport:{width,height:845},isMobile:width<500,hasTouch:width<500,
    timezoneId:"Pacific/Honolulu",permissions:["notifications"]});
  await context.route("**/*",route=>[base,backend].includes(new URL(route.request().url()).origin)?route.continue():route.abort());
  await context.addInitScript(({person,sub})=>{
    localStorage.setItem("sb-127-auth-token",JSON.stringify({user:person.user,access_token:person.token,
      refresh_token:person.token+"-refresh",token_type:"bearer",expires_at:Math.floor(Date.now()/1000)+86400}));
    localStorage.setItem("wak_single_login_token",person.single_login_token);
    // Browser consent and phone provider are fixtures, not real OS delivery.
    PushManager.prototype.getSubscription=async()=>null;
    PushManager.prototype.subscribe=async()=>({toJSON:()=>sub});
  },{person:user,sub});
  const page=await context.newPage();
  page.setDefaultTimeout(10000);
  page.on("pageerror",e=>errors.push(e.message));
  await page.goto(base+route);
  return page;
}
const button=(page,name)=>page.getByRole("button",{name,exact:true});
const feed="notifications";
const report="notifications?action=receipts&week="+week;
const polling=async(fn)=>{for(let i=0;i<80;i++){if(await fn()) return;await new Promise(r=>setTimeout(r,100));}assert.fail("Polling timed out");};
try {
  for (let i=0;i<50;i++) {
    try{if((await fetch(base+"/staff/home")).ok) break;}catch{}
    await new Promise(r=>setTimeout(r,250));
  }
  assert.equal((await api(null,feed)).status,401);
  assert.equal((await api(inactive,feed)).status,403);
  assert.equal((await api({...staff,single_login_token:"stale"},feed)).status,401);
  assert.equal((await (await api(staff,feed)).json()).ready,false);
  assert.equal((await (await api(owner,report)).json()).ready,false);
  assert.equal((await api(owner,"dispatch",{})).status,204);
  installed=true;
  assert.equal((await api(staff,report,null,true)).status,403);
  assert.equal((await api(manager,report)).status,403);
  assert.equal((await api(manager,report,null,true)).status,200);
  assert.equal((await api(staff,"dispatch",{},true)).status,403);
  assert.equal((await api(staff,feed,{action:"subscribe",subscription:{...sub,endpoint:"https://example.test/bad"}})).status,400);
  browser=await chromium.launch({channel:"msedge",headless:true});
  const shop=await device(staff,390,"/staff/home");
  await button(shop,"Phone alerts").click();
  await button(shop,"Enable phone alerts").click();
  await shop.getByText("Phone alerts on",{exact:true}).waitFor();
  assert(await shop.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await shop.close();
  const managerPage=await device(owner,1280,"/manager/roster-week?date="+week);
  await button(managerPage,"Publish Week").click();
  await managerPage.getByText("Roster notifications & read receipts").click();
  await managerPage.getByText("0 of 2 read the latest update").waitFor();
  await polling(async()=>!!(await rows("select * from wak_roster_deliveries where accepted_at is not null")).length);
  await button(managerPage,"Refresh receipts").click();
  await managerPage.getByText(/Roster published .*Push accepted$/).waitFor();
  const mine=(await (await api(staff,feed)).json()).rows;
  assert.equal(mine.length,1);
  assert.equal((await api(other,feed+"?action=open&id="+mine[0].id)).status,404);
  await api(other,feed,{action:"read",week,ids:[mine[0].id]});
  assert.equal((await rows("select count(*) n from wak_roster_notices where read_at is not null"))[0].n,0);
  const phone=await device(staff,390,"/staff/home");
  await phone.getByRole("button",{name:/Roster alerts.*1 unread/}).click();
  failRoster=true;
  await phone.getByRole("link",{name:/Roster published/}).click();
  await phone.getByText(/Cannot load your roster/).waitFor();
  assert.equal((await rows("select count(*) n from wak_roster_notices where read_at is not null"))[0].n,0);
  failRoster=false;
  await button(phone,"Refresh").click();
  await phone.getByText(/10:30.*17:00/).first().waitFor();
  await polling(async()=>!!(await rows("select read_at from wak_roster_notices where staff_id=$1",[staff.id]))[0].read_at);
  await button(managerPage,"Refresh receipts").click();
  await managerPage.getByText("1 of 2 read the latest update").waitFor();
  await rows("update shifts set shift_end=shift_end+interval '15 minutes' where staff_id=$1",[staff.id]);
  const job=(await rows("select wake,id from wak_roster_notices where event='changed'"))[0];
  for(let i=0;i<2;i++)assert.equal((await api(null,"dispatch",{wake:job.wake})).status,204);
  assert.equal((await rows("select sum(attempts)::int n from wak_roster_deliveries"))[0].n,2);
  assert.equal((await (await api(other,feed)).json()).rows.length,1);
  await button(managerPage,"Refresh receipts").click();
  await managerPage.getByText("0 of 2 read the latest update").waitFor();
  await phone.goto(base+"/staff/my-roster?notice="+job.id);
  await phone.getByText(/10:30.*17:15/).first().waitFor();
  await polling(async()=>!!(await rows("select read_at from wak_roster_notices where id=$1",[job.id]))[0].read_at);
  await phone.reload();
  await phone.getByText(/10:30.*17:15/).first().waitFor();
  await button(phone,"This Week").click();
  assert.equal(new URL(phone.url()).search,"");
  const deviceId=(await rows("select id from wak_roster_devices"))[0].id;
  await api(other,feed,{action:"unsubscribe",device:deviceId});
  assert.equal((await rows("select enabled from wak_roster_devices"))[0].enabled,true);
  await api(staff,feed,{action:"unsubscribe",device:deviceId});
  assert.equal((await rows("select enabled from wak_roster_devices"))[0].enabled,false);
  assert.deepEqual(errors,[]);
  console.log("PASS: mobile opt-in, desktop publish, encrypted push to local fixture with page closed, receipt isolation, failed load, edits, retry, Melbourne deep links, unsubscribe");
} finally {
  await browser?.close();server.kill();fixture.closeAllConnections();fixture.close();await db.close();
}
