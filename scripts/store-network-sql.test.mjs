import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import test from "node:test";

const { PGlite } = await import(process.env.WAK_PGLITE ? pathToFileURL(process.env.WAK_PGLITE).href : "@electric-sql/pglite");
const owner = "00000000-0000-4000-8000-000000000001";
const staff = "00000000-0000-4000-8000-000000000002";
const manager = "00000000-0000-4000-8000-000000000003";
const sql = file => readFile("supabase/" + file + ".sql", "utf8");

test("migration, owner preview, atomic replacement, revocation and non-destructive freeze", async () => {
  const db = new PGlite();
  const first = async (query, args = []) => (await db.query(query, args)).rows[0];
  const request = async (actor, ip) => (await first("select wak_request_store_network($1,$2) as x", [actor,ip])).x;
  const review = async (actor, code, id = null) =>
    (await first("select wak_review_store_network($1,$2,$3) as x", [actor,code,id])).x;
  const active = () => first("select id,host(ip) as ip,changed_by,requested_by from wak_store_network_changes order by id desc limit 1");
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role bypassrls;
      create table profiles(id uuid primary key, role text, is_active boolean, full_name text, single_login_token text);
      insert into profiles values ('${owner}','OWNER',true,'Test Owner'), ('${staff}','STAFF',true,'Test Staff'),
        ('${manager}','MANAGER',true,'Test Manager');
    `);
    assert.ok(Object.values(await first(await sql("review/20261219_store_network_preflight"))).every(Boolean));
    await db.exec(await sql("migrations/202612190001_store_network"));
    assert.deepEqual(await first(await sql("review/20261219_store_network_verify")), {
      network_versions:1, requests:0, rls_enabled:true, client_tables_closed:true,
      client_rpc_closed:true, server_permissions_ready:true,
    });
    const initial = await active();
    for (const role of ["anon","authenticated"]) {
      await db.exec("set role " + role);
      await assert.rejects(active, /permission denied/);
      await assert.rejects(request(owner,"8.8.8.8"), /permission denied/);
      await assert.rejects(review(owner,"AAAA0000"), /permission denied/);
    }
    await db.exec("set role service_role");
    await assert.rejects(db.exec("delete from wak_store_network_changes"), /permission denied/);
    await assert.rejects(request(staff,initial.ip), /NETWORK_ALREADY_ACTIVE/);
    for (const invalid of ["0.0.0.0","127.0.0.1","10.12.13.14","100.64.0.1","192.168.1.1",
      "8.8.8.8/24","::1","fe80::1","::ffff:127.0.0.1","2001:db8::1","2606:4700::/48"]) {
      await assert.rejects(request(staff,invalid), /NETWORK_ADDRESS_INVALID/);
    }
    const { code } = await request(staff,"8.8.8.8");
    assert.equal((await request(staff,"8.8.8.8")).code,code);
    const second = await request(manager,"1.1.1.1");
    const preview = await review(owner,code);
    const other = await review(owner,second.code);
    assert.equal(preview.previousIp,initial.ip);
    assert.equal(preview.ip,"8.8.8.8");
    assert.equal(preview.requestedBy,"Test Staff");
    for (const actor of [staff,manager]) {
      await assert.rejects(review(actor,code),/NETWORK_DENIED/);
      await assert.rejects(review(actor,code,preview.requestId),/NETWORK_DENIED/);
    }
    await assert.rejects(review(owner,code,other.requestId), /NETWORK_REQUEST_STALE/);
    assert.deepEqual(await active(),initial);
    await review(owner,code,preview.requestId);
    assert.deepEqual(await active(),{ id:2,ip:"8.8.8.8",changed_by:owner,requested_by:staff });
    await assert.rejects(review(owner,second.code,other.requestId), /NETWORK_REQUEST_STALE/);
    await assert.rejects(review(owner,code,preview.requestId), /NETWORK_REQUEST_STALE/);
    const abandoned = await request(staff,"1.1.1.1");
    const next = await request(staff,"2606:4700:4700::1111");
    await assert.rejects(review(owner,abandoned.code), /NETWORK_REQUEST_STALE/);
    const ipv6 = await review(owner,next.code);
    assert.equal(ipv6.ip,"2606:4700:4700::1111");
    await db.exec(`reset role; update profiles set is_active=false where id='${staff}'; set role service_role`);
    await assert.rejects(review(owner,next.code,ipv6.requestId), /NETWORK_REQUEST_STALE/);
    await assert.rejects(request(staff,"1.1.1.1"), /NETWORK_DENIED/);
    const onsite = await request(owner,"1.1.1.1");
    const expired = await review(owner,onsite.code);
    await db.exec("reset role; update wak_store_network_requests set created_at=now()-interval '15 minutes'; set role service_role");
    await assert.rejects(review(owner,onsite.code,expired.requestId), /NETWORK_REQUEST_STALE/);
    await db.exec("reset role");
    await db.exec(await sql("rollbacks/202612190001_store_network_rollback"));
    await db.exec("set role service_role");
    await assert.rejects(request(owner,"1.1.1.1"), /permission denied/);
    await assert.rejects(review(owner,code), /permission denied/);
    assert.equal((await active()).ip,"8.8.8.8");
    assert.equal((await first("select count(*) as n from wak_store_network_changes")).n,2);
  } finally {
    await db.close();
  }
});
