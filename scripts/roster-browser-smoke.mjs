// Run after building with NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:4273.
// All browser sessions, employee records, and writes are isolated fixtures.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
import { rosterShiftTimes } from "../lib/rosterCalendar.ts";

const app = "http://127.0.0.1:4272", backend = "http://127.0.0.1:4273";
const date = "2026-11-20", store = "MOOROOLBARK";
const siteIp = (await readFile("lib/server/storeAccess.ts", "utf8")).match(/ALLOWED_STORE_IPS\s*=\s*\["([\d.]+)"/)[1];
const actors = ["OWNER", "MANAGER", "STAFF"].map((role, n) => {
  const id = "00000000-0000-4000-8000-00000000000" + (n + 1);
  const token = "fixture-" + role.toLowerCase();
  const name = ["Alex (演示)", "Sam (演示)", "Jamie (演示)"][n];
  const user = { id, aud: "authenticated", role: "authenticated", user_metadata: {}, app_metadata: {} };
  return { id, token, user, role, full_name: name, preferred_name: name, is_active: true, single_login_token: token + "-session" };
});
const [alex, sam, jamie] = actors;
const rate = { weekday_rate: 24, saturday_rate: 28, sunday_rate: 30, holiday_rate: 40 };
function shift(id, staff, day, start, end, data = {}) {
  const times = rosterShiftTimes(day, start, end);
  return { store_id: store, id, staff_id: staff.id, shift_start: times.startISO, shift_end: times.endISO,
    shift_status: "SCHEDULED", parent_shift_id: null, break_minutes: 0, hourly_rate: 24, ...data };
}
const shifts = [
  shift(1, alex, date, "10:30", "21:00"),
  shift(2, sam, date, "17:00", "21:00", { break_minutes: 15 }),
  shift(3, jamie, date, "17:00", "18:00"),
  shift(4, jamie, date, "19:00", "21:00"),
];
const clocks = [{ id: 1, shift_id: 1, staff_id: alex.id, clock_in_at: shifts[0].shift_start, clock_out_at: shifts[0].shift_end }];
const writes = [];
let seq = 10, heldInsert = null, failParentOnce = false;
const fixture = createServer(async (req, res) => {
  const url = new URL(req.url, backend);
  const actor = actors.find(a => `Bearer ${a.token}` === req.headers.authorization);
  const table = url.pathname.split("/").at(-1);
  res.setHeader("Access-Control-Allow-Origin", app);
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, OPTIONS");
  const reply = (status, x) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(x));
  if (req.method === "OPTIONS") return res.writeHead(204).end();
  if (url.pathname === "/auth/v1/user") return actor ? reply(200, actor.user) : reply(401, {});
  if (!url.pathname.startsWith("/rest/v1/")) return reply(404, {});
  const filter = (row) => [...url.searchParams].every(([key, val]) => {
    if (["select", "order", "limit", "offset"].includes(key)) return true;
    const dot = val.indexOf(".");
    const op = val.slice(0, dot), operand = val.slice(dot + 1);
    const field = row[key];
    if (op === "eq") return key.includes("_at") || /shift_(start|end)/.test(key) ?
      Date.parse(field) === Date.parse(operand) : String(field) === operand;
    if (op === "in") return operand.slice(1, -1).split(",").includes(String(field));
    if (op === "is") return field == null;
    if (["lt", "gt", "gte", "lte"].includes(op)) {
      const a = Date.parse(field), b = Date.parse(operand);
      return op === "lt" ? a < b : op === "lte" ? a <= b : op === "gt" ? a > b : a >= b;
    }
    return true;
  });
  if (req.method === "POST" || req.method === "PATCH") {
    if (!actor || actor.role === "STAFF" || table !== "shifts") return reply(403, {});
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (req.method === "POST") {
      const hold = heldInsert;
      if (hold) { heldInsert = null; await hold.promise; }
      shifts.push({ id: seq++, parent_shift_id: null, ...body });
      writes.push({ table, method: req.method, body });
      return res.writeHead(201).end();
    }
    if (body.shift_status === "COVERED" && failParentOnce) {
      failParentOnce = false;
      return reply(503, { message: "fixture failure" });
    }
    const selected = shifts.filter(filter);
    selected.forEach(row => Object.assign(row, body));
    writes.push({ table, method: req.method, body });
    return reply(200, req.headers.accept?.includes("vnd.pgrst.object") ? selected[0] : selected);
  }
  let list = table === "profiles" ? actors
    : table === "staff_pay_rates" ? actors.map(actor => ({ staff_id: actor.id, store_id: store, ...rate }))
    : table === "shifts" ? shifts : table === "time_clock" ? clocks
    : table === "shift_costs" ? shifts.map(s => ({
      ...s, shift_id: s.id, hours_worked: 4, applied_rate: s.hourly_rate, estimated_wage: 4 * s.hourly_rate,
    })) : [];
  list = list.filter(filter);
  return reply(200, req.headers.accept?.includes("vnd.pgrst.object") ? list[0] ?? null : list);
});
fixture.listen(4273, "127.0.0.1");
await once(fixture, "listening");
const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", "4272"], {
  stdio: "inherit", env: { ...process.env, NEXT_PUBLIC_SUPABASE_URL: backend,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "fixture-only-anon", SUPABASE_SERVICE_ROLE_KEY: "fixture-only-server" },
});
let browser;
const errors = [];
const out = process.env.WAK_ROSTER_SCREENSHOTS;
try {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(app + "/manager/roster-week")).ok) break; } catch { /* waiting */ }
    if (i === 59) throw new Error("Built local app did not start");
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  browser = await chromium.launch({ channel: "msedge", headless: true });
  async function pageFor(actor, width, route) {
    const context = await browser.newContext({ viewport: { width, height: 880 }, hasTouch: width < 500, isMobile: width < 500,
      locale: "zh-CN", timezoneId: "Pacific/Honolulu" }); // Verify Melbourne rather than host/browser dates.
    await context.addInitScript(({ token, user, single_login_token }) => {
      localStorage.setItem("sb-127-auth-token", JSON.stringify({ access_token: token, refresh_token: token + "-refresh",
        token_type: "bearer", expires_at: Math.floor(Date.now() / 1000) + 30 * 86400, expires_in: 30 * 86400, user }));
      localStorage.setItem("wak_single_login_token", single_login_token);
    }, actor);
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(app + route);
    return page;
  }
  const button = (scope, name) => scope.getByRole("button", { name, exact: true });
  const picker = page => page.getByLabel("选择日期", { exact: true });
  const coverage = scope => scope.getByLabel("排班覆盖", { exact: true }).first();
  if (out) await mkdir(out, { recursive: true });
  const shot = async (page, name) => {
    if (out) await page.screenshot({ path: path.join(out, name + ".png"), fullPage: false, animations: "disabled" });
  };

  const mobile = await pageFor(alex, 390, "/manager/roster-week");
  await picker(mobile).fill(date);
  const day = mobile.getByRole("region", { name: "日排班" });
  await coverage(day).getByText("18:00–19:00 缺 1 人").waitFor();
  assert.equal(await mobile.getByRole("table").count(), 0);
  assert(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.equal(await day.getByText("10:30–21:00", { exact: true }).count(), 1);
  await shot(mobile, "01-roster-mobile");
  await button(mobile, "下一天").click();
  assert.equal(await picker(mobile).inputValue(), "2026-11-21");
  await button(mobile, "上一周").click();
  assert.equal(await picker(mobile).inputValue(), "2026-11-14");
  await button(mobile, "下一周").click();
  await button(mobile, "上一天").click();
  assert.equal(await picker(mobile).inputValue(), date);
  assert.equal(writes.length, 0, "Viewing next week must not copy any shifts");
  await day.getByText("调整当日需求", { exact: true }).click();
  await day.getByRole("spinbutton", { name: "Night" }).fill("4");
  await button(day, "保存需求").click();
  await coverage(day).getByText("Night 2–3/4 · 缺 2 人").waitFor();
  await mobile.reload();
  await picker(mobile).fill(date);
  await coverage(day).getByText("Night 2–3/4 · 缺 2 人").waitFor();

  await day.locator("summary").getByText("⋯").first().click();
  await button(day, "编辑").first().click();
  const editor = mobile.getByRole("dialog", { name: "班次及可用时间" });
  await editor.getByLabel("编辑结束时间").fill("20:45");
  mobile.once("dialog", dialog => dialog.dismiss());
  await button(editor, "关闭编辑").click();
  assert.equal(await editor.getByLabel("编辑结束时间").inputValue(), "20:45");
  await button(editor, "保存修改").click();
  await day.getByText("10:30–20:45", { exact: true }).waitFor();

  await button(mobile, "下一天").click();
  await button(day, "＋ 添加班次").click();
  const create = mobile.getByRole("dialog", { name: "添加班次" });
  await create.getByLabel("员工", { exact: true }).selectOption(alex.id);
  await create.getByRole("button", { name: /Full day/ }).click();
  await create.getByText(/11月21日星期六.*10:30–21:00/).waitFor();
  await shot(mobile, "02-roster-create-mobile");
  let unlock;
  heldInsert = { promise: new Promise(resolve => { unlock = resolve; }) };
  const saveResponse = mobile.waitForResponse(r => r.url().endsWith("/api/manager/roster-shifts") && r.request().method() === "POST");
  await button(create, "确认创建").evaluate(b => { b.click(); b.click(); });
  await button(create, "保存中…").waitFor();
  assert.equal(await button(create, "保存中…").isEnabled(), false);
  unlock();
  assert.equal((await saveResponse).status(), 201);
  await day.getByText("10:30–21:00", { exact: true }).waitFor();
  assert.equal(shifts.filter(row => row.shift_start === rosterShiftTimes("2026-11-21", "10:30", "21:00").startISO).length, 1);

  const clock = await pageFor(alex, 390, "/manager/clock-adjustment?date=" + date);
  await coverage(clock).getByText("Day 1/1 · 足够").waitFor();
  await shot(clock, "03-clock-date-mobile");
  await clock.getByLabel("员工筛选").selectOption(alex.id);
  await clock.locator('input[type="datetime-local"]').first().fill("2026-11-20T10:39");
  clock.once("dialog", dialog => dialog.dismiss());
  await button(clock, "下一周").click();
  assert.equal(await picker(clock).inputValue(), date);
  assert.equal(await clock.locator('input[type="datetime-local"]').first().inputValue(), "2026-11-20T10:39");
  clock.once("dialog", dialog => dialog.accept());
  await button(clock, "下一周").click();
  await coverage(clock).getByText("Day 0/1 · 缺 1 人").waitFor();
  assert.equal(await picker(clock).inputValue(), "2026-11-27");
  assert.equal(await clock.getByLabel("员工筛选").inputValue(), alex.id);
  await button(clock, "＋ 添加班次").click();
  const clockCreate = clock.getByRole("dialog", { name: "添加班次" });
  await clockCreate.getByRole("button", { name: /Night/ }).click();
  await clockCreate.getByText(/11月27日星期五.*17:00–21:00/).waitFor();
  await button(clockCreate, "确认创建").click();
  await clock.getByText("班次已创建。", { exact: true }).waitFor();

  const desktop = await pageFor(alex, 1450, "/manager/roster-week");
  await picker(desktop).fill(date);
  const friday = desktop.locator("th").filter({ hasText: "Fri" }).first();
  await friday.getByText("Day 1/1 · 足够").waitFor();
  await shot(desktop, "04-roster-desktop");
  await button(friday, "＋ 添加班次").click();
  await desktop.getByRole("dialog", { name: "添加班次" }).getByText(/11月20日星期五/).waitFor();
  await button(desktop, "关闭").click();
  await button(desktop, "切换到日视图").click();
  await desktop.getByRole("region", { name: "日排班" }).waitFor();

  async function api(actor, values, onsite = false) {
    return fetch(app + "/api/manager/roster-shifts", { method: "POST", headers: {
      "Content-Type": "application/json", ...(actor ? { Authorization: `Bearer ${actor.token}` } : {}),
      ...(onsite ? { "x-forwarded-for": siteIp } : {}),
    }, body: JSON.stringify(values) });
  }
  const night = { date: "2026-11-27", staffId: alex.id, start: "17:00", end: "21:00", source: "clock" };
  assert.equal((await api(null, night)).status, 401);
  assert.equal((await api(jamie, night, true)).status, 403);
  assert.equal((await api(sam, night)).status, 403);
  assert.equal((await api(sam, night, true)).status, 200);
  const retry = await api(alex, night);
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).duplicate, true);
  assert.equal((await api(alex, { ...night, start: "18:00" })).status, 409);
  assert.equal((await api(alex, { ...night, start: "10:30", end: "17:00" })).status, 201);
  const cover = { date: "2026-11-27", staffId: jamie.id, start: "18:00", end: "19:00", source: "clock",
    coverShiftId: shifts.find(row => row.shift_start === rosterShiftTimes("2026-11-27", "17:00", "21:00").startISO).id };
  failParentOnce = true;
  assert.equal((await api(alex, cover)).status, 409);
  assert.equal((await api(alex, cover)).status, 200);
  assert.equal(shifts.filter(row => row.parent_shift_id === cover.coverShiftId).length, 1);
  assert.equal(shifts.find(row => row.id === cover.coverShiftId).shift_status, "COVERED");
  assert.ok(writes.every(write => write.table === "shifts"));
  assert.ok(writes.filter(write => write.method === "PATCH").every(write => !Object.hasOwn(write.body, "break_minutes")));
  assert.equal(clocks.length, 1);
  assert.deepEqual(errors, []);
  console.log("Roster browser smoke passed: mobile, desktop, date navigation, drafts, create/edit, roles, overlap, cover retry, no clock writes.");
} finally {
  await browser?.close();
  server.kill();
  await new Promise(resolve => fixture.close(resolve));
}
