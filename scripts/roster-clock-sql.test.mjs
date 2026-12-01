import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

// ROSTER_PGLITE is an absolute path to @electric-sql/pglite/dist/index.js.
const { PGlite } = await import(process.env.ROSTER_PGLITE ? pathToFileURL(process.env.ROSTER_PGLITE).href : "@electric-sql/pglite");
const owner = "00000000-0000-4000-8000-000000000001";
const staff = "00000000-0000-4000-8000-000000000002";
const other = "00000000-0000-4000-8000-000000000003";
const sql = name => readFile("supabase/migrations/" + name, "utf8");

test("actual PostgreSQL migration: permissions, versioned requirements and single-count reviewed manual work", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE ROLE service_role BYPASSRLS;
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
        SELECT nullif(current_setting('fixture.actor', true),'')::uuid;
      $$;
      CREATE TABLE profiles(id uuid PRIMARY KEY, role text, is_active boolean);
      CREATE TABLE shifts(id bigint PRIMARY KEY, staff_id uuid, store_id text, shift_start timestamptz,
        shift_end timestamptz, break_minutes integer, shift_status text, parent_shift_id bigint);
      CREATE TABLE time_clock(id bigint PRIMARY KEY, staff_id uuid, clock_in_at timestamptz, clock_out_at timestamptz,
        adjusted_clock_in_at timestamptz, adjusted_clock_out_at timestamptz);
      CREATE TABLE staff_pay_rates(staff_id uuid,store_id text);
      GRANT SELECT ON profiles TO authenticated;
      GRANT USAGE ON SCHEMA auth TO authenticated;
      INSERT INTO profiles VALUES ('${owner}','OWNER',true), ('${staff}','STAFF',true), ('${other}','STAFF',true);
      INSERT INTO staff_pay_rates VALUES ('${staff}','MOOROOLBARK'), ('${other}','OTHER');
      INSERT INTO shifts VALUES (40,'${staff}','MOOROOLBARK','2024-05-03T10:30:00+10','2024-05-03T17:00:00+10',30,'SCHEDULED',NULL);
    `);
    await db.exec(await sql("202609250010_canonical_attendance_storage.sql"));
    await db.exec(await sql("202609260014_attendance_review_rpc.sql"));
    await db.exec(await sql("202612010001_roster_staffing_manual_work.sql"));
    const count = async table => Number((await db.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
    const staffing = (...args) => db.query("SELECT wak_save_roster_staffing($1,$2,$3,$4,$5) AS id", args);
    const weekly = JSON.stringify(Array.from({ length: 7 }, () => ({ day: 0, night: null })));
    const saved = (await staffing(owner, "weekly", "2070-05-03", weekly, null)).rows[0].id;
    await assert.rejects(staffing(owner, "weekly", "2070-05-03", weekly, null), /STAFFING_CONFLICT/);
    await assert.rejects(staffing(owner, "weekly", "2024-05-03", weekly, null), /STAFFING_INVALID_DATE/);
    await assert.rejects(staffing(staff, "date", "2070-05-03", '{"day":2,"night":4}', null), /STAFFING_NOT_AUTHORIZED/);
    await assert.rejects(staffing(owner, "date", "2070-05-03", '{"day":-1,"night":null}', null), /STAFFING_INVALID_VALUES/);
    assert.ok(Number(saved) > 0);
    const exception = (await staffing(owner, "date", "2070-05-03", '{"day":2,"night":4}', null)).rows[0].id;
    await staffing(owner, "date", "2070-05-03", null, exception);
    assert.equal(await count("roster_staffing_changes"), 3);
    assert.equal((await db.query("SELECT weekly->0 AS monday FROM roster_staffing_changes WHERE kind='weekly'")).rows[0].monday.day, 0);

    const add = (start, end, shift = null, actor = owner, employee = staff) =>
      db.query("SELECT wak_save_manual_work($1,$2,$3,$4,$5,'Called in',24,NULL,NULL) AS id", [actor, employee, start, end, shift]);
    const approve = (id, v) =>
      db.query("SELECT wak_save_manual_work($1,NULL,NULL,NULL,NULL,NULL,NULL,$2,$3)", [owner, id, v]);
    const from = "2024-05-04T10:30:00+10", to = "2024-05-04T17:00:00+10";
    const id = (await add(from, to)).rows[0].id;
    assert.equal((await add(from, to)).rows[0].id, id);
    await assert.rejects(add(from, "2024-05-04T18:00:00+10"), /MANUAL_WORK_OVERLAP/);
    await assert.rejects(add(from, to, null, staff), /MANUAL_NOT_AUTHORIZED/);
    await assert.rejects(add(from, to, null, owner, other), /MANUAL_STAFF_NOT_IN_STORE/);
    let manual = (await db.query("SELECT * FROM wak_manual_work_records WHERE id=$1", [id])).rows[0];
    assert.equal(manual.status, "NEEDS_REVIEW");
    assert.equal(manual.payable_end_at, null);
    const beforeApproval = manual.version_id;
    await approve(id, beforeApproval);
    await assert.rejects(approve(id, beforeApproval), /MANUAL_VERSION_CONFLICT/);
    manual = (await db.query("SELECT * FROM wak_manual_work_records WHERE id=$1", [id])).rows[0];
    assert.equal(manual.status, "READY");
    assert.equal((manual.payable_end_at - manual.payable_start_at) / 3600000, 6.5);
    const workRecord = (await db.query("SELECT source_type,time_clock_id,created_by FROM work_periods WHERE id=$1", [id])).rows[0];
    assert.deepEqual(workRecord, { source_type: "MANUAL_NO_CLOCK", time_clock_id: null, created_by: owner });
    assert.equal(await count("time_clock"), 0);
    assert.equal(await count("shifts"), 1);

    const rosteredStart = "2024-05-03T10:30:00+10", rosteredEnd = "2024-05-03T17:00:00+10";
    await assert.rejects(add(rosteredStart, rosteredEnd), /MANUAL_ROSTER_OVERLAP/);
    const matched = (await add(rosteredStart, rosteredEnd, 40)).rows[0].id;
    const version = (await db.query("SELECT version_id FROM wak_manual_work_records WHERE id=$1", [matched])).rows[0].version_id;
    await approve(matched, version);
    manual = (await db.query("SELECT * FROM wak_manual_work_records WHERE id=$1", [matched])).rows[0];
    assert.equal((manual.payable_end_at - manual.payable_start_at) / 3600000, 6);

    const late = (await add("2024-05-05T10:30:00+10", "2024-05-05T17:00:00+10")).rows[0].id;
    const lateVersion = (await db.query("SELECT version_id FROM wak_manual_work_records WHERE id=$1", [late])).rows[0].version_id;
    await db.query("INSERT INTO time_clock VALUES (10,$1,'2024-05-05T11:00:00+10','2024-05-05T16:00:00+10',NULL,NULL)", [staff]);
    await assert.rejects(approve(late, lateVersion), /MANUAL_CLOCK_OVERLAP/);
    assert.equal(await count("time_clock"), 1);
    assert.equal(await count("shifts"), 1);

    await db.exec(`SET ROLE authenticated; SELECT set_config('fixture.actor','${staff}',false);`);
    assert.equal(await count("wak_manual_work_records"), 0);
    await assert.rejects(count("roster_staffing_changes"), /permission denied/);
    await assert.rejects(staffing(owner, "date", "2070-05-04", null, null), /permission denied/);
    await assert.rejects(add(from, to), /permission denied/);
    await db.exec(`SELECT set_config('fixture.actor','${owner}',false);`);
    assert.equal(await count("wak_manual_work_records"), 3);
    await db.exec("RESET ROLE");
    await db.exec(await readFile("supabase/tests/20261201_roster_clock_postflight.sql", "utf8"));
    await db.exec(await readFile("supabase/rollbacks/202612010001_roster_staffing_manual_work_pause_writes.sql", "utf8"));
    assert.equal(await count("wak_manual_work_records"), 3);
    assert.equal(await count("roster_staffing_changes"), 3);
    await db.exec("SET ROLE service_role");
    await assert.rejects(staffing(owner, "date", "2070-05-04", null, null), /permission denied/);
  } finally { await db.close(); }
});
