// Run on a local production build made with NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:4263.
// Synthetic file and DB wait times keep the network-work comparison repeatable; no production traffic.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { chromium } from "playwright";

const app = "http://127.0.0.1:4262", backend = "http://127.0.0.1:4263", store = "MOOROOLBARK";
const baseline = process.env.WAK_PERF_BASELINE === "1";
const wait = ms => new Promise(resolve => setTimeout(resolve,ms));
const token = "local-perf-owner", single = "local-perf-session";
const actor = { id:"00000000-0000-4000-8000-000000000001",role:"authenticated",email:"local@example.test",
  aud:"authenticated",app_metadata:{},user_metadata:{} };
const profile = { id:actor.id,role:"OWNER",is_active:true,full_name:"Local only",single_login_token:single };
const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=","base64");
const pdf = Buffer.from("%PDF-test-original");
const asset = (n,type="image/png") => ({ id:"b0000000-0000-4000-8000-"+String(n).padStart(12,"0"),
  name:type==="application/pdf"?"private.pdf":"local.png",type,size:type==="application/pdf"?pdf.length:bytes.length });
const assets = [...Array.from({length:24},(_,i)=>asset(i+1)),asset(25,"application/pdf")];
const byId = new Map(assets.map(a=>[a.id,a]));
const definitions = Array.from({length:12},(_,i)=>({ id:"product-"+i,supplier:i?"Other supplier":"Visible supplier",
  name:i?"Unseen product "+i:"Visible case",code:"SKU"+i,unit:"CTN",pack:"24 per case",step:"1",
  price:{amount:"20",currency:"AUD",basis:"net",effective:null},issues:[],source:[] }));
const productPhotos = Object.fromEntries(definitions.map((p,i)=>[p.id,[{id:"photo-"+i,name:"Local cover "+i,rotation:0,digest:"fixture",
  image:assets[i*2].id,thumb:assets[i*2+1].id }]]));
const invoice = {id:"a",store,supplier:"Other supplier",kind:"invoice",against:"",number:"FI-1",file:assets[24].id,
  date:"2026-11-30",category:"Other",currency:"AUD",total:"10",gst:"0",digest:"test-invoice-digest",lines:[],shipping:"0",discount:"0",
  source:"manual",scan:"review",audit:[]};
let version=1,saves=0,unavailableAsset="",saveDelay=75;
let manifest={ assets,state:{version,catalog:{products:definitions,sheets:[]},productPhotos,invoicePhotos:{},productDetails:{},
  invoices:[invoice],draft:{},prices:{},aliases:{},methods:{},orders:[],history:[],legacy:[]} };
const snapshot=()=>({store,version,role:"OWNER",manifest,links:[],schema:"wak-supply-prod-v1"});
const fixture=createServer(async(req,res)=>{
  const u=new URL(req.url,backend);
  const reply=(s,data)=>res.writeHead(s,{"Content-Type":"application/json"}).end(JSON.stringify(data));
  if(u.pathname==="/auth/v1/user") return reply(200,actor);
  if(u.pathname==="/rest/v1/profiles") return reply(200,req.headers.accept?.includes("vnd.pgrst.object")?profile:[profile]);
  if(u.pathname.endsWith("/wak_supply_read")) { await wait(75);return reply(200,snapshot()); }
  if(u.pathname.endsWith("/wak_supply_save")) {
    let body=""; for await(const data of req) body+=data;
    const incoming=JSON.parse(body);
    await wait(saveDelay);
    if(incoming.p_expected!==version) return reply(409,{code:"40001"});
    manifest=incoming.p_manifest;
    manifest.state.version=++version;
    saves++;
    return reply(200,snapshot());
  }
  const a=byId.get(u.pathname.split("/").at(-1));
  if(a&&req.method==="GET"&&u.pathname.includes("/storage/v1/")) {
    await wait(160);
    if(a.id===unavailableAsset) return reply(404,{message:"Unavailable test photo"});
    const payload=a.type==="application/pdf"?pdf:bytes;
    return res.writeHead(200,{"Content-Type":a.type}).end(payload);
  }
  return reply(404,{message:"No fixture route"});
});
fixture.listen(4263,"127.0.0.1");
await once(fixture,"listening");
const server=spawn(process.execPath,["node_modules/next/dist/bin/next","start","-H","127.0.0.1","-p","4262"],{
  stdio:"inherit",env:{...process.env,NEXT_PUBLIC_SUPABASE_URL:backend,NEXT_PUBLIC_SUPABASE_ANON_KEY:"fixture-only-anon",
    SUPABASE_SERVICE_ROLE_KEY:"fixture-only-server",WAK_SUPPLY_ENABLED:"1",NEXT_PUBLIC_WAK_SUPPLY_NAV:"1"},
});
let browser;
try{
  for(let i=0;i<60;i++){try{if((await fetch(app+"/manager/supply-list")).ok)break;}catch{} if(i===59)throw new Error("Local app not ready");await wait(200);}
  browser=await chromium.launch({channel:"msedge",headless:true});
  const context=await browser.newContext({viewport:{width:1200,height:900},acceptDownloads:true});
  await context.addInitScript(({token,actor,single})=>{
    localStorage.setItem("sb-127-auth-token",JSON.stringify({access_token:token,refresh_token:"test",token_type:"bearer",
      expires_at:Math.floor(Date.now()/1000)+86400,expires_in:86400,user:actor}));
    localStorage.setItem("wak_single_login_token",single);
  },{token,actor,single});
  const page=await context.newPage();
  const errorMessages=[];
  page.on("pageerror",e=>errorMessages.push(e.message));
  let seen=[];
  page.on("request",r=>{
    const url=new URL(r.url());
    if(url.pathname.startsWith("/api/supply/"))seen.push({kind:url.pathname.split("/").at(-1),method:r.method(),id:url.searchParams.get("id"),
      requestBytes:r.postDataBuffer()?.length??0});
  });
  const run=[];
  const visible=page.getByRole("textbox",{name:"数量：Visible case",exact:true});
  for(let i=0;i<3;i++){
    seen=[];
    const started=performance.now();
    await page.goto(app+"/manager/supply-list",{waitUntil:"commit"});
    await visible.waitFor();
    const elapsed=Math.round(performance.now()-started);
    const now=seen.slice();
    run.push({readyMs:elapsed,access:now.filter(x=>x.kind==="access").length,files:now.filter(x=>x.kind==="file").length});
    if(!baseline){
      assert.equal(now.filter(x=>x.kind==="access"&&x.method==="GET").length,1);
      assert.ok(now.filter(x=>x.kind==="file").every(x=>x.id===assets[1].id),"Do not fetch hidden photos, originals or invoices at startup");
    }
  }
  const cover=page.getByRole("img",{name:"Local cover 0",exact:true});
  await cover.evaluate(el=>el.scrollIntoView());
  await page.waitForFunction(()=>[...document.images].some(img=>img.alt==="Local cover 0"&&img.complete&&img.naturalWidth>0));
  const start=performance.now();
  seen=[];
  await visible.fill("1");
  await page.getByRole("button",{name:"保存草稿",exact:true}).click();
  await page.getByText("草稿已保存。",{exact:true}).waitFor();
  const save={readyMs:Math.round(performance.now()-start),get:seen.filter(x=>x.kind==="access"&&x.method==="GET").length,
    put:seen.filter(x=>x.kind==="access"&&x.method==="PUT").length,patch:seen.filter(x=>x.kind==="access"&&x.method==="PATCH").length,
    requestBytes:seen.filter(x=>x.kind==="access").reduce((sum,x)=>sum+x.requestBytes,0),files:seen.filter(x=>x.kind==="file").length};
  if(!baseline){assert.deepEqual([save.get,save.put,save.patch,save.files],[0,0,1,0]);assert.ok(save.requestBytes<500);}
  assert.equal(saves,1);
  const old=manifest.state.draft['["MOOROOLBARK","Visible supplier"]'].lines["product-0"].qty;
  manifest.state.version=++version;
  await visible.fill("2");
  await page.getByRole("button",{name:"保存草稿",exact:true}).click();
  await page.getByText(/Save failed.*(?:saved|version|其他设备)/).waitFor();
  assert.equal(saves,1);
  assert.equal(old,"1");
  assert.equal(manifest.state.draft['["MOOROOLBARK","Visible supplier"]'].lines["product-0"].qty,old);
  assert.equal(await visible.inputValue(),"2");
  if(!baseline){
    const gotOriginal=page.waitForResponse(r=>r.url().includes("id="+assets[0].id)&&r.status()===200);
    await page.getByRole("button",{name:"查看照片：Visible case",exact:true}).first().click();
    await gotOriginal;
    await page.getByRole("dialog",{name:"Local cover 0"}).getByRole("img").waitFor();
    unavailableAsset=assets[1].id;
    await page.reload();
    await visible.waitFor();
    await page.getByRole("button",{name:"查看照片：Visible case",exact:true}).getByText("照片暂不可用",{exact:true}).waitFor();
    assert.equal(await visible.inputValue(),"1");

    // A slow write should not block taps; taps after capture are queued as the next write.
    const quantityUp=page.getByRole("button",{name:"增加数量：Visible case",exact:true});
    const firstBatch=page.waitForRequest(r=>r.url().endsWith("/api/supply/access")&&r.method()==="PATCH");
    saveDelay=2600;
    const before=saves;
    await quantityUp.evaluate(button=>{button.click();button.click();});
    assert.equal(await visible.inputValue(),"3");
    const request=await firstBatch;
    const scope='["MOOROOLBARK","Visible supplier"]';
    assert.equal(request.postDataJSON().drafts[scope].lines["product-0"].qty,"3");
    await page.getByText("后台保存中，可以继续选商品",{exact:true}).waitFor();
    const tapped=performance.now();
    await quantityUp.evaluate(button=>{button.click();button.click();});
    assert.equal(await visible.inputValue(),"5");
    const tapMs=Math.round(performance.now()-tapped);
    assert.equal(saves,before,"quantity changed before the slow server write returned");
    const secondBatch=page.waitForRequest(r=>r.url().endsWith("/api/supply/access")&&r.method()==="PATCH");
    saveDelay=75;
    const next=await secondBatch;
    assert.equal(next.postDataJSON().drafts[scope].lines["product-0"].qty,"5");
    await page.getByText("草稿已自动保存。",{exact:true}).waitFor();
    assert.equal(saves,before+2,"rapid clicks were grouped into two deliberate batches");
    assert.equal(manifest.state.draft[scope].lines["product-0"].qty,"5");
    console.log(JSON.stringify({slowWriteMs:2600,tapUpdateMs:tapMs,groupedWrites:2,clicks:4}));
  }
  assert.deepEqual(errorMessages,[]);
  console.log(JSON.stringify({mode:baseline?"before":"after",openAndRefresh:run,save,protectedConcurrentEdit:true}));
}finally{
  await browser?.close();
  server.kill();
  fixture.close();
}
