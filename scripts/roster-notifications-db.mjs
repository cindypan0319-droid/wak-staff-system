import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
const { PGlite } = await import(process.env.WAK_PGLITE ? pathToFileURL(process.env.WAK_PGLITE).href : "@electric-sql/pglite");
export const people = ["OWNER","MANAGER","STAFF","STAFF","STAFF"].map((role,i) => {
  const id = "00000000-0000-4000-8000-00000000000" + (i+1);
  const token = "mock-" + i;
  const user = { id, aud:"authenticated", role:"authenticated", user_metadata:{}, app_metadata:{} };
  return { id, role, user, token, full_name:"Demo " + i, is_active:i!==4, single_login_token:token+"-session" };
});
export const readSql = file => readFile("supabase/"+file+".sql","utf8");
export async function testDb() {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create table profiles(id uuid primary key,role text,is_active boolean,full_name text,single_login_token text);
    create table shifts(id bigint generated always as identity primary key,store_id text default 'MOOROOLBARK',
      shift_start timestamptz,shift_end timestamptz,staff_id uuid,shift_status text,parent_shift_id bigint,hourly_rate numeric);
    create table roster_weeks(store_id text default 'MOOROOLBARK',week_start date,published boolean,primary key(store_id,week_start));
  `);
  for(const a of people) await db.query("insert into profiles values ($1,$2,$3,$4,$5)",
    [a.id,a.role,a.is_active,a.full_name,a.single_login_token]);
  for (const step of ["preflight","verify"]) {
    const result=(await db.query(await readSql("review/20261220_roster_notifications_"+step))).rows[0];
    assert.equal(result.optional_pg_net,false);
    delete result.optional_pg_net;
    assert(Object.values(result).every(Boolean));
    if(step==="preflight") await db.exec(await readSql("migrations/202612200001_roster_notifications"));
  }
  return db;
}
