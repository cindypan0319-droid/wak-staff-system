import { PGlite } from "../build/sql-check/node_modules/@electric-sql/pglite/dist/index.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const script = name => readFile(new URL(`../supabase/review/20261130_wak_supply_prod_${name}.sql`, import.meta.url), "utf8");
const uid = n => `00000000-0000-0000-0000-00000000000${n}`;
const document = { id: "existing", source: "manual", supplier: "  Example Foods  ", number: "IN-2", store: "MOOROOLBARK", date: "2026-11-01",
  kind: "invoice", currency: "AUD", scan: "review", total: "11.00", gst: "1.00", category: "Food", lines: [] };
const manifest = invoices => JSON.stringify({ state: { version: 0, invoices, legacy: [] }, assets: [] });
test("production SQL is additive; exact invoice links never add financial costs, rollback preserves data", async () => {
  const db = new PGlite();
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create schema storage;
      create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
      create table storage.objects(bucket_id text,name text, metadata jsonb);
      alter table storage.objects enable row level security;
      grant usage on schema storage to authenticated;
      grant select on storage.objects to authenticated;
      create policy fixture_other_bucket_selection on storage.objects for select to authenticated using (true);
      insert into storage.objects values ('fixture-original-bucket','original','{}');
      create type public.user_role as enum ('OWNER','MANAGER','STAFF');
      create table public.profiles(id uuid primary key,role user_role not null,is_active boolean not null);
      create table public.supplier_invoices(id bigint primary key,invoice_date date not null,supplier_name text not null,invoice_number text,
       amount numeric not null,tax numeric,store_id text,category text not null);
      create function public.owner_invoice_series(date,date,text) returns numeric language sql as
        'select sum(amount) from public.supplier_invoices where invoice_date between $1 and $2';
      insert into public.profiles values ('${uid(1)}','OWNER',true),('${uid(2)}','MANAGER',true),('${uid(3)}','STAFF',true),('${uid(4)}','OWNER',false);
      insert into public.supplier_invoices values (99,'2026-11-01','Example Foods','IN 2',11,1,'MOOROOLBARK','Food'),
        (100,'2026-11-01','Example Foods','IN 3',11,1,'ANOTHER STORE','Food'),
        (101,'2026-11-01','Example Foods','IN 4',11,null,'MOOROOLBARK','Food');
    `);
    const report = () => db.query("select public.owner_invoice_series('2026-11-01','2026-11-30','day') as total");
    const oldReport = (await report()).rows[0].total;
    const pre = (await db.query(await script("preflight"))).rows[0];
    assert.equal(Number(pre.mooroolbark_rows), 2); assert.equal(Number(pre.other_store_rows), 1);
    await db.exec(await script("add"));
    const verification = (await db.query(await script("verify"))).rows[0];
    assert.equal(verification.enabled, true); assert.equal(Number(verification.version), 0);
    assert.ok(Object.entries(verification).filter(([key]) => !["store_id","version"].includes(key)).every(([,value]) => value === true));
    await db.exec("insert into storage.objects values ('wak-supply-private-v1','private','{}')");
    await db.exec("set role authenticated");
    assert.deepEqual((await db.query("select name from storage.objects")).rows.map(row=>row.name),["original"]);
    await assert.rejects(db.query("select public.wak_supply_read($1)", [uid(1)]), /permission denied/);
    await db.exec("set role service_role");
    const save = (actor, expected, invoices, importing = false, owner = false) =>
      db.query("select public.wak_supply_save($1,$2,$3,$4,$5) as s", [actor, expected, manifest(invoices), importing, owner]);
    const link = (actor, expected, id) => db.query("select public.wak_supply_link_invoice($1,$2,$3,$4) as s", [actor, expected, id, "Reviewed source"]);
    await assert.rejects(save(uid(3),0,[]), /Supply access denied/);
    await assert.rejects(save(uid(4),0,[]), /Supply access denied/);
    await assert.rejects(save(uid(2),0,[],true), /Owner access required/);
    await assert.rejects(save(uid(1),0,[{ ...document, source: "mock" }]), /Unexpected invoice cost/);
    await assert.rejects(save(uid(1),0,[{ ...document, cost: {} }]), /Unexpected invoice cost/);
    const wrongStore = { ...document, id: "not-this-store", number: "IN3" };
    const unknownTax = { ...document, id: "unknown-tax", number: "IN4" };
    assert.equal((await save(uid(2),0,[document,wrongStore,unknownTax])).rows[0].s.version, 1);
    await assert.rejects(save(uid(2),0,[document]), /Stale/);
    await assert.rejects(link(uid(2),1,document.id), /Owner access required/);
    await assert.rejects(link(uid(1),1,wrongStore.id), /No unique/);
    await assert.rejects(link(uid(1),1,unknownTax.id), /amount, GST or category differs/);
    const linked = (await link(uid(1),1,document.id)).rows[0].s;
    assert.equal(linked.version, 2); assert.equal(linked.links[0].status, "linked"); assert.equal(linked.links[0].invoiceId, "99");
    assert.equal((await link(uid(1),2,document.id)).rows[0].s.version, 2);
    await assert.rejects(save(uid(2),2,[{ ...document, total: "12" }]), /linked invoice header/);
    await db.exec("reset role");
    assert.equal((await report()).rows[0].total, oldReport);
    await db.exec("update public.supplier_invoices set amount=12 where id=99");
    assert.equal((await db.query("select public.wak_supply_read($1) as s",[uid(1)])).rows[0].s.links[0].status, "changed");
    await db.exec("delete from public.supplier_invoices where id=99");
    assert.equal((await db.query("select public.wak_supply_read($1) as s",[uid(1)])).rows[0].s.links[0].status, "missing");
    await db.exec(await script("rollback"));
    assert.equal((await db.query("select count(*)::int as count from public.wak_supply_invoice_links")).rows[0].count, 1);
    await db.exec("set role service_role");
    await assert.rejects(db.query("select public.wak_supply_read($1)",[uid(1)]), /permission denied/);
  } finally { await db.close(); }
});
