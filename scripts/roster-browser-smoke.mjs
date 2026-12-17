// Run after building with NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:4273.
// All browser sessions, employee records, and writes are isolated fixtures.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
import { clockDates, melbourneDate, rosterDateLabel, rosterShiftTimes } from "../lib/rosterCalendar.ts";

const app = "http://127.0.0.1:4272", backend = "http://127.0.0.1:4273";
const date = "2026-11-20", store = "MOOROOLBARK";
const siteIp = (await readFile("lib/server/storeAccess.ts", "utf8")).match(/ALLOWED_STORE_IPS\s*=\s*\["([\d.]+)"/)[1];
const actors = ["OWNER", "MANAGER", "STAFF"].map((role, n) => {
  const id = "00000000-0000-4000-8000-00000000000" + (n + 1);
  const token = "fixture-" + role.toLowerCase();
  const name = ["Alex (demo)", "Sam (demo)", "Jamie (demo)"][n];
  const user = { id, aud: "authenticated", role: "authenticated", user_metadata: {}, app_metadata: {} };
  return { id, token, user, role, full_name: name, preferred_name: name, is_active: true, single_login_token: token + "-session" };
});
const [alex, sam, jamie] = actors;
const rate = { weekday_rate: 24, saturday_rate: 28, sunday_rate: 30, holiday_rate: 40 };
let ratesUpdatedAt = "2026-01-02T01:30:00Z";
function shift(id, staff, day, start, end, data = {}) {
  const times = rosterShiftTimes(day, start, end);
  return { store_id: store, id, staff_id: staff.id, shift_start: times.startISO, shift_end: times.endISO,
    shift_status: "SCHEDULED", parent_shift_id: null, break_minutes: 0, hourly_rate: 24, ...data };
}
const shifts = [
  shift(1, alex, date, "10:30", "17:00"),
  shift(2, sam, date, "17:00", "21:00", { break_minutes: 15 }),
  shift(3, jamie, date, "17:00", "18:00"),
  shift(4, jamie, date, "19:00", "21:00"),
];
const raw2 = rosterShiftTimes("2026-11-25", "17:00", "21:00");
const clocks = [
  { id: 1, shift_id: 1, staff_id: alex.id, clock_in_at: shifts[0].shift_start, clock_out_at: shifts[0].shift_end, adjusted_at: null },
  { id: 2, shift_id: null, staff_id: sam.id, clock_in_at: raw2.startISO, clock_out_at: raw2.endISO, adjusted_at: null },
];
const unavailable = [{ id: 88, store_id: store, staff_id: jamie.id, reason: "Appointment (demo)",
  start_at: rosterShiftTimes(date, "10:30", "15:00").startISO, end_at: rosterShiftTimes(date, "10:30", "15:00").endISO }];
const recurringUnavailable = [];
const unavailableWithoutRateIds = new Set();
const history = [];
const staffingRows = [];
const manualRows = [];
const writes = [];
let failRosterApprovalOnce = false;
let seq = 10;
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
  const matches = (row, key, val) => {
    const dot = val.indexOf(".");
    const op = val.slice(0, dot), operand = val.slice(dot + 1);
    const field = row[key];
    if (op === "not") return operand === "is.null" ? field != null : true;
    if (op === "eq") return key.includes("_at") || /shift_(start|end)/.test(key) ?
      Date.parse(field) === Date.parse(operand) : String(field) === operand;
    if (op === "in") return operand.slice(1, -1).split(",").includes(String(field));
    if (op === "is") return field == null;
    if (["lt", "gt", "gte", "lte"].includes(op)) {
      const a = Date.parse(field), b = Date.parse(operand);
      return op === "lt" ? a < b : op === "lte" ? a <= b : op === "gt" ? a > b : a >= b;
    }
    return true;
  };
  const expression = (row, expr) => {
    const group = expr.match(/^(and|or)\((.*)\)$/);
    if (group) {
      const parts = [];
      let depth = 0, start = 0;
      for (let i = 0; i < group[2].length; i++) {
        const char = group[2][i];
        if (char === "(") depth++;
        if (char === ")") depth--;
        if (char === "," && depth === 0) {
          parts.push(group[2].slice(start, i));
          start = i + 1;
        }
      }
      parts.push(group[2].slice(start));
      return group[1] === "and" ? parts.every(part => expression(row, part)) : parts.some(part => expression(row, part));
    }
    const dot = expr.indexOf(".");
    return dot > 0 && matches(row, expr.slice(0, dot), expr.slice(dot + 1));
  };
  const filter = row => [...url.searchParams].every(([key, val]) =>
    ["select", "order", "limit", "offset"].includes(key) ||
    (key === "or" ? expression(row, `or${val}`) : matches(row, key, val)));
  if (req.method === "POST" || req.method === "PATCH") {
    const server = req.headers.authorization === "Bearer fixture-only-server";
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (table === "wak_save_roster_staffing" && server) {
      const { p_actor, p_kind, p_date, p_values, p_expected } = body;
      const prior = staffingRows.find(row => row.kind === p_kind && row.effective_date === p_date)?.id ?? null;
      if (prior !== p_expected) return reply(409, { message: "STAFFING_CONFLICT" });
      const row = { id: seq++, store_id: store, kind: p_kind, effective_date: p_date, weekly: p_kind === "weekly" ? p_values : null,
        override: p_kind === "date" ? p_values : null, changed_at: new Date().toISOString(),
        profiles: { full_name: actors.find(person => person.id === p_actor)?.full_name } };
      staffingRows.unshift(row);
      return reply(200, row.id);
    }
    if (table === "wak_save_manual_work" && server) {
      if (body.p_id) {
        const row = manualRows.find(record => record.id === body.p_id);
        if (!row || row.version_id !== body.p_version) return reply(409, { message: "MANUAL_VERSION_CONFLICT" });
        if (failRosterApprovalOnce && row.matched_shift_id != null) {
          failRosterApprovalOnce = false;
          return reply(500, { message: "Fixture interrupted approval" });
        }
        const plan = shifts.find(s => s.id === row.matched_shift_id);
        const payableEnd = new Date(Date.parse(row.actual_end_at) - (plan?.break_minutes ?? 0) * 60000).toISOString();
        Object.assign(row, { status: "READY", payable_start_at: row.actual_start_at, payable_end_at: payableEnd,
          reviewed_at: new Date().toISOString(), reviewed_by: body.p_actor, version_id: seq++ });
        return reply(200, row.id);
      }
      if (body.p_shift && clocks.some(clock => clock.staff_id === body.p_staff &&
        Date.parse(clock.clock_in_at) < Date.parse(body.p_end) &&
        (!clock.clock_out_at || Date.parse(clock.clock_out_at) > Date.parse(body.p_start)))) {
        return reply(409, { message: "MANUAL_CLOCK_OVERLAP" });
      }
      const prior = manualRows.find(row => row.staff_id === body.p_staff && row.actual_start_at === body.p_start &&
        row.actual_end_at === body.p_end && row.matched_shift_id === body.p_shift);
      if (prior) return reply(200, prior.id);
      const row = { id: seq++, version_id: seq++, store_id: store, staff_id: body.p_staff, status: "NEEDS_REVIEW",
        reason_note: body.p_note, created_at: new Date().toISOString(), created_by: body.p_actor,
        actual_start_at: body.p_start, actual_end_at: body.p_end, manual_hourly_rate: body.p_rate, matched_shift_id: body.p_shift };
      manualRows.push(row);
      return reply(200, row.id);
    }
    const collection = table === "shifts" ? shifts : table === "staff_unavailability" ? unavailable
      : table === "staff_unavailability_recurring" ? recurringUnavailable : null;
    if (!collection || (!server && (!actor || actor.role === "STAFF"))) return reply(403, {});
    if (req.method === "POST") {
      collection.push({ id: seq++, parent_shift_id: null, ...body });
      writes.push({ table, method: req.method, body });
      return res.writeHead(201).end();
    }
    const selected = collection.filter(filter);
    selected.forEach(row => Object.assign(row, body));
    writes.push({ table, method: req.method, body });
    return reply(200, req.headers.accept?.includes("vnd.pgrst.object") ? selected[0] : selected);
  }
  let list = table === "profiles" ? actors
    : table === "staff_pay_rates" ? actors.filter(actor => !unavailableWithoutRateIds.has(actor.id))
      .map(actor => ({ staff_id: actor.id, store_id: store, ...rate, updated_at: ratesUpdatedAt }))
    : table === "shifts" ? shifts : table === "time_clock" ? clocks
    : table === "staff_unavailability" ? unavailable : table === "staff_unavailability_recurring" ? recurringUnavailable
    : table === "work_periods" ? history
    : table === "roster_staffing_changes" ? staffingRows : table === "wak_manual_work_records" ? manualRows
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
  const picker = page => page.getByLabel("Choose Date", { exact: true });
  const coverage = scope => scope.getByLabel("Staffing coverage", { exact: true }).first();
  if (out) await mkdir(out, { recursive: true });
  const shot = async (page, name) => {
    if (out) await page.screenshot({ path: path.join(out, name + ".png"), fullPage: false, animations: "disabled" });
  };

  const mobile = await pageFor(alex, 390, "/manager/roster-week?date=" + date);
  const dayView = mobile.getByRole("region", { name: "Daily Roster" });
  await coverage(dayView).getByText("Day 1/1 · Covered", { exact: true }).waitFor();
  await dayView.getByLabel("Daily payroll", { exact: true }).waitFor();
  assert.equal(await mobile.getByRole("table").count(), 0);
  assert(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const editor = mobile.getByRole("dialog", { name: "Manage Roster" });
  const openAlexEditor = async () => {
    const actions = dayView.locator('summary[aria-label="Shift actions: Alex (demo)"]');
    if (!await actions.evaluate(node => node.parentElement.open)) await actions.click();
    await button(dayView, "Edit").click();
  };
  await openAlexEditor();
  assert.equal(await editor.locator("button").filter({ hasText: /^Day/ }).first().getAttribute("aria-pressed"), "true");
  await editor.getByRole("button", { name: /Night/ }).click();
  await button(editor, "Save Shift").click();
  await editor.waitFor({ state: "hidden" });
  await dayView.locator("li").filter({ has: mobile.locator('summary[aria-label="Shift actions: Alex (demo)"]') })
    .getByText("17:00–21:00", { exact: true }).waitFor();
  assert.equal(shifts.find(row => row.id === 1).shift_start, rosterShiftTimes(date, "17:00", "21:00").startISO);
  await openAlexEditor();
  assert.equal(await editor.locator("button").filter({ hasText: /^Night/ }).first().getAttribute("aria-pressed"), "true");
  await editor.locator("button").filter({ hasText: /^Day/ }).first().click();
  await button(editor, "Save Shift").click();
  await dayView.getByText("10:30–17:00", { exact: true }).waitFor();
  await openAlexEditor();
  await editor.getByRole("button", { name: /Full day/ }).click();
  await shot(mobile, "02-mobile-edit-shift");
  await button(editor, "Save Shift").click();
  await dayView.getByText("10:30–21:00", { exact: true }).waitFor();
  assert.equal(shifts.find(row => row.id === 1).shift_end, rosterShiftTimes(date, "10:30", "21:00").endISO);
  assert.equal(shifts.length, 4);
  await coverage(dayView).getByText("Night 2–3/3 · Short 1", { exact: true }).click();
  await coverage(dayView).getByText("18:00–19:00 · Short 1", { exact: true }).waitFor();
  await shot(mobile, "01-mobile-roster");
  await dayView.getByText("Jamie (demo) · Unavailable 10:30–15:00", { exact: true }).waitFor();
  await button(dayView, "Edit Unavailability").click();
  assert.ok(await editor.getByRole("radio", { name: "Specific times" }).isChecked());
  await shot(mobile, "03-mobile-unavailability");
  await editor.getByRole("radio", { name: "All day" }).check();
  assert.equal(await editor.getByLabel("Unavailable From").count(), 0);
  await editor.getByText("Overlaps an existing roster shift.", { exact: true }).waitFor();
  await button(editor, "Save Despite Conflict").click();
  await dayView.getByText("Jamie (demo) · All day unavailable", { exact: true }).waitFor();
  assert.equal(shifts.length, 4);
  await mobile.getByText("More", { exact: true }).click();
  await mobile.getByText("Staffing Requirements", { exact: true }).click();
  await mobile.getByLabel("Override Day", { exact: true }).fill("0");
  await button(mobile, "Save Date Override").click();
  await coverage(dayView).getByText("Day 1/0 · Over by 1", { exact: true }).waitFor();
  const another = await pageFor(alex, 390, "/manager/roster-week?date=" + date);
  await another.getByRole("region", { name: "Daily Roster" }).getByText("Day 1/0 · Over by 1", { exact: true }).waitFor();
  await shot(mobile, "04-mobile-staffing");
  mobile.once("dialog", dialog => dialog.accept());
  await button(mobile, "Use Weekly Rule").click();
  await coverage(dayView).getByText("Day 1/1 · Covered", { exact: true }).waitFor();
  await mobile.getByLabel("Effective from", { exact: true }).fill("2070-01-01");
  await mobile.getByLabel("Friday Night", { exact: true }).fill("6");
  await button(mobile, "Save Weekly Rule").click();
  await mobile.getByText("Staffing requirements saved.", { exact: true }).waitFor();
  await coverage(dayView).getByText("Night 2–3/3 · Short 1", { exact: true }).waitFor();
  await button(mobile, "Week").click();
  await button(mobile, "Next Week").click();
  const mobileWeek = mobile.getByRole("region", { name: "Weekly Roster" });
  await mobileWeek.waitFor();
  await mobileWeek.getByLabel("Daily payroll", { exact: true }).last().waitFor();
  assert.equal(await mobileWeek.getByLabel("Daily payroll", { exact: true }).count(), 7);
  assert(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.equal(shifts.length, 4);

  const desktop = await pageFor(alex, 1440, "/manager/roster-week?date=" + date);
  const board = desktop.getByRole("table");
  await board.getByText("Day 1/1 · Covered", { exact: true }).waitFor();
  await board.getByLabel("Staff weekly total", { exact: true }).first().waitFor();
  assert.equal(await board.getByRole("button", { name: "Availability", exact: true }).count(), 0);
  assert.equal(await board.locator("summary").filter({ hasText: /^Summary$/ }).count(), 0);
  assert.equal(await board.getByLabel("Daily payroll", { exact: true }).count(), 7);
  const unavailability = board.getByRole("button", { name: /Unavailability: Jamie/ });
  await unavailability.getByText("All day unavailable", { exact: true }).waitFor();
  assert.equal(await board.getByRole("button", { name: /^Unavailability:/ }).count(), 1);
  await unavailability.click();
  const desktopEditor = desktop.getByRole("dialog", { name: "Manage Roster" });
  await desktopEditor.getByText("All day unavailable", { exact: true }).waitFor();
  await desktopEditor.getByRole("button", { name: "Close Editor", exact: true }).click();
  const weeklyPayroll = desktop.getByRole("region", { name: "Weekly payroll overview" });
  await weeklyPayroll.getByText(/actual payroll/i).filter({ visible: true }).first().waitFor();
  assert.equal(await weeklyPayroll.locator("details").evaluate(el => el.open), false);
  await weeklyPayroll.getByText("Sales & labour details", { exact: true }).click();
  assert.equal(await weeklyPayroll.getByRole("list", { name: "Daily payroll and sales" }).getByRole("listitem").count(), 7);
  await weeklyPayroll.getByText("Sales & labour details", { exact: true }).click();
  await button(desktop, "Add Unavailability").click();
  await desktopEditor.getByLabel("Unavailable date", { exact: true }).fill("2026-11-21");
  await desktopEditor.getByText(/Saturday 21 November 2026/).first().waitFor();
  desktop.once("dialog", dialog => dialog.accept());
  await desktopEditor.getByRole("button", { name: "Close Editor", exact: true }).click();
  await shot(desktop, "05-desktop-roster");

  const clock = await pageFor(alex, 390, "/manager/clock-adjustment?date=" + date);
  const summary = clock.getByRole("region", { name: "Summary" });
  await clock.getByRole("heading", { name: "Clock Adjustment" }).waitFor();
  await summary.waitFor();
  assert.equal(await summary.locator("details").evaluate(el => el.open), false);
  const counts = pattern => summary.getByText(pattern).waitFor({ state: "attached" });
  assert.equal(await button(clock, "Add Shift").count(), 0);
  await counts(/1 clock record · 0 manual records/);
  await button(clock, "Payroll Week").click();
  await counts(/2 clock records · 0 manual records/);
  await clock.getByText(/Thursday.*19 November 2026.*Wednesday.*25 November 2026/).waitFor();
  await shot(clock, "09-mobile-clock-week");
  await button(clock, "Previous Week").click();
  await counts(/0 clock records · 0 manual records/);
  await button(clock, "Next Week").click();
  await counts(/2 clock records · 0 manual records/);
  await button(clock, "Custom Range").click();
  await clock.getByLabel("Start Date").fill("2026-11-20");
  await clock.getByLabel("End Date").fill("2026-11-25");
  await counts(/2 clock records · 0 manual records/);
  await clock.getByLabel("Employee Filter").selectOption(jamie.id);
  await counts(/0 clock records · 0 manual records/);
  await button(clock, "Add Work Record").click();
  const work = clock.getByRole("dialog", { name: "Add Work Record" });
  assert.equal(await work.getByLabel("Work date (Melbourne)").inputValue(), date);
  await work.getByLabel("Work date (Melbourne)").fill("2026-11-25");
  await work.getByRole("button", { name: /Night/ }).click();
  await work.getByLabel("Reason").fill("Called in with no roster or device clock (demo).");
  await shot(clock, "07-mobile-manual-work");
  await button(work, "Save for Review").click();
  await clock.getByText("Needs review · not included in payroll", { exact: true }).waitFor();
  assert.equal(manualRows.length, 1);
  assert.equal(await summary.getByText("0.00h", { exact: true }).count(), 1);
  await summary.getByText("Payroll estimate", { exact: true }).click();
  clock.once("dialog", dialog => dialog.accept());
  await button(clock, "Approve Work Record").click();
  await summary.getByText("4.00h", { exact: true }).waitFor();
  await summary.getByText("$96.00", { exact: true }).waitFor();
  await shot(clock, "06-mobile-clock");
  assert.equal(clocks.length, 2);
  assert.equal(shifts.length, 4);
  const clockDesktop = await pageFor(alex, 1366, "/manager/clock-adjustment?date=2026-11-25");
  await clockDesktop.getByText("Approved · 4.00h", { exact: true }).waitFor();
  await shot(clockDesktop, "08-desktop-clock");
  await clockDesktop.getByRole("link", { name: "Owner payroll review" }).click();
  const staffPayroll = clockDesktop;
  await staffPayroll.getByText("$192.00", { exact: true }).waitFor();
  const review = staffPayroll.getByRole("region", { name: "Attendance exceptions" });
  const samClock = review.getByText(`Sam (demo) · ${rosterDateLabel("2026-11-25")}`, { exact: true });
  await samClock.waitFor();
  assert.equal(await review.getByText(/Jamie/).count(), 0);
  const beforeReview = JSON.stringify([shifts, clocks, manualRows, writes]);
  await review.getByText("No matching roster", { exact: true }).waitFor();
  await review.getByText(/4.00h included before any unpaid break/).waitFor();
  assert.equal(await review.getByRole("button").count(), 0);
  await staffPayroll.reload();
  await staffPayroll.getByText("$192.00", { exact: true }).waitFor();
  const reopened = await pageFor(alex, 390, "/owner/staff-summary?from=2026-11-25&to=2026-11-25");
  await reopened.getByText("$192.00", { exact: true }).waitFor();
  ratesUpdatedAt = "2026-12-03T01:00:00Z";
  await staffPayroll.reload();
  await review.getByText("Historical rate could not be verified.", { exact: true }).waitFor();
  await review.getByText(/4.00h included before any unpaid break · Pay pending/).waitFor();
  await staffPayroll.getByText("Known pay · some amounts pending", { exact: true }).waitFor();
  await staffPayroll.getByText(/^8.00h recorded work/).waitFor();
  const regularDay = await pageFor(alex, 1366, "/owner/staff-summary?from=2026-11-20&to=2026-11-20");
  const notices = regularDay.getByRole("region", { name: "Attendance exceptions" });
  await notices.getByText("Clock-out 240 min early", { exact: true }).waitFor();
  await notices.getByText("Rostered — no clock", { exact: true }).first().waitFor();
  await regularDay.getByText(/roster estimate only · Attendance not verified/).first().waitFor();
  await staffPayroll.getByLabel("Staff", { exact: true }).selectOption(sam.id);
  await button(staffPayroll, "Previous Payroll Week").click();
  await staffPayroll.getByText(`${rosterDateLabel("2026-11-12")} – ${rosterDateLabel("2026-11-18")} · Melbourne`, { exact: true }).waitFor();
  await button(staffPayroll, "Next Payroll Week").click();
  await staffPayroll.getByText(`${rosterDateLabel("2026-11-19")} – ${rosterDateLabel("2026-11-25")} · Melbourne`, { exact: true }).waitFor();
  await samClock.waitFor();
  assert.equal(await staffPayroll.getByLabel("Staff", { exact: true }).inputValue(), sam.id);
  const current = clockDates(melbourneDate(), "week");
  await button(staffPayroll, "This Payroll Week").click();
  await staffPayroll.getByText(`${rosterDateLabel(current.start)} – ${rosterDateLabel(current.end)} · Melbourne`, { exact: true }).waitFor();
  await staffPayroll.getByText("Custom dates", { exact: true }).click();
  await staffPayroll.getByLabel("From", { exact: true }).fill("2026-11-25");
  await staffPayroll.getByLabel("To (inclusive)", { exact: true }).fill("2026-11-25");
  await button(staffPayroll, "Apply").click();
  await samClock.waitFor();
  ratesUpdatedAt = "2026-01-02T01:30:00Z";
  assert.equal(JSON.stringify([shifts, clocks, manualRows, writes]), beforeReview);

  async function api(actor, url, values, method = "POST") {
    return fetch(app + "/api/manager/" + url, { method, headers: {
      "Content-Type": "application/json", ...(actor ? { Authorization: `Bearer ${actor.token}` } : {}),
      ...(actor?.role === "STAFF" ? { "x-forwarded-for": siteIp } : {}),
    }, body: JSON.stringify(values) });
  }
  const night = { date: "2026-11-21", staffId: alex.id, start: "17:00", end: "21:00" };
  assert.equal((await api(null, "manual-work", {})).status, 401);
  assert.equal((await api(jamie, "manual-work", {})).status, 403);
  assert.equal((await api(jamie, "roster-shifts", night)).status, 403);
  const block = rosterShiftTimes(night.date, "10:30", "17:00");
  unavailable.push({ id: 90, store_id: store, staff_id: alex.id, reason: null, start_at: block.startISO, end_at: block.endISO });
  const boundarySafe = await api(alex, "roster-shifts", night);
  assert.equal(boundarySafe.status, 201);
  const retry = await api(alex, "roster-shifts", night);
  assert.equal((await retry.json()).duplicate, true);
  const workDay = { ...night, start: "10:30", end: "17:00" };
  const warning = await api(alex, "roster-shifts", workDay);
  assert.equal(warning.status, 409);
  const proof = await warning.json();
  assert.equal(proof.code, "UNAVAILABLE");
  assert.match(proof.details[0], /10:30–17:00/);
  assert.equal((await api(alex, "roster-shifts", { ...workDay, confirmation: proof.signature })).status, 201);
  const first = shifts.find(row => row.id === 1);
  history.push({ id: 1, matched_shift_id: first.id, status: "READY" });
  assert.match(await (await api(alex, "roster-shifts", { ...workDay, date, shiftId: first.id, expected: first }, "PATCH")).text(), /reviewed attendance/);
  const cover = { date: night.date, staffId: sam.id, start: "18:00", end: "19:00",
    coverShiftId: shifts.find(row => row.shift_start === rosterShiftTimes(night.date, "17:00", "21:00").startISO).id };
  assert.equal((await api(alex, "roster-shifts", cover)).status, 201);
  assert.equal((await api(alex, "roster-shifts", cover)).status, 200);
  assert.equal(shifts.filter(row => row.parent_shift_id === cover.coverShiftId).length, 1);
  const child = shifts.find(row => row.parent_shift_id === cover.coverShiftId);
  assert.match(await (await api(alex, "roster-shifts", { ...cover, coverShiftId: undefined,
    shiftId: child.id, expected: child, end: "19:30" }, "PATCH")).text(), /cover relationship/);
  assert.ok(!writes.some(write => write.table === "time_clock"));

  // Two missing clocks can be approved from one mobile confirmation; the displayed roster
  // break survives in payable time and approved rows never create a new clock or shift.
  const reviewPage = await pageFor(alex, 375, "/manager/clock-adjustment?date=" + date);
  const needs = reviewPage.getByRole("region", { name: "Needs attention" });
  await needs.getByRole("checkbox").first().waitFor();
  assert(await reviewPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const rosterBefore = JSON.stringify(shifts), clocksBefore = JSON.stringify(clocks);
  await needs.getByRole("checkbox", { name: /Sam \(demo\)/ }).check();
  await needs.getByRole("checkbox", { name: /Jamie \(demo\).*17:00/ }).check();
  await shot(reviewPage, "10-mobile-confirm-roster");
  reviewPage.once("dialog", dialog => dialog.dismiss());
  await button(needs, "Confirm 2 as rostered").click();
  assert.equal(manualRows.length, 1);
  reviewPage.once("dialog", dialog => dialog.accept());
  await button(needs, "Confirm 2 as rostered").click();
  await reviewPage.getByText("2 shifts confirmed as worked.", { exact: true }).waitFor();
  await reviewPage.getByText("Approved · 3.75h", { exact: true }).waitFor();
  assert.equal(manualRows.filter(r => [2, 3].includes(r.matched_shift_id) && r.status === "READY").length, 2);
  assert.equal(JSON.stringify(shifts), rosterBefore);
  assert.equal(JSON.stringify(clocks), clocksBefore);
  assert.equal(await needs.getByRole("checkbox", { name: /Sam \(demo\)/ }).count(), 0);
  const selected = ({ id, staff_id, shift_start, shift_end, break_minutes, hourly_rate }) =>
    ({ id, staff_id, shift_start, shift_end, break_minutes, hourly_rate });
  const selected2 = selected(shifts.find(row => row.id === 2));
  const retryAttendance = await api(alex, "manual-work", { action: "confirm_roster", shifts: [selected2] });
  assert.equal((await retryAttendance.json()).results[0].status, "confirmed");
  assert.equal(manualRows.filter(r => r.matched_shift_id === 2).length, 1);
  const deviceClock = await api(alex, "manual-work", { action: "confirm_roster", shifts: [selected(first)] });
  assert.match((await deviceClock.json()).results[0].message, /device clock overlaps/);
  const stale = await api(alex, "manual-work", { action: "confirm_roster", shifts: [{ ...selected2, break_minutes: 0 }] });
  assert.match((await stale.json()).results[0].message, /roster changed/);
  const coverAttendance = await api(alex, "manual-work", { action: "confirm_roster", shifts: [selected(child)] });
  assert.match((await coverAttendance.json()).results[0].message, /cover/);
  assert.equal((await api(jamie, "manual-work", { action: "confirm_roster", shifts: [selected2] })).status, 403);
  failRosterApprovalOnce = true;
  const selected4 = selected(shifts.find(row => row.id === 4));
  const partial = await api(alex, "manual-work", { action: "confirm_roster", shifts: [selected4] });
  assert.match((await partial.json()).results[0].message, /awaiting approval/);
  assert.equal(manualRows.find(r => r.matched_shift_id === 4).status, "NEEDS_REVIEW");
  const recovered = await api(alex, "manual-work", { action: "confirm_roster", shifts: [selected4] });
  assert.equal((await recovered.json()).results[0].status, "confirmed");
  assert.equal(manualRows.filter(r => r.matched_shift_id === 4 && r.status === "READY").length, 1);

  const auditDate = "2026-11-27";
  const absentShift = shift(201, sam, auditDate, "17:00", "21:00");
  const originalShift = shift(202, alex, auditDate, "10:30", "17:00");
  const workedShift = shift(203, alex, auditDate, "17:00", "21:00");
  shifts.push(absentShift, originalShift, workedShift);
  const actualCover = rosterShiftTimes(auditDate, "10:45", "14:00");
  const overnightDate = "2026-11-29", overnight = rosterShiftTimes(overnightDate, "16:00", "05:00");
  clocks.push(
    { id: 201, shift_id: null, staff_id: jamie.id, clock_in_at: actualCover.startISO, clock_out_at: actualCover.endISO },
    { id: 202, shift_id: workedShift.id, staff_id: alex.id, clock_in_at: workedShift.shift_start, clock_out_at: workedShift.shift_end },
    { id: 203, shift_id: null, staff_id: sam.id, clock_in_at: overnight.startISO, clock_out_at: overnight.endISO },
  );
  const deviceRecords = JSON.stringify(clocks);
  const restore = await pageFor(alex, 390, "/manager/clock-adjustment?date=" + auditDate);
  const compare = restore.getByLabel("Roster and clock comparison");
  await compare.getByText("Device clock", { exact: true }).first().waitFor();
  await compare.getByText("Attendance hours", { exact: true }).first().waitFor();
  assert(await restore.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const missingSam = restore.getByRole("region", { name: "Needs attention" }).getByRole("listitem").filter({ hasText: "Sam (demo)" });
  await missingSam.getByText("Shift status", { exact: true }).click();
  restore.once("dialog", dialog => dialog.dismiss());
  await button(missingSam, "Mark Absent").click();
  assert.equal(absentShift.shift_status, "SCHEDULED");
  restore.once("dialog", dialog => dialog.accept());
  await button(missingSam, "Mark Absent").click();
  await restore.getByText("Shift status set to Absent.", { exact: true }).waitFor();
  assert.equal(absentShift.shift_status_updated_by, alex.id);
  const status = restore.getByRole("region", { name: "Other roster statuses" });
  await status.getByText("Shift status", { exact: true }).click();
  restore.once("dialog", dialog => dialog.accept());
  await button(status, "Restore Scheduled").click();
  await restore.getByText("Shift status set to Scheduled.", { exact: true }).waitFor();
  const expectedStatus = row => ({ status: row.shift_status, staff: row.staff_id, start: row.shift_start, end: row.shift_end,
    updated: row.shift_status_updated_at ?? null });
  const deniedAbsent = await api(alex, "attendance-status", { id: workedShift.id, status: "ABSENT", expected: expectedStatus(workedShift) }, "PATCH");
  assert.equal(deniedAbsent.status, 409);
  assert.match((await deniedAbsent.json()).error, /device clock exists/);
  const reviewedShift = shifts.find(row => row.id === 2);
  const historyDenied = await api(alex, "attendance-status", { id: reviewedShift.id, status: "ABSENT", expected: expectedStatus(reviewedShift) }, "PATCH");
  assert.equal(historyDenied.status, 409);
  const staffDenied = await api(jamie, "attendance-status", { id: workedShift.id, status: "WORKED", expected: expectedStatus(workedShift) }, "PATCH");
  assert.equal(staffDenied.status, 403);
  const clocked = restore.getByRole("region", { name: "Attendance records" });
  const recordedAlex = clocked.getByRole("listitem").filter({ hasText: "Alex (demo)" });
  await recordedAlex.getByText("Shift status", { exact: true }).click();
  restore.once("dialog", dialog => dialog.accept());
  await button(recordedAlex, "Mark Worked").click();
  await restore.getByText("Shift status set to Worked.", { exact: true }).waitFor();
  assert.equal(workedShift.shift_status, "WORKED");
  const staleStatus = await api(alex, "attendance-status", { id: workedShift.id, status: "ABSENT",
    expected: { ...expectedStatus(workedShift), status: "SCHEDULED" } }, "PATCH");
  assert.match((await staleStatus.json()).error, /shift changed/i);
  const proposal = clocked.getByText("Review possible cover", { exact: true });
  await proposal.click();
  await clocked.getByText("Overlap: 10:45–14:00", { exact: true }).waitFor();
  await shot(restore, "11-mobile-restored-attendance");
  restore.once("dialog", dialog => dialog.accept());
  await button(clocked, "Use as Cover for Alex (demo)").click();
  await restore.getByText("Actual cover saved. Device times were not changed.", { exact: true }).waitFor();
  assert.equal(originalShift.shift_status, "COVERED");
  assert.equal(shifts.filter(row => row.parent_shift_id === originalShift.id).length, 1);
  const replay = { date: auditDate, start: "10:45", end: "14:00", staffId: jamie.id, coverShiftId: originalShift.id,
    attendanceClock: { id: 201, start: Date.parse(actualCover.startISO), end: Date.parse(actualCover.endISO) } };
  assert.equal((await api(alex, "roster-shifts", replay)).status, 200);
  assert.equal(shifts.filter(row => row.parent_shift_id === originalShift.id).length, 1);
  const staleCover = await api(alex, "roster-shifts", { ...replay, attendanceClock: { ...replay.attendanceClock, start: 0 } });
  assert.equal(staleCover.status, 409);
  assert.equal(JSON.stringify(clocks), deviceRecords);
  unavailable.push({ id: 205, store_id: store, staff_id: sam.id, start_at: absentShift.shift_start, end_at: absentShift.shift_end, reason: "Annual Leave" });
  const leaveDenied = await api(alex, "attendance-status", { id: absentShift.id, status: "ABSENT", expected: expectedStatus(absentShift) }, "PATCH");
  assert.match((await leaveDenied.json()).error, /leave/);
  const splitDate = "2026-11-28", split = shift(204, sam, splitDate, "10:30", "17:00");
  shifts.push(split);
  const segments = [
    [205, sam, "10:30", "12:00", split.id],
    [206, jamie, "12:00", "14:00", null],
    [207, alex, "14:00", "17:00", null],
  ];
  for (const [id, staff, start, end, shiftId] of segments) {
    const span = rosterShiftTimes(splitDate, start, end);
    clocks.push({ id, shift_id: shiftId, staff_id: staff.id, clock_in_at: span.startISO, clock_out_at: span.endISO });
  }
  const splitDeviceRecords = JSON.stringify(clocks);
  for (const [id, staff, start, end] of segments.slice(1)) {
    const row = clocks.find(item => item.id === id);
    const response = await api(alex, "roster-shifts", { date: splitDate, start, end, staffId: staff.id, coverShiftId: split.id,
      attendanceClock: { id, start: Date.parse(row.clock_in_at), end: Date.parse(row.clock_out_at) } });
    assert.equal(response.status, 201, await response.text());
  }
  assert.equal(shifts.filter(row => row.parent_shift_id === split.id).length, 2);
  assert.equal(JSON.stringify(clocks), splitDeviceRecords);
  const splitPayroll = await pageFor(alex, 1366, `/owner/staff-summary?from=${splitDate}&to=${splitDate}`);
  await splitPayroll.getByText(/^6.50h recorded work/).waitFor();
  const late = await pageFor(alex, 390, "/manager/clock-adjustment?date=" + overnightDate);
  await late.getByText("Crosses midnight", { exact: true }).waitFor();
  await late.getByText("Long shift · over 12 hours", { exact: true }).waitFor();

  // One employee clocks a day shift then covers a non-overlapping night
  // without clocking. The recorded cover replaces the roster estimate.
  const manualCoverDay = "2026-11-26";
  const dayShift = shift(250, alex, manualCoverDay, "10:30", "17:00");
  const originalNight = shift(251, sam, manualCoverDay, "17:00", "21:00");
  shifts.push(dayShift, originalNight);
  clocks.push({ id: 250, shift_id: dayShift.id, staff_id: alex.id,
    clock_in_at: dayShift.shift_start, clock_out_at: dayShift.shift_end });
  const coverRequest = { date: manualCoverDay, staffId: alex.id, start: "17:00", end: "21:00", coverShiftId: originalNight.id };
  assert.equal((await api(alex, "roster-shifts", { ...coverRequest, start: "16:59" })).status, 409);
  const createCover = await api(alex, "roster-shifts", coverRequest);
  assert.equal(createCover.status, 201, await createCover.text());
  const nightChild = shifts.find(row => row.parent_shift_id === originalNight.id);
  const clockAndRoster = JSON.stringify([clocks, shifts]);
  const mobileCover = await pageFor(alex, 390, "/manager/clock-adjustment?date=" + manualCoverDay);
  await button(mobileCover, "Record Cover Without Clock").click();
  const coverDialog = mobileCover.getByRole("dialog", { name: "Record Cover Without Clock" });
  assert.equal(await coverDialog.getByLabel("Employee").inputValue(), alex.id);
  assert.equal(await coverDialog.getByLabel("Work date (Melbourne)").inputValue(), manualCoverDay);
  await coverDialog.getByText("Alex (demo) · " + rosterDateLabel(manualCoverDay) + " · 17:00–21:00", { exact: true }).waitFor();
  await shot(mobileCover, "11-mobile-record-cover");
  await button(coverDialog, "Save for Review").click();
  await mobileCover.reload();
  await mobileCover.getByText("Needs review · not included in payroll", { exact: true }).waitFor();
  const row = manualRows.find(item => item.matched_shift_id === nightChild.id);
  const coverRecord = { action: "add", staffId: alex.id, date: manualCoverDay, start: "17:00", end: "21:00",
    shiftId: nightChild.id, reason: row.reason_note };
  const retryCover = await api(alex, "manual-work", coverRecord);
  assert.equal((await retryCover.json()).id, row.id);
  const pendingVersion = row.version_id;
  mobileCover.once("dialog", dialog => dialog.accept());
  await button(mobileCover, "Approve Work Record").click();
  await mobileCover.getByText("Approved · 4.00h", { exact: true }).waitFor();
  assert.equal((await api(alex, "manual-work", { action: "approve", id: row.id, version: pendingVersion })).status, 409);
  assert.equal(manualRows.filter(item => item.matched_shift_id === nightChild.id).length, 1);
  assert.equal(JSON.stringify([clocks, shifts]), clockAndRoster);
  const coverPayroll = await pageFor(alex, 1366, `/owner/staff-summary?from=${manualCoverDay}&to=${manualCoverDay}`);
  await coverPayroll.getByText(/^10.50h recorded work/).waitFor();
  assert.equal(await coverPayroll.getByText("Rostered cover — no clock", { exact: true }).count(), 0);
  await coverPayroll.reload();
  await coverPayroll.getByText(/^10.50h recorded work/).waitFor();

  const unavailabilityDate = "2026-12-01", otherWeek = "2026-12-08";
  shifts.push(shift(270, sam, unavailabilityDate, "17:00", "21:00"),
    shift(271, sam, otherWeek, "17:00", "21:00"), shift(272, sam, otherWeek, "13:00", "16:00", { shift_status: "CANCELLED" }));
  unavailableWithoutRateIds.add(sam.id);
  const beforeAvailability = JSON.stringify([shifts, clocks, manualRows]);
  const unavailablePage = await pageFor(alex, 390, "/manager/roster-week?date=" + unavailabilityDate);
  await button(unavailablePage, "Add Unavailability").click();
  const unavailableDrawer = unavailablePage.getByRole("dialog", { name: "Manage Roster" });
  const selectPeriod = async (from, until) => {
    await unavailableDrawer.getByRole("radio", { name: "Specific times" }).check();
    await unavailableDrawer.getByLabel("Unavailable From").fill(from);
    await unavailableDrawer.getByLabel("Unavailable Until").fill(until);
  };
  await unavailableDrawer.getByLabel("Availability Employee").selectOption(sam.id);
  await selectPeriod("14:30", "17:00");
  await button(unavailableDrawer, "Save Unavailability").click();
  await unavailablePage.getByText("Sam (demo) · Unavailable 14:30–17:00", { exact: true }).waitFor();
  assert.equal(await unavailablePage.getByText("Unavailability conflict", { exact: true }).filter({ visible: true }).count(), 0);

  await button(unavailablePage, "Add Unavailability").click();
  await unavailableDrawer.getByLabel("Availability Employee").selectOption(sam.id);
  await unavailableDrawer.getByLabel("Unavailable date").fill(otherWeek);
  await selectPeriod("15:00", "18:00");
  await unavailableDrawer.getByLabel("Repeats").selectOption("recurring");
  const existing = recurringUnavailable.length;
  await button(unavailableDrawer, "Save Unavailability").click();
  await unavailableDrawer.getByText("Overlaps an existing roster shift on this date. Other weeks may differ.", { exact: true }).waitFor();
  await unavailableDrawer.getByText(rosterDateLabel(otherWeek) + " · 17:00–18:00", { exact: true }).waitFor();
  assert.equal(recurringUnavailable.length, existing);
  await shot(unavailablePage, "12-mobile-unavailability-conflict");
  await button(unavailableDrawer, "Save Despite Conflict").click();
  await unavailablePage.getByText("Unavailability saved. 1 existing shift overlaps this time; none were changed.", { exact: true }).waitFor();
  await unavailablePage.getByText("Sam (demo) · Unavailable 15:00–18:00", { exact: true }).waitFor();
  await unavailablePage.getByText("Unavailability conflict", { exact: true }).filter({ visible: true }).waitFor();
  assert.equal(recurringUnavailable.length, existing + 1);
  assert.equal(JSON.stringify([shifts, clocks, manualRows]), beforeAvailability);
  const persistedAvailability = await pageFor(alex, 1440, "/manager/roster-week?date=" + otherWeek);
  await persistedAvailability.getByRole("table").getByText("Unavailability conflict", { exact: true }).waitFor();
  const deniedAvailability = await api(jamie, "roster-availability", { kind: "oneoff", mode: "all", staffId: sam.id, date: otherWeek, note: "" });
  assert.equal(deniedAvailability.status, 403);

  const rangeFrom = "2026-12-20", rangeMid = "2026-12-30", rangeThrough = "2027-01-09", outside = "2027-01-10";
  shifts.push(shift(280, alex, rangeFrom, "17:00", "21:00"), shift(281, alex, rangeMid, "17:00", "21:00"),
    shift(282, alex, rangeThrough, "17:00", "21:00"), shift(283, alex, outside, "17:00", "21:00"),
    shift(284, sam, rangeMid, "17:00", "21:00"));
  const initialRanges = unavailable.length;
  const beforeRange = JSON.stringify([shifts, clocks, manualRows]);
  const rangePage = await pageFor(alex, 390, "/manager/roster-week?date=" + rangeFrom);
  await button(rangePage, "Add Unavailability").click();
  const rangeDrawer = rangePage.getByRole("dialog", { name: "Manage Roster" });
  await rangeDrawer.getByLabel("Availability Employee").selectOption(alex.id);
  await rangeDrawer.getByRole("radio", { name: "Date Range" }).check();
  await rangeDrawer.getByLabel("End date", { exact: true }).fill(rangeThrough);
  assert.equal(await rangeDrawer.getByLabel("Start date", { exact: true }).inputValue(), rangeFrom);
  await rangeDrawer.getByText("Roster conflicts in this date range", { exact: true }).waitFor();
  for (const d of [rangeFrom, rangeMid, rangeThrough]) {
    await rangeDrawer.getByText(rosterDateLabel(d) + " · 17:00–21:00", { exact: true }).waitFor();
  }
  assert.equal(await rangeDrawer.getByText(rosterDateLabel(outside) + " · 17:00–21:00", { exact: true }).count(), 0);
  assert.equal(unavailable.length, initialRanges);
  await shot(rangePage, "13-mobile-unavailability-date-range");

  // A newly assigned shift requires updated acknowledgment, not silent save.
  shifts.push(shift(285, alex, rangeMid, "10:30", "17:00"));
  await button(rangeDrawer, "Save Despite Conflict").click();
  await rangeDrawer.getByText(rosterDateLabel(rangeMid) + " · 10:30–17:00", { exact: true }).waitFor();
  assert.equal(unavailable.length, initialRanges);
  await button(rangeDrawer, "Save Despite Conflict").click();
  await rangePage.getByText("Unavailability saved. 4 existing shifts overlap this time; none were changed.", { exact: true }).waitFor();
  assert.equal(unavailable.length, initialRanges + 1);
  const rangeRecord = unavailable.at(-1);
  assert.equal(rangeRecord.staff_id, alex.id);
  assert.equal(rangeRecord.start_at, "2026-12-19T13:00:00.000Z");
  assert.equal(rangeRecord.end_at, "2027-01-09T13:00:00.000Z");
  assert.equal(rangeRecord.reason, null);
  assert.equal(JSON.stringify([shifts.filter(row => row.id !== 285), clocks, manualRows]), beforeRange);

  const reopenRange = await pageFor(alex, 390, "/manager/roster-week?date=" + rangeMid);
  await reopenRange.getByText("Alex (demo) · Unavailable 20 Dec 2026 – 9 Jan 2027", { exact: true }).waitFor();
  await reopenRange.getByText("Unavailability conflict", { exact: true }).filter({ visible: true }).first().waitFor();
  await button(reopenRange, "Edit Unavailability").click();
  const editRange = reopenRange.getByRole("dialog", { name: "Manage Roster" });
  assert.equal(await editRange.getByLabel("Start date", { exact: true }).inputValue(), rangeFrom);
  assert.equal(await editRange.getByLabel("End date", { exact: true }).inputValue(), rangeThrough);
  await editRange.getByLabel("End date", { exact: true }).fill("2027-01-08");
  await editRange.getByText("Roster conflicts in this date range", { exact: true }).waitFor();
  assert.equal(await editRange.getByText(rosterDateLabel(rangeThrough) + " · 17:00–21:00", { exact: true }).count(), 0);
  await button(editRange, "Save Despite Conflict").click();
  await reopenRange.getByText("Alex (demo) · Unavailable 20 Dec 2026 – 8 Jan 2027", { exact: true }).waitFor();
  assert.equal(unavailable.length, initialRanges + 1);
  assert.equal(unavailable.at(-1).id, rangeRecord.id);
  const afterRange = await pageFor(alex, 390, "/manager/roster-week?date=" + outside);
  await afterRange.getByRole("region", { name: "Daily Roster" }).getByText("17:00–21:00", { exact: true }).waitFor();
  assert.equal(await afterRange.getByText("Unavailability conflict", { exact: true }).filter({ visible: true }).count(), 0);
  const invalidRange = await api(alex, "roster-availability", {
    kind: "oneoff", mode: "range", staffId: alex.id, date: rangeThrough, endDate: rangeFrom, note: "",
  });
  assert.equal(invalidRange.status, 400);
  assert.equal(unavailable.length, initialRanges + 1);
  assert.deepEqual(errors, []);
  console.log("Browser checks: roster, date-range unavailability, conflict review, mobile, payroll review, batch attendance, shift-status safeguards, clock and manual cover, refresh, and no duplicate attendance.");
} finally {
  await browser?.close();
  server.kill();
  await new Promise(resolve => fixture.close(resolve));
}
