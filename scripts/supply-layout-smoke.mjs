// Run against a production build compiled with the same loopback URL below. No live data.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
import exceljs from "exceljs";
import { draftItem, go, openDetails, product } from "./supply-test-ui.mjs";

const app = "http://127.0.0.1:4262";
const backend = "http://127.0.0.1:4263";
const store = "MOOROOLBARK";
const siteIp = "192.0.2.12";
const actors = Object.fromEntries(["OWNER", "MANAGER", "STAFF"].map((role, index) => {
  const id = "00000000-0000-4000-8000-00000000000" + (index + 1);
  const token = "fixture-" + role.toLowerCase();
  const user = { id, email: token + "@example.test", aud: "authenticated", role: "authenticated", user_metadata: {}, app_metadata: {} };
  return [token, { user, profile: { id, full_name: "Fixture", role, is_active: true, single_login_token: token + "-session" } }];
}));
const products = [
  ["fish", "F-100", "Battered Flathead", "1 kg × 4", "CTN", "58.00"],
  ["salmon", "F-200", "Atlantic Salmon Portions", "1 kg", "BAG", "24.80"],
  ["prawns", "F-300", "Raw King Prawns", "2 kg", "BAG", "36.50"],
  ["chips", "P-100", "Classic Chips", "3 × 5 kg", "CTN", "30.00"],
  ["aioli", "S-100", "Garlic Aioli", "1 L", "BTL", "14.90"],
  ["mayo", "S-200", "Whole Egg Mayonnaise", "2.2 kg", "TUB", "12.00"],
  ["salt", "S-300", "Chicken Salt", "1 kg", "BAG", null],
  ["wrap", "W-100", "Food Wrap", "500 m", "ROLL", "12.00", "Example Packaging"],
  ["cartons", "W-200", "Takeaway Cartons", "250 pack", "CTN", "32.00", "Example Packaging"],
].map(([id, code, name, pack, unit, price, supplier = "Example Foods"]) => ({ id, code, name, pack, unit, supplier, step: "1",
  price: price ? { amount: price, currency: "AUD", basis: "net", effective: null } : null, source: [], issues: [] }));
products.push({ id: "fizzy", code: "D-CS", name: "COLA 24 x 600 mL", pack: "24 x 600 mL", unit: "CS", supplier: "Example Drinks",
  step: "0.001", price: { amount: "26.15", currency: "AUD", basis: "net", effective: null }, source: [], issues: [] });
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=", "base64");
const photoId = "10000000-0000-4000-8000-000000000001";
const foods = JSON.stringify([store, "Example Foods"]);
const packaging = JSON.stringify([store, "Example Packaging"]);
let version = 1, saves = 0, failSave = false;
let manifest = {
  assets: [{ id: photoId, name: "test.png", size: png.length, type: "image/png" }],
  state: { version, catalog: { sheets: [], products }, productPhotos: { fish: [
    { id: "cover", name: "test.png", digest: "fixture", rotation: 0, image: photoId, thumb: photoId },
  ] }, productDetails: { fish: { alias: "炸鱼片", coverId: "cover", note: "放在冷冻柜左边" }, chips: { alias: "粗薯条", note: "蓝色箱装" } },
  productPreferences: { fish: { favorite: true } }, invoicePhotos: {}, draft: {}, orders: [],
  methods: { '["Example Foods"]': { note: "", url: "https://example.test/order", contact: "Fixture contact", cadence: "weekly", days: [2, 5],
    cutoff: { mode: "day_before_end", daysBefore: "", weekday: 1, time: "" },
    minimum: "200", amountBasis: "net", amountCurrency: "AUD", minQuantity: "3", minUnit: "CTN" },
    '["Example Packaging"]': { url: "", note: "", cadence: "on_demand", lead: "", dayType: "business",
      cutoff: { mode: "relative", daysBefore: "2", weekday: 1, time: "00:00" }, minQuantity: "10", minUnit: "CTN",
      minQuantityScope: "order", amountCurrency: "AUD", amountBasis: "net" } },
  invoices: [], prices: {}, history: [], aliases: {}, legacy: [] },
};
const snapshot = role => ({ store, version, role, manifest, links: [], schema: "wak-supply-prod-v1" });
const fixture = createServer(async (request, response) => {
  const url = new URL(request.url, backend);
  response.setHeader("Access-Control-Allow-Origin", app);
  response.setHeader("Access-Control-Allow-Headers", "*");
  const reply = (status, value) => response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
  if (request.method === "OPTIONS") return response.writeHead(204).end();
  const actor = actors[request.headers.authorization?.replace(/^Bearer /, "")];
  if (url.pathname === "/auth/v1/user") return actor ? reply(200, actor.user) : reply(401, { message: "Invalid fixture account" });
  if (url.pathname === "/rest/v1/wak_store_network_changes") return reply(200, [{ id: 1, store_id: store, ip: siteIp }]);
  if (url.pathname === "/rest/v1/profiles") {
    const id = url.searchParams.get("id")?.slice(3);
    const profile = Object.values(actors).find(record => record.profile.id === id)?.profile;
    return reply(200, request.headers.accept?.includes("vnd.pgrst.object") ? profile : profile ? [profile] : []);
  }
  if (url.pathname.includes("/wak-supply-private-v1/" + store + "/" + photoId) && request.method === "GET")
    return response.writeHead(200, { "Content-Type": "image/png" }).end(png);
  if (url.pathname.startsWith("/rest/v1/rpc/")) {
    const parts = [];
    for await (const part of request) parts.push(part);
    const payload = JSON.parse(Buffer.concat(parts).toString());
    const profile = Object.values(actors).find(record => record.user.id === payload.p_actor)?.profile;
    if (!profile || profile.role === "STAFF") return reply(403, { code: "42501" });
    if (url.pathname.endsWith("/wak_supply_read")) return reply(200, snapshot(profile.role));
    if (url.pathname.endsWith("/wak_supply_save")) {
      if (failSave || payload.p_expected !== version) return reply(409, { code: "40001" });
      manifest = payload.p_manifest;
      manifest.state.version = ++version;
      saves++;
      return reply(200, snapshot(profile.role));
    }
  }
  return reply(404, { message: "Not a fixture endpoint" });
});
fixture.listen(4263, "127.0.0.1");
await once(fixture, "listening");
const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", "4262"], {
  stdio: "inherit", env: { ...process.env, NEXT_PUBLIC_SUPABASE_URL: backend, NEXT_PUBLIC_SUPABASE_ANON_KEY: "fixture-only-anon",
    SUPABASE_SERVICE_ROLE_KEY: "fixture-only-server", WAK_SUPPLY_ENABLED: "1", NEXT_PUBLIC_WAK_SUPPLY_NAV: "1" },
});
let browser;
const output = process.env.WAK_SUPPLY_SCREENSHOTS;
try {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(app + "/manager/supply-list")).ok) break; } catch { /* startup */ }
    if (i === 59) throw new Error("The local built app did not start");
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const pageErrors = [];
  async function pageFor(role, onsite, width = 1360, height = 1100) {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: width < 500, isMobile: width < 500 });
    const page = await context.newPage();
    page.on("pageerror", error => pageErrors.push(error.message));
    if (role) {
      const token = "fixture-" + role.toLowerCase();
      const actor = actors[token];
      await context.route(app + "/api/**", route => route.continue({ headers: { ...route.request().headers(),
        ...(onsite ? { "x-forwarded-for": siteIp } : {}) } }));
      await context.addInitScript(({ token, user, single }) => {
        localStorage.setItem("sb-127-auth-token", JSON.stringify({ access_token: token, refresh_token: token + "-refresh",
          token_type: "bearer", expires_at: Math.floor(Date.now() / 1000) + 30 * 86400, expires_in: 30 * 86400, user }));
        localStorage.setItem("wak_single_login_token", single);
      }, { token, user: actor.user, single: actor.profile.single_login_token });
    }
    await page.goto(app + "/manager/supply-list");
    return page;
  }
  const button = (page, name) => page.getByRole("button", { name, exact: true });
  const supplier = page => page.getByRole("combobox", { name: "供应商", exact: true });
  const search = page => page.getByRole("searchbox", { name: "搜索商品" });
  const quantity = (page, label) => page.getByRole("textbox", { name: "数量：" + label, exact: true });
  const home = page => page.getByRole("link", { name: "← 返回首页" });
  const shot = async (page, suffix, fromTop = true) => {
    if (output) {
      await mkdir(output, { recursive: true });
      await page.evaluate(scrollToTop => {
        document.activeElement?.blur();
        if (scrollToTop) window.scrollTo({ top: 0, behavior: "instant" });
      }, fromTop);
      await page.screenshot({ path: path.join(output, "WAK-采购-" + suffix + ".png"), animations: "disabled" });
    }
  };
  const owner = await pageFor("OWNER", false);
  const manager = await pageFor("MANAGER", true, 390, 844);
  await search(owner).waitFor();
  await search(manager).waitFor();
  assert.equal(await home(owner).getAttribute("href"), "/staff/home");
  assert.equal(await owner.getByText(/Shared procurement/).count(), 0);
  assert.equal(await owner.getByText("常购商品", { exact: true }).count(), 0);
  assert.equal(await owner.getByLabel("统计期间").isVisible(), false);
  assert.equal(await owner.getByText("编辑供应商", { exact: true }).isVisible(), false);
  assert.equal(await owner.getByText("Fixture contact", { exact: true }).isVisible(), false);
  await owner.getByText("供应商详情", { exact: true }).click();
  await button(owner, "编辑供应商").click();
  await owner.getByLabel("网站地址").waitFor();
  await button(owner, "关闭编辑").click();
  await owner.getByText("供应商详情", { exact: true }).click();
  await button(owner, "采购记录").click();
  await owner.getByRole("heading", { name: "采购记录 · Example Foods", exact: true }).waitFor();
  await owner.getByText("原始采购快照", { exact: true }).waitFor();
  await button(owner, "发票").click();
  await owner.getByRole("heading", { name: "Invoices · Example Foods", exact: true }).waitFor();
  for (const [tab, visible] of [["库存与补货", "Stock & Reorder"], ["成本核对", "Invoice links and reconciliation"],
    ["商品备份", "商品资料备份 / Product details backup"], ["完整备份", "完整采购备份 / Full procurement backup"]]) {
    assert.equal(await button(owner, tab).isVisible(), false);
    await owner.getByText("更多", { exact: true }).click();
    await button(owner, tab).click();
    await owner.getByRole("heading", { name: visible, exact: true }).waitFor();
  }
  await button(owner, "采购清单").click();
  await button(owner, "增加数量：炸鱼片").click();
  await button(owner, "增加数量：粗薯条").click();
  await search(owner).fill("冷冻柜");
  await quantity(owner, "炸鱼片").waitFor();
  assert.equal(await quantity(owner, "粗薯条").count(), 0);
  await owner.getByRole("combobox", { name: "按分类筛选" }).selectOption("potatoes");
  await owner.getByText("没有符合条件的商品。").waitFor();
  const desktopDraft = owner.getByRole("complementary", { name: "采购草稿" });
  assert.equal(await desktopDraft.getByLabel("草稿数量：粗薯条").inputValue(), "1");
  assert.equal(await desktopDraft.getByLabel("草稿数量：炸鱼片").inputValue(), "1");
  assert.equal(await button(owner, "生成订购邮件").isDisabled(), true);
  assert.equal(await button(owner, "已发送，标记下单").count(), 0);
  await desktopDraft.getByText(/整单最少 3 CTN，当前 2/).waitFor();
  await desktopDraft.getByText("复制清单与其他下单方式", { exact: true }).click();
  assert.equal(await button(owner, "复制清单").isDisabled(), true);
  assert.equal(await button(owner, "打开供应商网站 ↗").isDisabled(), true);
  await desktopDraft.getByText("复制清单与其他下单方式", { exact: true }).click();
  await search(owner).fill("");
  await owner.getByRole("combobox", { name: "按分类筛选" }).selectOption("all");
  assert.equal(await quantity(owner, "炸鱼片").inputValue(), "1");
  await shot(owner, "桌面");
  const beforeLeaving = saves;
  await home(owner).click();
  await button(owner, "取消").click();
  assert.equal(await quantity(owner, "炸鱼片").inputValue(), "1");
  await supplier(owner).selectOption("Example Packaging");
  await button(owner, "增加数量：Food Wrap").click();
  await home(owner).click();
  failSave = true;
  await button(owner, "保存后离开").click();
  await owner.getByRole("alert").filter({ hasText: "仍留在本页" }).waitFor();
  assert.equal(new URL(owner.url()).pathname, "/manager/supply-list");
  assert.equal(saves, beforeLeaving);
  failSave = false;
  await button(owner, "保存后离开").click();
  await owner.waitForURL("**/staff/home");
  assert.equal(saves, beforeLeaving + 1);
  assert.equal(manifest.state.draft[foods].lines.fish.qty, "1");
  assert.equal(manifest.state.draft[packaging].lines.wrap.qty, "1");
  await owner.goto(app + "/manager/supply-list");
  await button(owner, "增加数量：炸鱼片").click();
  await home(owner).click();
  await button(owner, "直接离开").click();
  await owner.waitForURL("**/staff/home");
  assert.equal(saves, beforeLeaving + 1);
  assert.equal(manifest.state.draft[foods].lines.fish.qty, "1");
  console.log("PASS desktop: navigation, collapsed panels, independent filtered draft, four minimum gates, atomic save, error/cancel and discard.");

  await manager.reload();
  await quantity(manager, "炸鱼片").waitFor();
  await button(manager, "查看照片：炸鱼片").click();
  const photo = manager.getByRole("dialog", { name: "test.png" });
  await photo.locator("img").evaluate(image => image.decode());
  await button(photo, "Close").click();
  await manager.getByLabel("商品操作：炸鱼片").click();
  await button(manager, "编辑商品").click();
  const editor = manager.getByRole("dialog", { name: "编辑商品" });
  await editor.getByText("采购资料与分类", { exact: true }).click();
  assert.equal(await editor.getByLabel("参考单价").isDisabled(), true);
  await editor.getByLabel("长期商品备注").fill("冷冻柜左侧；标签朝外");
  await button(editor, "保存商品").click();
  await editor.waitFor({ state: "hidden" });
  assert.equal(manifest.state.productDetails.fish.note, "冷冻柜左侧；标签朝外");
  assert.equal(manifest.state.catalog.products.find(row => row.id === "fish").price.amount, "58.00");
  await button(manager, "增加数量：炸鱼片").click();
  await button(manager, "减少数量：炸鱼片").click();
  assert.equal(await quantity(manager, "炸鱼片").inputValue(), "1");
  await manager.getByLabel("只看已选").check();
  assert.equal(await quantity(manager, "Garlic Aioli").count(), 0);
  await manager.getByLabel("只看已选").uncheck();
  assert.ok(await manager.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await shot(manager, "手机");
  await manager.getByRole("button", { name: /^查看清单 · 已选 2 项/ }).click();
  const drawer = manager.getByRole("dialog", { name: "采购草稿 · 已选 2 项" });
  assert.equal(await drawer.getByLabel("草稿数量：炸鱼片").inputValue(), "1");
  assert.equal(await drawer.getByLabel("草稿数量：粗薯条").inputValue(), "1");
  await drawer.getByText("Battered Flathead", { exact: true }).waitFor();
  await drawer.getByText("购买：CTN（箱）", { exact: true }).first().waitFor();
  await button(drawer, "查看草稿商品照片：炸鱼片").waitFor();
  await shot(manager, "手机草稿");
  // The server also validates delivery dates. Use a future Tuesday for this
  // on-site Manager save rather than an expired fixed calendar fixture.
  const today = new Date();
  const friday = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 3));
  friday.setUTCDate(3 + (5 - friday.getUTCDay() + 7) % 7);
  const day = offset => new Date(friday.getTime() + offset * 86400000).toISOString().slice(0,10);
  await manager.clock.setFixedTime(new Date(friday.getTime() - 10 * 3600000));
  await button(drawer, "选择希望送货日期").click();
  const calendar = manager.getByRole("dialog", { name: "选择希望送货日期" });
  assert.equal(await calendar.getByRole("button", { name: new RegExp("^" + day(-1) + ".*已过去") }).isDisabled(), true);
  assert.equal(await calendar.getByRole("button", { name: new RegExp("^" + day(0) + ".*已过截单") }).isDisabled(), true);
  assert.equal(await calendar.getByRole("button", { name: new RegExp("^" + day(1) + ".*不送货") }).isDisabled(), true);
  await shot(manager, "送货日历");
  await calendar.getByRole("button", { name: new RegExp("^" + day(4)) }).click();
  await drawer.getByRole("button", { name: "希望送货日期：" + day(4) + " · 星期二" }).waitFor();
  await drawer.getByRole("button", { name: "备注", exact: true }).first().click();
  assert.equal(await drawer.locator('input[aria-label^="草稿备注："]').count(), 1);
  await drawer.getByRole("button", { name: "备注", exact: true }).first().click();
  const draftQty = drawer.getByLabel("草稿数量：炸鱼片");
  await draftQty.fill("");
  await draftQty.fill("4");
  await draftQty.press("Enter");
  assert.equal(await button(drawer, "生成订购邮件").isEnabled(), true);
  await button(drawer, "生成订购邮件").click();
  await drawer.getByLabel("邮件正文").waitFor();
  assert.match(await drawer.getByLabel("邮件正文").inputValue(), /Battered Flathead/);
  assert.match(await drawer.getByLabel("邮件正文").inputValue(), /Classic Chips/);
  await openDetails(drawer, /^特殊要求（中文）$/);
  const chinese = "请下午两点后送货，如果缺货请先打电话，不要换品牌";
  const english = "Please deliver after 2 pm. If an item is out of stock, please call first. Do not change brands.";
  await drawer.getByLabel("中文特殊要求").fill(chinese);
  await button(drawer, "转成英文").click();
  await drawer.getByText(/尚未配置翻译服务/).waitFor();
  assert.equal(await drawer.getByLabel("英文特殊要求").inputValue(), "");
  await drawer.getByLabel("英文特殊要求").fill(english);
  assert.ok(!(await drawer.getByLabel("邮件正文").inputValue()).includes(english));
  await button(drawer, "确认并插入英文").click();
  assert.ok((await drawer.getByLabel("邮件正文").inputValue()).includes(english));
  assert.ok(!(await drawer.getByLabel("邮件正文").inputValue()).includes(chinese));
  await button(drawer, "已发送，标记下单").waitFor();
  await draftQty.fill("1");
  await draftQty.press("Enter");
  assert.equal(await button(drawer, "重新生成邮件").isDisabled(), true);
  const saveBox = await button(drawer, "保存草稿").boundingBox();
  assert.ok(saveBox && saveBox.y + saveBox.height <= 844, "draft actions stay in the mobile viewport");
  await drawer.getByText("草稿已保存", { exact: true }).waitFor({ timeout: 8000 });
  await button(drawer, "收起").click();
  await drawer.waitFor({ state: "hidden" });
  const twoUsers = await Promise.all([pageFor("STAFF", true), pageFor("MANAGER", false)]);
  for (const denied of twoUsers) {
    await denied.getByText("This account or network does not have access to Supplier Ordering.").waitFor();
    assert.equal(await search(denied).count(), 0);
  }
  assert.equal((await fetch(app + "/api/supply/file")).status, 401);
  const audit = await pageFor("OWNER", false);
  await button(audit, "增加数量：Chicken Salt").click();
  await audit.getByText("草稿已自动保存。", { exact: true }).waitFor();
  assert.equal(manifest.state.draft[foods].lines.salt.qty, "1");
  assert.equal(await audit.getByRole("button", { name: /^(生成订购邮件|重新生成邮件)$/ }).isDisabled(), true);
  await audit.reload();
  assert.equal(await quantity(audit, "Chicken Salt").inputValue(), "1");
  await openDetails(audit, /^供应商详情$/);
  await openDetails(audit, /^订购邮件模板$/);
  await button(audit, "编辑邮件模板").click();
  await audit.getByLabel("建议发件邮箱").fill("shop@example.test");
  await audit.getByLabel("收件邮箱").fill("orders@example.test");
  await audit.getByLabel("抄送邮箱（可选）").fill("manager@example.test");
  await audit.getByLabel("默认主题").fill("WAK Order {reference} — {deliveryDate}");
  await audit.getByLabel("清单后的感谢").fill("Thank you for your help.");
  await button(audit, "保存邮件模板").click();
  await audit.getByText("订购邮件模板已保存。", { exact: true }).waitFor();
  assert.equal(manifest.state.methods['["Example Foods"]'].orderEmail.fromEmail, "shop@example.test");
  assert.equal(manifest.state.orders.length, 0);
  const examplePhone = await pageFor("MANAGER", true, 390, 844);
  await openDetails(examplePhone, /^供应商详情$/);
  await openDetails(examplePhone, /^订购邮件模板$/);
  await button(examplePhone, "查看完整示例").click();
  assert.match(await examplePhone.getByLabel("示例正文").inputValue(), /\[EXAMPLE\].*Sample Teriyaki Sauce/);
  assert.match(await examplePhone.getByLabel("示例主题").inputValue(), /EXAMPLE-ONLY/);
  await examplePhone.getByRole("region", { name: "示例邮件" }).evaluate(element => element.scrollIntoView({ block: "start" }));
  await shot(examplePhone, "邮件模板示例", false);
  assert.equal(manifest.state.orders.length, 0);
  assert.equal(await button(examplePhone, "批量更新价格").count(), 0);
  const stale = await pageFor("OWNER", false);
  await quantity(stale, "Chicken Salt").waitFor();
  await quantity(audit, "Chicken Salt").fill("2");
  await audit.getByText("草稿已自动保存。", { exact: true }).waitFor();
  await quantity(stale, "Chicken Salt").fill("5");
  await stale.getByText(/自动保存失败，修改仍在页面上/).waitFor();
  assert.equal(await quantity(stale, "Chicken Salt").inputValue(), "5");
  assert.equal(manifest.state.draft[foods].lines.salt.qty, "2");
  await audit.getByLabel("商品操作：炸鱼片").click();
  await button(audit, "编辑价格").click();
  const price = audit.getByRole("dialog", { name: "编辑价格" });
  await price.getByLabel("新单价").fill("60.25");
  await price.getByLabel("价格来源").fill("Test supplier quotation");
  await button(price, "预览价格").click();
  await price.getByRole("checkbox", { name: "我已核对选择、单位、价格和生效日期" }).check();
  await button(price, "确认更新 1 项价格").click();
  await price.waitFor({ state: "hidden" });
  assert.equal(manifest.state.referencePriceHistory[0].old.amount, "58.00");
  assert.equal(manifest.state.referencePriceHistory[0].next.amount, "60.25");
  assert.equal(manifest.state.referencePriceHistory[0].reviewer, actors["fixture-owner"].user.id);
  await button(audit, "批量更新价格").click();
  const batch = audit.getByRole("dialog", { name: "批量更新价格" });
  const workbook = new exceljs.Workbook();
  const sheet = workbook.addWorksheet("QA");
  sheet.addRows([["供应商", "商品编码", "商品名称", "单价", "购买单位", "币种", "GST 口径", "生效日期"],
    ["Example Foods", "F-100", "", "", "CTN", "AUD", "net", "2026-11-30"],
    ["Example Foods", "", "Atlantic Salmon Portions", "26", "BAG", "AUD", "net", "2026-11-30"]]);
  await batch.getByLabel("选价格文件").setInputFiles({ name: "synthetic-qa.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: Buffer.from(await workbook.xlsx.writeBuffer()) });
  await batch.getByText("空白价格，跳过且不覆盖旧价。", { exact: true }).waitFor();
  await batch.getByRole("combobox", { name: /第 3 行 人工匹配/ }).selectOption("salmon");
  await batch.getByRole("checkbox", { name: "我已核对选择、单位、价格和生效日期" }).check();
  await button(batch, "确认更新 1 项价格").click();
  await batch.waitFor({ state: "hidden" });
  assert.equal(manifest.state.referencePriceHistory.length, 2);
  assert.equal(manifest.state.referencePriceHistory[1].source.label, "synthetic-qa.xlsx");
  assert.equal(manifest.state.prices[JSON.stringify([store, "fish"])].amount, "60.25");
  assert.equal(manifest.state.prices[JSON.stringify([store, "salmon"])].amount, "26");
  assert.equal(manifest.state.orders.length, 0);

  const settings = await pageFor("OWNER", false, 390, 844);
  await settings.clock.setFixedTime(new Date("2026-12-01T02:00:00Z"));
  await supplier(settings).selectOption("Example Packaging");
  await openDetails(settings, /^供应商详情$/);
  const summary = settings.getByRole("region", { name: "执行摘要" });
  await summary.getByText(/2026-12-04（周五）.*2026-12-02（周三） 00:00 起/).waitFor();
  await summary.getByText(/已保留的金额口径：AUD、不含 GST/).waitFor();
  await button(settings, "编辑供应商").click();
  const form = settings.locator("form").filter({ hasText: "怎么下单？" });
  for (const title of ["怎么下单？", "哪天送货？", "最晚什么时候下单？", "至少买多少？"])
    await form.getByRole("group", { name: title, exact: true }).waitFor();
  assert.equal(await form.getByLabel("联系人").isVisible(), false);
  assert.equal(await form.getByLabel("是否收运费").isVisible(), false);
  assert.equal(await form.getByLabel("提前几天（自然日）").inputValue(), "2");
  const select = (name) => form.getByRole("combobox", { name, exact: true });
  assert.equal(await select("小时（24 小时制）").inputValue(), "00");
  await select("截单方式").selectOption("");
  assert.equal(await select("小时（24 小时制）").count(), 0);
  await select("截单方式").selectOption("relative");
  assert.equal(await form.getByLabel("提前几天（自然日）").inputValue(), "2");
  assert.equal(await select("分钟").inputValue(), "00");
  await select("最低订单要求").selectOption("amount");
  assert.equal(await form.getByLabel("最低数量", { exact: true }).count(), 0);
  assert.equal(await select("最低金额币种").inputValue(), "AUD");
  await select("最低订单要求").selectOption("quantity");
  assert.equal(await form.getByLabel("最低数量", { exact: true }).inputValue(), "10");
  assert.equal(await select("最低数量单位").inputValue(), "CTN");
  await form.getByRole("checkbox", { name: "邮箱", exact: true }).check();
  await form.getByLabel("订购邮箱").fill("invalid@");
  await select("最低数量单位").selectOption("");
  await button(form, "保存供应商").click();
  await form.getByText("邮箱格式不正确，请核对地址。", { exact: true }).waitFor();
  await form.getByText("请选择最低数量单位。", { exact: true }).waitFor();
  assert.equal(await form.getByLabel("提前几天（自然日）").inputValue(), "2");
  await form.getByLabel("订购邮箱").fill("  Orders@Example.test  ");
  await select("最低数量单位").selectOption("CTN");
  await openDetails(form, /^更多设置$/);
  assert.equal(await select("提前期按什么算").inputValue(), "business");
  assert.equal(await form.getByLabel("提前期天数").inputValue(), "");
  await form.getByText("更多设置", { exact: true }).click();
  await openDetails(form, /^设置运费规则$/);
  await select("是否收运费").selectOption("none");
  await form.getByText(/已选择：无运费/).waitFor();
  await select("是否收运费").selectOption("unknown");
  await form.getByText("设置运费规则", { exact: true }).click();
  await select("送货方式").selectOption("weekly");
  await form.getByRole("checkbox", { name: "周五", exact: true }).check();
  await select("截单方式").selectOption("day_before_end");
  await form.getByText(/2026-12-03（周四） 全天可下单，2026-12-04（周五） 00:00 起不可下单/).waitFor();
  assert.ok(await settings.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await form.getByRole("group", { name: "怎么下单？", exact: true }).evaluate(element => element.scrollIntoView({ block: "start" }));
  await shot(settings, "供应商表单", false);
  await button(form, "保存供应商").click();
  await settings.getByText("供应商资料已保存。", { exact: true }).waitFor();
  await summary.getByText(/整单至少 10 CTN（箱）/).waitFor();
  await summary.evaluate(element => element.scrollIntoView({ block: "start" }));
  await shot(settings, "保存后执行摘要", false);
  const savedProfile = manifest.state.methods['["Example Packaging"]'];
  assert.equal(savedProfile.email, "Orders@Example.test");
  assert.equal(savedProfile.dayType, "business"); assert.equal(savedProfile.lead, "");
  assert.equal(savedProfile.cutoff.daysBefore, "2", "inactive legacy settings are preserved");
  assert.equal(savedProfile.minQuantity, "10"); assert.equal(savedProfile.amountBasis, "net");
  await settings.reload();
  await supplier(settings).selectOption("Example Packaging");
  await openDetails(settings, /^供应商详情$/);
  await summary.getByText(/整单至少 10 CTN（箱）/).waitFor();
  await openDetails(summary, /查看计入最低数量/);
  await summary.getByText(/Takeaway Cartons · CTN（箱）/).waitFor();
  assert.equal(await summary.getByText(/Food Wrap/).count(), 0);
  console.log("PASS supplier form: legacy date and GST interpretation, conditional fields, Chinese inline validation, precise email trimming, mobile changes and reload.");

  const drinksScope = JSON.stringify([store, "Example Drinks"]);
  const template = { note: "", orderNumber: "", lines: { fizzy: { qty: "0.002", note: "Legacy quantity" } } };
  manifest.state.draft[drinksScope] = template;
  const controls = await pageFor("OWNER", false);
  await supplier(controls).selectOption("Example Drinks");
  const row = product(controls, "D-CS"), input = row.getByRole("textbox", { name: /^数量：/ });
  assert.equal(await input.inputValue(), "0.002");
  await row.getByText(/不会自动取整/).waitFor();
  assert.equal(await row.getByRole("button", { name: /^增加数量：/ }).isEnabled(), false);
  assert.equal(await button(controls, "生成订购邮件").isEnabled(), false);
  await input.fill("0");
  await row.getByRole("button", { name: /^增加数量：/ }).click();
  assert.equal(await input.inputValue(), "1");
  await row.getByRole("button", { name: /^增加数量：/ }).click();
  await draftItem(controls, "D-CS").getByText("AUD 52.30", { exact: true }).waitFor();
  await button(controls, "保存草稿").click();
  await controls.getByText("草稿已保存。", { exact: true }).waitFor();
  await controls.reload();
  await supplier(controls).selectOption("Example Drinks");
  assert.equal(await input.inputValue(), "2");
  await button(controls, "生成订购邮件").click();
  await controls.getByLabel("邮件正文", { exact: true }).waitFor();
  assert.match(await controls.getByLabel("邮件正文", { exact: true }).inputValue(), /2 CS.*COLA 24 x 600 mL|COLA 24 x 600 mL.*2 CS/);
  await row.getByLabel(/^商品操作：/).click();
  await button(row, "编辑商品").click();
  await button(controls, "停用商品").click();
  await button(controls, "保存商品").click();
  await draftItem(controls, "D-CS").getByText(/商品已停用，数量保留/).waitFor();
  assert.equal(await row.count(), 0);
  assert.equal(manifest.state.draft[drinksScope].lines.fizzy.qty, "2");
  await go(controls, "Catalogue Products");
  await button(controls, "重新启用").click();
  await controls.getByText("商品已重新启用。", { exact: true }).waitFor();
  await go(controls, "Catalogue Categories");
  await button(controls, "＋ 新增分类").click();
  await controls.getByLabel("分类原名", { exact: true }).fill("Shared cupboard");
  await controls.getByLabel("中文显示名（可选）", { exact: true }).fill("共享储物柜");
  await button(controls, "保存分类").click();
  await controls.getByText("分类已保存。", { exact: true }).waitFor();
  const dir = manifest.state.productCategories.find(category => category.name === "Shared cupboard").id;
  await controls.getByLabel("选择商品：COLA 24 x 600 mL", { exact: true }).check();
  await controls.getByLabel("选择商品：Food Wrap", { exact: true }).check();
  await controls.getByLabel("批量目标分类", { exact: true }).selectOption(dir);
  await button(controls, "移动已选 · 2 项").click();
  await controls.getByText("已移动 2 项商品。", { exact: true }).waitFor();
  const second = await pageFor("OWNER", false, 390, 860);
  await supplier(second).selectOption("Example Drinks");
  await second.getByLabel("按分类筛选").getByRole("option", { name: "共享储物柜", exact: true }).waitFor({ state: "attached" });
  assert.equal(manifest.state.productPreferences.fizzy.category, dir);
  assert.equal(manifest.state.productPreferences.wrap.category, dir);
  await go(second, "Catalogue Categories");
  const manageRow = second.getByText("共享储物柜", { exact: true }).first().locator("..");
  await button(manageRow, "归档").click();
  assert.equal(await button(second, "确认归档").isEnabled(), false);
  await second.getByLabel("归档迁移到").selectOption("uncategorized");
  await button(second, "确认归档").click();
  await second.getByText("分类已归档。", { exact: true }).waitFor();
  assert.equal(manifest.state.productPreferences.fizzy.category, "uncategorized");
  assert.equal(manifest.state.productPreferences.wrap.category, "uncategorized");
  assert.ok(await second.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  console.log("PASS catalog controls: legacy case increments, stored draft warning, pricing and email, inactive/re-enable, cross-device custom categories and archive.");

  const batchPage = await pageFor("MANAGER", true, 390, 860);
  await go(batchPage, "Catalogue Products");
  await button(batchPage, "批量停用").click();
  const batchPanel = batchPage.getByRole("region", { name: "批量停用商品" });
  const managerSearch = batchPage.getByRole("searchbox", { name: "管理页搜索" });
  await batchPage.getByLabel("管理页供应商").selectOption("Example Drinks");
  await button(batchPanel, "选择全部筛选结果").click();
  await batchPage.getByLabel("管理页供应商").selectOption("");
  await managerSearch.fill("W-100");
  await batchPanel.getByRole("checkbox", { name: "选择停用：Food Wrap · W-100", exact: true }).check();
  await managerSearch.fill("does not match any product");
  await batchPanel.getByText("已选 2 项", { exact: true }).waitFor();
  const review = batchPage.getByRole("dialog", { name: "核对停用名单" });
  const beforeBatchSaves = saves;
  await button(batchPanel, "核对停用名单").click();
  await review.getByRole("listitem").filter({hasText:"COLA 24 x 600 mL"}).waitFor();
  await review.getByRole("listitem").filter({hasText:"Food Wrap"}).waitFor();
  await review.getByText(/已填数量会保留/).waitFor();
  assert.equal(await review.getByRole("listitem").count(),2);
  assert.equal(saves,beforeBatchSaves);
  await button(review, "取消").click();
  await batchPanel.getByText("已选 2 项", { exact: true }).waitFor();
  await button(batchPanel, "核对停用名单").click();
  const confirmBatch = button(review, "确认停用 2 项");
  await shot(batchPage, "手机批量停用核对", false);
  assert.ok(await batchPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  failSave = true;
  await confirmBatch.click();
  await review.getByRole("alert").filter({hasText:"勾选仍在此页"}).waitFor();
  assert.equal(saves,beforeBatchSaves);
  assert.deepEqual(manifest.state.catalog.products.filter(p=>p.inactive).map(p=>p.id),[]);
  failSave = false;
  const beforeBatch = structuredClone(manifest.state);
  await confirmBatch.evaluate(el => { el.click(); el.click(); });
  await batchPage.getByText("已停用 2 项商品。", {exact:true}).waitFor();
  assert.equal(await review.count(),0);
  assert.equal(saves,beforeBatchSaves+1);
  assert.deepEqual(manifest.state.catalog.products.filter(p=>p.inactive).map(p=>p.id).sort(),["fizzy","wrap"]);
  assert.deepEqual(manifest.state.draft,beforeBatch.draft);
  assert.deepEqual(manifest.state.orders,beforeBatch.orders);
  assert.deepEqual(manifest.state.productPhotos,beforeBatch.productPhotos);
  const fresh = await pageFor("OWNER", false);
  await supplier(fresh).selectOption("Example Drinks");
  await draftItem(fresh, "D-CS").getByText(/商品已停用，数量保留/).waitFor();
  assert.equal(await product(fresh,"D-CS").count(),0);
  assert.equal(await button(fresh,"生成订购邮件").isEnabled(),false);
  await go(fresh, "Catalogue Products");
  assert.equal(await button(fresh,"重新启用").count(),2);
  console.log("PASS batch deactivation: filtered selection, exact review, cancel, clear conflict, single save, mobile Manager, and shared history/draft preservation.");
  assert.deepEqual(pageErrors, []);
  console.log("PASS mobile, timezone calendar, no-cost sample, unpriced draft autosave, stale-device protection, manual + XLSX price review, confirmed-only English, and role/file checks.");
} finally {
  await browser?.close();
  server.kill();
  fixture.close();
}
