// Use a Next build with NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:4273 and
// NEXT_PUBLIC_SUPABASE_ANON_KEY=fixture-only-anon. No external services.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";

const { PGlite } = await import(process.env.WAK_PGLITE ? pathToFileURL(process.env.WAK_PGLITE).href : "@electric-sql/pglite");
const db = new PGlite();
const base = "http://127.0.0.1:4272", backend = "http://127.0.0.1:4273";
const actors = ["OWNER","MANAGER","STAFF","STAFF"].map((role,i) => {
  const id = "00000000-0000-4000-8000-00000000000" + (i+1);
  const token = "mock-" + i;
  const user = { id, aud:"authenticated", role:"authenticated", user_metadata:{}, app_metadata:{} };
  return { id, role, user, token, full_name:"Demo " + role, is_active:i!==3, single_login_token:token+"-session" };
});
const [owner, manager, staff, inactive] = actors;
const errors = [];
const first = async (query, params=[]) => (await db.query(query,params)).rows[0];
await db.exec(`
  create role anon; create role authenticated; create role service_role bypassrls;
  create table profiles(id uuid primary key, role text, is_active boolean, full_name text);
`);
for (const person of actors) await db.query("insert into profiles values($1,$2,$3,$4)",
  [person.id,person.role,person.is_active,person.full_name]);
await db.exec(await readFile("supabase/migrations/202612190001_store_network.sql","utf8"));
await db.exec("set role service_role");
const oldIp = (await first("select host(ip) as ip from wak_store_network_changes")).ip;
const newIp = "8.8.8.8", remoteIp = "1.1.1.1"; // Values only, not URL targets.
let outage = false;
let clockWrites = 0;
let cashWrites = 0;
const fixture = createServer(async (req,res) => {
  const url = new URL(req.url,backend);
  const actor = actors.find(a => req.headers.authorization === "Bearer " + a.token);
  res.setHeader("Access-Control-Allow-Origin",base);
  res.setHeader("Access-Control-Allow-Headers","*");
  const reply = (status,value) => res.writeHead(status,{"Content-Type":"application/json"}).end(JSON.stringify(value));
  if (req.method==="OPTIONS") return res.writeHead(204).end();
  if (url.pathname==="/auth/v1/user") return actor ? reply(200,actor.user) : reply(401,{});
  const name = url.pathname.split("/").at(-1);
  if (name==="profiles") {
    const profile = actors.find(a=>a.id===url.searchParams.get("id")?.slice(3));
    return reply(200, req.headers.accept?.includes("vnd.pgrst.object") ? profile : [profile]);
  }
  if (name==="time_clock") return reply(200,[]);
  if (name==="get_daily_cashup_snapshot") return reply(200,{
    caller:{role:actor.role,user_id:actor.id}, morning:{exists:false},night:{exists:false},daily_sales:{},
  });
  if (["save_morning_cashup","submit_daily_close","correct_daily_close"].includes(name)) {
    cashWrites++;
    return reply(200,{});
  }
  if (req.headers.apikey!=="fixture-only-server") return reply(403,{});
  if (name==="wak_store_network_changes") {
    if (outage) return reply(503,{});
    assert.equal(url.searchParams.get("order"),"id.desc");
    assert.equal(url.searchParams.get("store_id"),"eq.MOOROOLBARK");
    return reply(200,(await db.query("select id,to_json(ip) as ip,changed_at,approved_name from wak_store_network_changes order by id desc limit $1",
      [Number(url.searchParams.get("limit"))])).rows);
  }
  const parts=[];
  for await (const chunk of req) parts.push(chunk);
  const p = JSON.parse(Buffer.concat(parts).toString() || "{}");
  if (name==="wak_clock_in_for_actor" || name==="wak_clock_out_for_actor") {
    clockWrites++;
    return reply(200,{ id:clockWrites,staff_id:p.p_actor,device_tag:p.p_device_tag });
  }
  try {
    if (name==="wak_request_store_network") return reply(200,(await first(
      "select wak_request_store_network($1,$2) as result",[p.p_actor,p.p_ip])).result);
    if (name==="wak_review_store_network") return reply(200,(await first(
      "select wak_review_store_network($1,$2,$3) as result",[p.p_actor,p.p_code,p.p_request_id])).result);
  } catch (e) { return reply(400,{code:e.code,message:e.message}); }
  return reply(404,{});
});
fixture.listen(4273,"127.0.0.1");
await once(fixture,"listening");
const server = spawn(process.execPath,["node_modules/next/dist/bin/next","start","-H","127.0.0.1","-p","4272"], {
  stdio:"inherit",env:{ ...process.env, VERCEL:"1", NEXT_PUBLIC_SUPABASE_URL:backend,
    NEXT_PUBLIC_SUPABASE_ANON_KEY:"fixture-only-anon", SUPABASE_SERVICE_ROLE_KEY:"fixture-only-server" },
});
let browser;
function api(user, ip, body, path="/api/store-network", extra={}) {
  return fetch(base+path,{
    method:body?"POST":"GET",body:body?JSON.stringify(body):undefined,
    headers:{ "content-type":"application/json", "x-vercel-forwarded-for":ip,
      ...(user?{authorization:"Bearer "+user.token,"x-wak-login":user.single_login_token}:{}), ...extra },
  });
}
async function device(actor, ip, width, path="/staff/home") {
  const context = await browser.newContext({viewport:{width,height:850},isMobile:width<500,hasTouch:width<500});
  await context.route("**/*", route=>{
    const origin = new URL(route.request().url()).origin;
    if (origin===backend) return route.continue();
    if (origin!==base) return route.abort();
    return route.continue({headers:{...route.request().headers(),"x-vercel-forwarded-for":ip}});
  });
  await context.addInitScript(({user,token,single_login_token})=>{
    localStorage.setItem("sb-127-auth-token",JSON.stringify({user,access_token:token,refresh_token:token+"-refresh",
      token_type:"bearer",expires_at:Math.floor(Date.now()/1000)+86400}));
    localStorage.setItem("wak_single_login_token",single_login_token);
  },actor);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on("pageerror",error=>errors.push(error.message));
  await page.goto(base+path);
  return page;
}
const button = (page,name) => page.getByRole("button",{name,exact:true});
const link = (page,name) => page.getByRole("link",{name});
const fits = async page => assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
try {
  for (let n=0;n<40;n++) {
    try { if ((await fetch(base+"/staff/home")).ok) break; } catch { /* starting */ }
    if (n===39) throw new Error("Local Next build did not start");
    await new Promise(r=>setTimeout(r,250));
  }
  const check = "/api/check-store-access", clock = "/api/time-clock/clock-in";
  assert.equal((await api(null,newIp)).status,401);
  assert.equal((await api(inactive,newIp,{action:"request"})).status,403);
  assert.equal((await api(owner,remoteIp,null,undefined,{"x-wak-login":"expired"})).status,401);
  assert.equal((await api(staff,newIp,{action:"request",ip:oldIp})).status,400);
  assert.equal((await api(staff,newIp,{},clock,{"x-forwarded-for":oldIp})).status,403);
  assert.equal((await api(staff,oldIp+", "+newIp,{},clock)).status,503);
  assert.equal((await api(owner,remoteIp,{action:"approve",code:"ABCD1234"})).status,400);
  for (const person of [staff,manager]) {
    assert.equal((await api(person,oldIp)).status,403);
    assert.equal((await api(person,newIp,{action:"review",code:"ABCDEF12"})).status,403);
    assert.equal((await api(person,oldIp,{action:"approve"})).status,403);
    assert.equal((await api(person,oldIp,null,check)).status,200);
  }
  browser = await chromium.launch({channel:"msedge",headless:true});
  const shop = await device(staff,newIp,390);
  await button(shop,"Get store code").click();
  assert.equal(await link(shop,"Store Network").count(),0);
  assert.equal(await link(shop,"Time Clock").count(),0);
  const code = await shop.getByText(/^[0-9A-F]{8}$/).innerText();
  await fits(shop);
  const cashup = await device(manager,oldIp,1100,"/staff/daily-entry");
  await button(cashup,"Save Morning").waitFor();
  const remote = await device(owner,remoteIp,390);
  await link(remote,"Store Network").click();
  await remote.getByLabel("Store code").fill(code);
  await button(remote,"Review network").click();
  await remote.getByText(newIp,{exact:true}).waitFor();
  await remote.getByText(staff.full_name,{exact:true}).waitFor();
  assert(await button(remote,"Approve & replace").isDisabled());
  await fits(remote);
  await button(remote,"Cancel").click();
  assert.equal((await api(staff,newIp,null,check)).status,403);
  assert.equal((await api(staff,oldIp,null,check)).status,200);
  await remote.getByLabel("Store code").fill(code);
  await button(remote,"Review network").click();
  await remote.getByRole("checkbox").check();
  await button(remote,"Approve & replace").click();
  await remote.getByText(/Store network updated/).waitFor();
  await remote.reload();
  await remote.locator("section").filter({hasText:"Approved network"}).getByText(newIp,{exact:true}).waitFor();
  await remote.getByText("Recent changes").click();
  await remote.getByText(/Demo OWNER ·/).waitFor();
  await fits(remote);
  await remote.setViewportSize({width:1150,height:900});
  await remote.getByText("Are you at the store yourself?").click();
  await button(remote,"Review this device’s network").click();
  await remote.getByText(remoteIp,{exact:true}).waitFor();
  assert(await button(remote,"Approve & replace").isDisabled());
  await button(remote,"Cancel").click();
  assert.equal((await api(staff,remoteIp,null,check)).status,403);
  await fits(remote);
  await button(shop,"Check again").click();
  await link(shop,"Time Clock").waitFor();
  await link(shop,"Daily Entry").waitFor();
  await link(shop,"Daily Entry").click();
  await button(shop,"Save Morning").waitFor();
  await shop.goto(base+"/staff/home");
  await link(shop,"Time Clock").click();
  await button(shop,"CLOCK IN").waitFor();
  await button(cashup,"Save Morning").click();
  await cashup.getByText(/Could not verify store access/).waitFor();
  assert.equal(cashWrites,0);
  assert.equal((await api(staff,oldIp,{},clock)).status,403);
  assert.equal((await api(manager,oldIp,{},"/api/time-clock/clock-out")).status,403);
  assert.equal((await api(manager,newIp,null,check)).status,200);
  assert.equal((await api(staff,newIp,{},clock)).status,200);
  assert.equal((await api(owner,remoteIp,{action:"review",code})).status,409);
  outage=true;
  assert.equal((await api(staff,newIp,{},clock)).status,503);
  assert.equal((await api(staff,oldIp,{},clock)).status,503);
  assert.equal((await api(owner,remoteIp,null,check)).status,200);
  assert.equal(clockWrites,1);
  assert.deepEqual(errors,[]);
  console.log("PASS: owner-only access, denied staff request, review/cancel/approve, mobile, reload, clock, old open cashup, stale code and outage");
} finally {
  await browser?.close();
  server.kill();
  fixture.closeAllConnections();
  fixture.close();
  await db.close();
}
