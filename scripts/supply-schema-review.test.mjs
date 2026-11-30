import { readFile } from "node:fs/promises";
import test from "node:test";
import assert from "node:assert/strict";
// Local schema fixture, not a Supabase network connection.
import { PGlite } from "../build/sql-check/node_modules/@electric-sql/pglite/dist/index.js";

test("the discovery SQL runs read-only and outputs catalogue facts rather than business rows", async () => {
  const db = new PGlite();
  try {
    await db.exec(`create table public.stores(id uuid primary key, display_name text);
      create table public.profiles(id uuid primary key, role text, is_active boolean);
      create table public.supplier_invoices(id bigint primary key, store_id uuid references public.stores(id), invoice_number text, amount numeric);
      create index invoice_store on public.supplier_invoices(store_id);
      alter table public.supplier_invoices enable row level security;
      create policy fixture_policy on public.supplier_invoices for select using (true);
      create function public.owner_invoice_series() returns numeric language sql as 'select sum(amount) from public.supplier_invoices';
      insert into public.supplier_invoices values (1,null,'PRIVATE-FIXTURE-ID',1234.25);`);
    const query = await readFile(new URL("../supabase/review/wak_supply_production_read_only.sql", import.meta.url), "utf8");
    await db.exec("begin read only");
    const { rows } = await db.query(query);
    await db.exec("commit");
    assert.equal(rows.length, 1);
    const result = JSON.parse(rows[0].wak_supply_schema_review);
    assert.equal(result.relations.find(row => row.name === "supplier_invoices").rls, true);
    assert.ok(result.constraints.some(row => row.definition.includes("REFERENCES stores")));
    assert.ok(result.policies.some(row => row.policyname === "fixture_policy"));
    assert.equal(result.invoice_routine_definitions.length, 1);
    assert.doesNotMatch(rows[0].wak_supply_schema_review, /PRIVATE-FIXTURE-ID|1234\.25/);
  } finally { await db.close(); }
});
