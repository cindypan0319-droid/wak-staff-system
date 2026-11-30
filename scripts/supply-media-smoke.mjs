import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

const origin = process.env.WAK_SUPPLY_PREVIEW_ORIGIN || "http://127.0.0.1:3010";
const preview = `${origin}/manager/supply-list`;
const ready = (locator) => locator.waitFor({ state: "visible", timeout: 15000 });
const text = (page, value) => ready(page.getByText(value, { exact: false }).first());
const button = (page, name) => page.getByRole("button", { name, exact: typeof name === "string" });
const label = (page, name) => page.getByLabel(name, { exact: true });
const catalogue = (page) => page.getByRole("region", { name: "All products", exact: true });
const editor = (page) => page.getByRole("dialog", { name: "商品资料 / Product details" });
const invoicePhotos = (page) => page.getByRole("region", { name: "Invoice photos", exact: true });

async function fixture(page, name, mimeType) {
  const base64 = await page.evaluate(({ name, mimeType }) => {
    const canvas = document.createElement("canvas");
    canvas.width = 900;
    canvas.height = 1300;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#1e5a9e";
    ctx.font = "bold 50px sans-serif";
    ctx.fillText(name, 40, 90);
    ctx.font = "29px sans-serif";
    for (let row = 0; row < 26; row++) {
      ctx.fillText(`Test label ${row + 1} - BOX 500 g - AUD 11.00`, 50, 155 + row * 40);
    }
    return canvas.toDataURL(mimeType, 0.92).split(",")[1];
  }, { name, mimeType });
  return { name, mimeType, buffer: Buffer.from(base64, "base64") };
}
async function importCatalogue(page) {
  await button(page, "Import").click();
  await button(page, "Import catalogue").click();
  await text(page, "Catalogue saved to this browser.");
  await button(page, "Supply List").click();
}
async function assertImage(page, name, parent = page) {
  const image = parent.getByRole("img", { name, exact: true });
  await ready(image);
  await page.waitForFunction(name => Array.from(document.images).some(img => img.alt === name && img.complete && img.naturalWidth > 0), name);
  return image;
}
async function quota(page, store) {
  await page.evaluate(store => {
    const original = IDBObjectStore.prototype.put;
    window.originalSupplyPut = original;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === store) throw new DOMException("Test browser quota", "QuotaExceededError");
      return original.apply(this, args);
    };
  }, store);
}
const clearQuota = page => page.evaluate(() => { IDBObjectStore.prototype.put = window.originalSupplyPut; });

const browser = await chromium.launch({ channel: "msedge", headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
  context.setDefaultTimeout(12000);
  const page = await context.newPage();
  const errors = [], external = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => {
    if (/^https?:/.test(request.url()) && !request.url().startsWith(origin + "/")) external.push(request.url());
  });
  await page.goto(`${origin}/manifest.json`);
  const jpg = await fixture(page, "invoice-front.jpg", "image/jpeg");
  const png = await fixture(page, "invoice-back.png", "image/png");
  const extra = await fixture(page, "invoice-extra.png", "image/png");
  const legacy = await fixture(page, "legacy-original.png", "image/png");
  await page.evaluate(async base64 => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("wak-supply-local-demo", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("state");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
    const product = { id: "legacy-local-product", supplier: "Extra Foods", code: "LEGACY", name: "Legacy supply",
      unit: "BAG", pack: "1 KG", step: "1", price: null, base: null, revision: null, gst: null, source: [], issues: [] };
    await new Promise((resolve, reject) => {
      const tx = db.transaction("state", "readwrite");
      tx.objectStore("state").put({
        version: 7, catalog: { products: [product], sheets: [] },
        draft: { '["MOOROOLBARK","Extra Foods"]': { note: "Legacy order note", orderNumber: "", lines: {} } },
        methods: { '["Extra Foods"]': { url: "", note: "Legacy supplier note" } },
        orders: [{ id: "legacy-order", store: "MOOROOLBARK", supplier: "Extra Foods", at: "2026-11-01T00:00:00.000Z", note: "Earlier order retained", number: "LEG-1", lines: [] }],
        invoices: [{ id: "legacy-invoice", store: "MOOROOLBARK", supplier: "Extra Foods", kind: "invoice", against: "",
          number: "LEGACY-IMAGE", date: "", category: "", currency: "", total: "", gst: "", digest: "legacy",
          file: new File([bytes], "legacy-original.png", { type: "image/png" }), lines: [], shipping: "0", discount: "0",
          source: "manual", raw: [], scan: "waiting", audit: [] }],
        prices: {}, history: [], aliases: {}, legacy: [],
      }, "current");
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, legacy.buffer.toString("base64"));
  await page.goto(preview);
  await text(page, "Legacy supplier note");
  assert.equal(await label(page, "Order note").inputValue(), "Legacy order note");
  await text(page, "LEG-1");
  await importCatalogue(page);
  await button(page, "Invoices").click();
  await button(page, /^LEGACY-IMAGE · Cost not confirmed/).click();
  await assertImage(page, "legacy-original.png");

  const newInvoiceFiles = label(page, "上传发票照片 / Upload invoice photos files");
  await newInvoiceFiles.setInputFiles({ name: "sample.heic", mimeType: "image/heic", buffer: Buffer.from("not an image") });
  await text(page, "only JPG and PNG photos are supported");
  await newInvoiceFiles.setInputFiles({ name: "too-big.jpg", mimeType: "image/jpeg", buffer: Buffer.alloc(12 * 1024 * 1024 + 1) });
  await text(page, "choose a non-empty photo up to 12 MB");
  await quota(page, "invoice-photos");
  await newInvoiceFiles.setInputFiles([jpg, png]);
  await text(page, "Browser storage is full");
  await text(page, "Photo save failed. Existing data is unchanged.");
  assert.equal(await button(page, /^invoice-front.jpg · Cost not confirmed/).count(), 0);
  await clearQuota(page);
  await button(page, "Retry saving photos").click();
  await text(page, "Photos saved. Automatic recognition has not run.");
  await assertImage(page, jpg.name, invoicePhotos(page));
  await assertImage(page, png.name, invoicePhotos(page));
  assert.equal(await button(page, "Confirm cost").isDisabled(), true);
  await button(page, "Preview simulated OCR (no upload)").click();
  await text(page, "No attachment was sent or read by OCR.");
  await text(page, "Simulation cannot confirm this invoice");
  assert.equal(await button(page, "Confirm cost").isDisabled(), true);
  await button(page, "Clear simulated values and enter manually").click();
  assert.equal(await label(page, "Invoice / credit number").filter({ visible: true }).inputValue(), "");
  await button(page, "Rotate invoice-front.jpg").click();
  await text(page, "Invoice photos updated.");
  await button(page, "Move invoice-back.png earlier").click();
  await text(page, "1. invoice-back.png");
  await label(page, "Add photos to this invoice camera").setInputFiles(extra);
  await text(page, "Invoice photos · 3");
  await button(page, "Remove invoice-extra.png").click();
  await button(page, "Confirm remove invoice-extra.png").click();
  await text(page, "Invoice photos · 2");
  await page.reload();
  await button(page, "Invoices").click();
  await button(page, /^invoice-back.png · Cost not confirmed/).click();
  await text(page, "1. invoice-back.png");
  assert.match(await (await assertImage(page, jpg.name, invoicePhotos(page))).getAttribute("style"), /90deg/);
  await button(page, "Preview invoice-front.jpg").click();
  const invoiceView = page.getByRole("dialog", { name: jpg.name });
  await assertImage(page, jpg.name, invoiceView);
  const originalUrl = await invoiceView.getByRole("link", { name: "Open full-size file for zoom" }).getAttribute("href");
  assert.equal(await page.evaluate(async url => (await (await fetch(url)).blob()).size, originalUrl), jpg.buffer.length);
  await invoiceView.getByRole("button", { name: "Close" }).click();
  await newInvoiceFiles.setInputFiles([{ ...jpg, name: "duplicate.jpg" }, png]);
  await text(page, "already recorded on an invoice");
  assert.equal(await button(page, /^invoice-back.png · Cost not confirmed/).count(), 1);
  await button(page, "Cost Preview").click();
  await text(page, "AUD 0.00");
  await button(page, "Invoices").click();
  await button(page, /^invoice-back.png · Cost not confirmed/).click();
  assert.equal(await label(page, "Invoice / credit number").filter({ visible: true }).isEditable(), true);
  for (const [name, value] of [["Invoice / credit number", "PHOTO-1"], ["Document date", "2026-11-29"], ["Currency (AUD)", "AUD"], ["Cost category", "Food"], ["Total incl. GST", "11"], ["Total GST", "1"]]) {
    await label(page, name).filter({ visible: true }).fill(value);
  }
  await page.getByRole("checkbox", { name: /acknowledge the unresolved reconciliation/ }).check();
  await button(page, "Confirm cost").dblclick();
  await text(page, "Cost confirmed in the local report.");
  await button(page, "Cost Preview").click();
  await text(page, "AUD 11.00");
  console.log("PASS version-1 upgrade, real JPG/PNG multi-photo invoice, quota rollback, rotation/order/removal, original persisted, OCR off, one confirmed cost");

  const front = await fixture(page, "box-front.jpg", "image/jpeg");
  const back = await fixture(page, "box-label.png", "image/png");
  const replacement = await fixture(page, "replaced-label.png", "image/png");
  await button(page, "Supply List").click();
  await label(page, "Search products").fill("ANT039");
  await catalogue(page).getByRole("button", { name: "Add photos ANT039", exact: true }).click();
  await label(page, "选择商品照片 / Choose product photos files").setInputFiles([front, back]);
  await text(page, "Photos ready. Save product details");
  await label(page, "中文别名 / Chinese alias").fill("天妇罗鱼块");
  await label(page, "长期商品备注 / Long-term product note").fill("放在蓝色冰柜。认准白底标签，可用同规格鱼块替代。");
  await button(page, "Use box-label.png as cover").click();
  await label(page, "Replace box-label.png").setInputFiles(replacement);
  await ready(editor(page).getByText("replaced-label.png · Cover", { exact: false }));
  await button(page, "Move replaced-label.png earlier").click();
  await button(page, "保存商品资料 / Save product details").click();
  await text(page, "Product details saved in this browser.");
  await assertImage(page, replacement.name, catalogue(page));
  await catalogue(page).getByRole("button", { name: "View product photo ANT039" }).click();
  await assertImage(page, replacement.name, page.getByRole("dialog", { name: replacement.name }));
  await page.getByRole("dialog", { name: replacement.name }).getByRole("button", { name: "Close" }).click();
  assert.equal(await catalogue(page).getByLabel("Quantity ANT039", { exact: true }).inputValue(), "");
  await catalogue(page).getByLabel("Quantity ANT039", { exact: true }).fill("2");
  await catalogue(page).getByLabel("Note ANT039", { exact: true }).fill("Temporary order note");
  await button(page, "Save draft").click();
  await text(page, "Draft saved.");
  await page.reload();
  await label(page, "Search products").fill("蓝色冰柜");
  assert.equal(await catalogue(page).getByRole("article").count(), 1);
  await label(page, "Search products").fill("天妇罗鱼块");
  await assertImage(page, replacement.name, catalogue(page));
  assert.equal(await label(page, "Draft note ANT039").inputValue(), "Temporary order note");
  await importCatalogue(page);
  await label(page, "Search products").fill("天妇罗鱼块");
  await assertImage(page, replacement.name, catalogue(page));
  await catalogue(page).getByRole("button", { name: "Edit product details ANT039" }).click();
  await quota(page, "product-photos");
  await label(page, "中文别名 / Chinese alias").fill("未保存的别名");
  await button(page, "Rotate replaced-label.png").click();
  await button(page, "保存商品资料 / Save product details").click();
  await ready(editor(page).getByText("Save failed. Previously saved details are unchanged.", { exact: false }));
  assert.equal(await label(page, "中文别名 / Chinese alias").inputValue(), "未保存的别名");
  await clearQuota(page);
  await editor(page).getByRole("button", { name: "Close" }).click();
  await button(page, "Discard product edits").click();
  await text(page, "天妇罗鱼块");
  console.log("PASS product multi-image cover/replacement/order, independent draft notes, Chinese search, refresh, reimport and quota rollback");

  await button(page, "Product Backup").click();
  const downloaded = page.waitForEvent("download");
  await button(page, "Download product backup").click();
  const download = await downloaded;
  const backup = { name: download.suggestedFilename(), mimeType: "application/octet-stream", buffer: await readFile(await download.path()) };
  await button(page, "Supply List").click();
  await label(page, "Search products").fill("ANT039");
  await catalogue(page).getByRole("button", { name: "Edit product details ANT039" }).click();
  await label(page, "中文别名 / Chinese alias").fill("现在的别名");
  await button(page, "Remove box-front.jpg").click();
  await button(page, "Confirm remove box-front.jpg").click();
  await button(page, "保存商品资料 / Save product details").click();
  await text(page, "Product details saved in this browser.");
  await button(page, "Product Backup").click();
  await label(page, "Preview product backup").setInputFiles(backup);
  await text(page, "Existing details differ");
  assert.equal(await button(page, "Restore 0 selected products").isDisabled(), true);
  await page.getByRole("checkbox", { name: /Replace this product’s local details/ }).check();
  await button(page, "Restore 1 selected products").click();
  await text(page, "Restored details for 1 products.");

  const emptyContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const clean = await emptyContext.newPage();
  await clean.goto(preview);
  await importCatalogue(clean);
  await button(clean, "Product Backup").click();
  await label(clean, "Preview product backup").setInputFiles(backup);
  await text(clean, "Ready to restore");
  await button(clean, "Restore 1 selected products").click();
  await text(clean, "Restored details for 1 products.");
  await button(clean, "Supply List").click();
  await label(clean, "Search products").fill("蓝色冰柜");
  await assertImage(clean, replacement.name, catalogue(clean));
  await catalogue(clean).getByRole("button", { name: "Edit product details ANT039" }).click();
  await assertImage(clean, front.name, editor(clean));
  assert.equal(await label(clean, "中文别名 / Chinese alias").inputValue(), "天妇罗鱼块");
  assert.equal(await clean.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await emptyContext.close();
  console.log("PASS backup conflict default keep, explicit replacement, new-browser restore with product ID and cover");

  const manualName = "Kitchen bench spray";
  const manualSupplier = "Local preview test supplier";
  const manualSku = "QA-MANUAL-01";
  const manualImage = await fixture(page, "manual-product-label.png", "image/png");
  const addProduct = () => button(page, "＋添加商品 / Add product").click();
  const saveProduct = () => button(page, "保存商品资料 / Save product details").click();
  const catalogueField = name => label(page.getByRole("dialog"), name);
  const manualCard = (target = page) => catalogue(target).getByRole("article", { name: manualName, exact: true });
  const closeEditor = async () => {
    await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
    await button(page, "Discard product edits").click();
  };
  await button(page, "Supply List").click();
  await addProduct();
  await label(page, "Product supplier").selectOption("__new__");
  await label(page, "New supplier name").fill(manualSupplier);
  await label(page, "Product name").fill(manualName);
  await label(page, "Product SKU (optional)").fill(manualSku);
  await label(page, "Pack / specification").fill("750 mL");
  await catalogueField("Purchase unit").fill("BTL");
  await catalogueField("Quantity increment").fill("0.5");
  await label(page, "Product catalogue category").selectOption("supplies");
  await label(page, "Reference currency").fill("AUD");
  await label(page, "Reference GST basis").selectOption("gross");
  await label(page, "Reference price").fill("0");
  await saveProduct();
  await text(page, "Enter a positive reference price or leave it blank.");
  await label(page, "Reference price").fill("");
  await label(page, "中文别名 / Chinese alias").fill("厨房台面喷雾");
  await label(page, "长期商品备注 / Long-term product note").fill("蓝色瓶盖");
  await label(page, "选择商品照片 / Choose product photos files").setInputFiles(manualImage);
  await text(page, "Photos ready.");
  await saveProduct();
  await text(page, "Product added to the supplier catalogue.");
  assert.equal(await label(page, "Supplier").inputValue(), manualSupplier);
  await ready(manualCard().getByText("Price unknown"));
  await assertImage(page, manualImage.name, manualCard());
  await button(manualCard(), `Increase ${manualSku}`).click();
  assert.equal(await label(page, `Draft quantity ${manualSku}`).inputValue(), "0.5");
  await button(page, "Save draft").click();
  await text(page, "Draft saved.");
  await page.reload();
  await label(page, "Supplier").selectOption(manualSupplier);
  await ready(manualCard().getByText("厨房台面喷雾"));
  assert.equal(await label(page, `Draft quantity ${manualSku}`).inputValue(), "0.5");
  await button(manualCard(), "编辑采购商品 / Edit catalogue product").click();
  assert.equal(await label(page, "Reference currency").inputValue(), "AUD");
  assert.equal(await label(page, "Reference GST basis").inputValue(), "gross");
  await label(page, "Reference price").fill("8.55");
  await label(page, "长期商品备注 / Long-term product note").fill("蓝色瓶盖，放在清洁柜");
  await saveProduct();
  await text(page, "Product updated in this browser.");
  await ready(manualCard().getByText("8.55 AUD", { exact: false }));

  await addProduct();
  await label(page, "Product name").fill("Conflicting spray");
  await label(page, "Product SKU (optional)").fill(manualSku.toLowerCase());
  await text(page, "This supplier already has SKU");
  await saveProduct();
  await text(page, "Choose a different SKU.");
  await label(page, "Product SKU (optional)").fill("");
  await label(page, "Product name").fill(manualName);
  await label(page, "Pack / specification").fill("750 mL");
  await text(page, "Possible duplicate:");
  await saveProduct();
  await text(page, "Review the possible duplicate");
  await closeEditor();
  await importCatalogue(page);
  await ready(manualCard().getByText("蓝色瓶盖，放在清洁柜"));
  await assertImage(page, manualImage.name, manualCard());

  await button(page, "Mark as ordered").click();
  await text(page, "Order snapshot saved.");
  await button(manualCard(), "编辑采购商品 / Edit catalogue product").click();
  await page.getByRole("checkbox", { name: "Make product inactive" }).check();
  await saveProduct();
  await text(page, "Product updated in this browser.");
  assert.equal(await manualCard().count(), 0);
  await page.getByRole("checkbox", { name: "Show inactive products" }).check();
  await ready(button(page, `Edit or reactivate ${manualName}`));
  assert.equal(await page.getByText("No orders marked yet.", { exact: true }).count(), 0);

  await button(page, "Product Backup").click();
  const manualDownloaded = page.waitForEvent("download");
  await button(page, "Download product backup").click();
  const manualDownload = await manualDownloaded;
  const manualBackup = { name: manualDownload.suggestedFilename(), mimeType: "application/octet-stream", buffer: await readFile(await manualDownload.path()) };
  const manualContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const restored = await manualContext.newPage();
  await restored.goto(preview);
  await button(restored, "Product Backup").click();
  await label(restored, "Preview product backup").setInputFiles(manualBackup);
  await text(restored, "Ready to restore");
  await button(restored, "Restore 1 selected products").click();
  await text(restored, "Restored details for 1 products.");
  await button(restored, "Supply List").click();
  await label(restored, "Supplier").selectOption(manualSupplier);
  await restored.getByRole("checkbox", { name: "Show inactive products" }).check();
  await button(restored, `Edit or reactivate ${manualName}`).click();
  await assertImage(restored, manualImage.name, restored.getByRole("dialog"));
  assert.equal(await label(restored, "Product SKU (optional)").inputValue(), manualSku);
  assert.equal(await label(restored, "Reference price").inputValue(), "8.55");
  assert.equal(await label(restored, "长期商品备注 / Long-term product note").inputValue(), "蓝色瓶盖，放在清洁柜");
  await restored.getByRole("checkbox", { name: "Make product inactive" }).uncheck();
  await button(restored, "保存商品资料 / Save product details").click();
  await text(restored, "Product updated in this browser.");
  await assertImage(restored, manualImage.name, manualCard(restored));
  assert.equal(await restored.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await manualContext.close();
  await button(page, "Full Backup").click();
  const fullDownloadEvent = page.waitForEvent("download");
  await button(page, "Download full procurement backup").click();
  const fullDownload = await fullDownloadEvent;
  const fullBackup = { name: fullDownload.suggestedFilename(), mimeType: "application/octet-stream",
    buffer: await readFile(await fullDownload.path()) };
  await label(page, "Preview a WAK full backup (no upload)").setInputFiles(fullBackup);
  await text(page, "Preview only. No records or files have been uploaded.");
  await text(page, "invoices (1 confirmed)");
  assert.equal(await button(page, "Download reviewed copy").isDisabled(), true);
  await page.getByText(/^Product · \d+$/).click();
  await page.getByRole("checkbox", { name: /Legacy supply/ }).check();
  const reviewedEvent = page.waitForEvent("download");
  await button(page, "Download reviewed copy").click();
  const reviewedDownload = await reviewedEvent;
  await label(page, "Preview a WAK full backup (no upload)").setInputFiles({
    name: reviewedDownload.suggestedFilename(), mimeType: "application/octet-stream", buffer: await readFile(await reviewedDownload.path()),
  });
  await text(page, "0 invoices (0 confirmed)");
  await page.reload();
  await button(page, "Cost Preview").click();
  await text(page, "AUD 11.00");
  console.log("PASS full browser backup includes purchase/invoice files and local preview does not write or upload");
  assert.deepEqual(external, []);
  assert.deepEqual(errors, []);
  console.log("PASS manual product create/edit, duplicate checks, mobile photo, draft and reload, Excel reimport, deactivation and backup restore; no external requests/runtime errors");
} finally {
  await browser.close();
}
