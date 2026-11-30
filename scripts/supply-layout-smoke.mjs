// Run against a production build compiled with the same loopback URL below. No live data.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";

const app = "http://127.0.0.1:4262";
const backend = "http://127.0.0.1:4263";
const store = "MOOROOLBARK";
const siteIp = (await readFile("lib/server/storeAccess.ts", "utf8")).match(/ALLOWED_STORE_IPS\s*=\s*\["([\d.]+)"/)[1];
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
].map(([id, code, name, pack, unit, price, supplier = "Example Foods"]) => ({ id, code, name, pack, unit, supplier, step: "1",
  price: price ? { amount: price, currency: "AUD", basis: "net", effective: null } : null, source: [], issues: [] }));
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
    cutoff: { mode: "relative", daysBefore: "1", weekday: 1, time: "14:00" },
    minimum: "200", amountBasis: "net", amountCurrency: "AUD", minQuantity: "3", minUnit: "CTN" } },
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
          token_type: "bearer", expires_at: Math.floor(Date.now() / 1000) + 3600, expires_in: 3600, user }));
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
  const shot = async (page, suffix) => {
    if (output) {
      await mkdir(output, { recursive: true });
      await page.evaluate(() => {
        document.activeElement?.blur();
        window.scrollTo({ top: 0, behavior: "instant" });
      });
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
  await owner.getByLabel("Ordering website").waitFor();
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
  assert.equal(await button(owner, "标记已下单").isDisabled(), true);
  await desktopDraft.getByText(/整单最少 3 CTN，当前 2/).waitFor();
  await desktopDraft.getByText("复制清单与其他下单方式", { exact: true }).click();
  assert.equal(await button(owner, "复制清单").isDisabled(), true);
  assert.equal(await button(owner, "打开供应商网站 ↗").isDisabled(), true);
  await desktopDraft.getByText("复制清单与其他下单方式", { exact: true }).click();
  await search(owner).fill("");
  await owner.getByRole("combobox", { name: "按分类筛选" }).selectOption("all");
  assert.equal(await quantity(owner, "炸鱼片").inputValue(), "1");
  await shot(owner, "桌面");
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
  assert.equal(saves, 0);
  failSave = false;
  await button(owner, "保存后离开").click();
  await owner.waitForURL("**/staff/home");
  assert.equal(saves, 1);
  assert.equal(manifest.state.draft[foods].lines.fish.qty, "1");
  assert.equal(manifest.state.draft[packaging].lines.wrap.qty, "1");
  await owner.goto(app + "/manager/supply-list");
  await button(owner, "增加数量：炸鱼片").click();
  await home(owner).click();
  await button(owner, "直接离开").click();
  await owner.waitForURL("**/staff/home");
  assert.equal(saves, 1);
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
  await shot(manager, "手机草稿");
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
  await draftQty.fill("1");
  await draftQty.press("Enter");
  assert.equal(await button(drawer, "重新生成邮件").isDisabled(), true);
  const saveBox = await button(drawer, "保存草稿").boundingBox();
  assert.ok(saveBox && saveBox.y + saveBox.height <= 844, "draft actions stay in the mobile viewport");
  await button(drawer, "收起").click();
  await drawer.waitFor({ state: "hidden" });
  const twoUsers = await Promise.all([pageFor("STAFF", true), pageFor("MANAGER", false)]);
  for (const denied of twoUsers) {
    await denied.getByText("This account or network does not have access to Supplier Ordering.").waitFor();
    assert.equal(await search(denied).count(), 0);
  }
  assert.equal((await fetch(app + "/api/supply/file")).status, 401);
  assert.deepEqual(pageErrors, []);
  console.log("PASS mobile and roles: quantity, selected filter, private photo, unified editor, protected price, drawer, Staff/off-site/anonymous checks, no runtime exceptions.");
} finally {
  await browser?.close();
  server.kill();
  fixture.close();
}
