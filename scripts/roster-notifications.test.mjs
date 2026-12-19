import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { readSql, people, testDb } from "./roster-notifications-db.mjs";

test("background worker shows only a generic alert and opens the employee roster on tap", async()=>{
  const events={},shown=[],opened=[];
  const self={
    addEventListener:(name,handler)=>{events[name]=handler;},
    registration:{showNotification:async(title,options)=>shown.push({title,...options})},
    clients:{openWindow:async path=>opened.push(path)}
  };
  runInNewContext(await readFile("public/roster-sw.js","utf8"),{self});
  const id="00000000-0000-4000-8000-000000000004";
  let pending;
  const waitUntil=p=>{pending=p;};
  events.push({data:{json:()=>({id,event:"published",private:"demo-user"})},waitUntil});
  await pending;
  assert.match(shown[0].body,/ready/);
  assert.ok(!JSON.stringify(shown).includes("demo-user"));
  assert.equal(opened.length,0);
  events.notificationclick({notification:{...shown[0],close(){}},waitUntil});
  await pending;
  assert.equal(opened[0],"/staff/my-roster?notice="+id);
  events.push({data:{json:()=>({id:"https://example.test/",event:"changed"})},waitUntil});
  await pending;
  assert.match(shown[1].body,/changed/);
  assert.equal(shown[1].data.id,"");
});

test("real triggers: published weeks only, Melbourne time, recipients, read receipts and push leases",async()=>{
  const db=await testDb();
  const [owner,manager,a,b,inactive]=people.map(p=>p.id);
  const rows=async(sql,params=[])=>(await db.query(sql,params)).rows;
  const notices=()=>rows("select * from wak_roster_notices where withdrawn_at is null order by created_at,id");
  const claim=(actor,wake=null)=>rows("select * from wak_claim_roster_push($1,$2)",[wake,actor]);
  try {
    await db.query("insert into wak_roster_devices(staff_id,endpoint,p256dh,auth_key) values($1,'https://example.test/mock','demo','demo')",[a]);
    // 14:15 UTC on Wednesday is Thursday in Melbourne, before the DST transition.
    for(const id of [a,a,b,inactive]) await db.query("insert into shifts(staff_id,shift_start,shift_end) values($1,'2026-09-30T14:15Z','2026-09-30T17:15Z')",[id]);
    await db.exec(`insert into shifts(staff_id,store_id,shift_start) values('${owner}','OTHER','2026-10-01');
      insert into shifts(staff_id,shift_start,shift_status) values('${manager}','2026-10-01','CANCELLED');
      insert into roster_weeks(week_start,published) values('2026-10-01',false);`);
    assert.equal((await notices()).length,0);
    await db.exec("update roster_weeks set published=true");
    await db.exec("update roster_weeks set published=true");
    const published=await notices();
    assert.deepEqual(published.map(n=>n.staff_id).sort(),[a,b]);
    assert(published.every(n=>n.event==="published"));
    await db.exec("set role authenticated");
    await assert.rejects(notices,/permission denied/);
    await assert.rejects(claim(owner),/permission denied/);
    await assert.rejects(rows("select * from wak_roster_keys"),/permission denied/);
    await db.exec("set role service_role");
    await assert.rejects(claim(a),/Access denied/);
    const first=published.find(n=>n.staff_id===a);
    assert.equal((await claim(null,first.wake)).length,1);
    assert.equal((await claim(manager)).length,0);
    assert.equal((await rows("update wak_roster_notices set read_at=now() where staff_id=$1 and id=$2 returning id",[b,first.id])).length,0);
    await rows("update wak_roster_notices set read_at=now() where staff_id=$1 and id=$2",[a,first.id]);
    await db.exec("reset role; update shifts set hourly_rate=30; update shifts set shift_status='WORKED' where id=1");
    assert.equal((await notices()).length,2);
    await db.exec("update shifts set shift_end=shift_end where id=2");
    assert.equal((await notices()).length,2);
    await db.exec("update shifts set shift_end=shift_end+interval '10 minutes' where id=2");
    const updated=(await notices()).at(-1);
    assert.equal(updated.staff_id,a);
    assert.equal(updated.event,"changed");
    assert.equal(updated.read_at,null);
    assert.equal((await claim(manager)).length,1);
    await db.exec("update wak_roster_deliveries set retry_at=now()-interval '3 minutes'");
    assert.equal((await claim(owner)).length,1);
    await db.exec("update wak_roster_deliveries set accepted_at=now(),retry_at=now()");
    assert.equal((await claim(owner)).length,0);
    await db.query("update shifts set staff_id=$1 where id=2",[b]);
    assert.deepEqual((await notices()).slice(3).map(n=>n.staff_id).sort(),[a,b]);
    await db.exec("update shifts set shift_status='CANCELLED' where id=2");
    assert.equal((await notices()).at(-1).staff_id,b);
    await db.exec("delete from shifts where id=2");
    assert.equal((await notices()).length,6);
    await db.query("insert into shifts(staff_id,shift_start,shift_end,parent_shift_id) values($1,'2026-09-30T14:15Z','2026-09-30T16:15Z',1)",[b]);
    await db.exec("update shifts set shift_status='COVERED' where id=1");
    assert.deepEqual((await notices()).slice(6).map(n=>n.staff_id).sort(),[a,b]);
    await db.exec("delete from shifts where id=3");
    assert.equal((await notices()).length,9);
    await db.exec("insert into roster_weeks(week_start,published) values('2026-10-08',true)");
    await db.exec("update shifts set shift_start='2026-10-07T13:01Z',shift_end='2026-10-07T19:01Z' where id=1");
    assert.deepEqual((await notices()).slice(9).map(n=>n.week_start.toISOString().slice(0,10)).sort(),["2026-10-01","2026-10-08"]);
    await db.exec("update roster_weeks set published=false");
    assert.equal((await notices()).length,0);
    assert.equal((await claim(manager)).length,0);
    await db.exec("update roster_weeks set published=true where week_start='2026-10-08'");
    assert.equal((await notices()).length,1);
    await db.exec("begin; delete from shifts where id=1; rollback");
    assert.equal((await notices()).length,1);
    await db.exec(await readSql("rollbacks/202612200001_roster_notifications_rollback"));
    await db.exec("update shifts set shift_end=shift_end+interval '1 hour' where id=1");
    assert.equal((await notices()).length,1);
  } finally {await db.close();}
});
