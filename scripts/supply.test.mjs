import assert from "node:assert/strict";
import { draftSaveIssue, draftsBeforeLeaving } from "../lib/supply/draft-review.ts";
import { test } from "node:test";
import { emptyData, emptyDraft, key, quantity, estimate, snapshot, approveCost, comparePrice, duplicateCosts, matchProduct, mergeCatalog, totalCost } from "../lib/supply/model.ts";
import { readCatalog } from "../lib/supply/catalog.ts";
import { deliveryCheck, deliveryCutoffAt, minimumOrderBlocks, orderRuleMessages, possibleDelivery, requestedDeliveryIssue } from "../lib/supply/delivery.ts";
import { emailFingerprint, insertEmailRequest, makeOrderEmail, orderEmailItems, sampleOrderEmail } from "../lib/supply/order-email.ts";
import { referenceCandidates, updateReferencePrices } from "../lib/supply/reference-prices.ts";
import { parsePriceText, readPriceTable } from "../lib/supply/price-list.ts";
import { purchaseUnitLabel } from "../lib/supply/unit-label.ts";
import { prepareWorkspaceWrite } from "../lib/supply/store-validation.ts";
import { supplierSettingsIssues, supplierSettingsReport } from "../lib/supply/supplier-settings.ts";
import { invoiceOrderCandidates, invoiceOrderDiff, invoiceOrderReviewError } from "../lib/supply/invoice-orders.ts";
import { mockInvoiceOcr, recognizePdfText } from "../lib/supply/recognition.ts";
import { conflictingDrafts, restoreDraft, storeInventory, transferStore } from "../lib/supply/stores.ts";
import { measureStock, outstanding, purchaseHistory, recordReceipt, stockItem, suggestOrder, uniqueOrders } from "../lib/supply/stock.ts";
import { effectiveCategory, groupCategories, suggestCategory } from "../lib/supply/categories.ts";
import { compareProducts, purchaseFrequency } from "../lib/supply/frequency.ts";
import { findProductDuplicate, validateManualProduct } from "../lib/supply/manual-products.ts";
import { createProductBackup, previewProductBackup, readProductBackup, restoreProductBackup } from "../lib/supply/product-backup.ts";
import exceljs from "exceljs";

const { Workbook } = exceljs;

const manualInput = {
  id: "1a6fac0c-8dd2-4d60-abfe-3dcadaeb6bca", supplier: "Demo supplier", code: "MAN-01", name: "Teriyaki sauce",
  pack: "750 mL", unit: "BTL", step: "1", amount: "", currency: "AUD", basis: "net", effective: "", inactive: false,
};

test("legacy supplier summary preserves two-day midnight, blank lead, quantity and dormant AUD/GST terms", () => {
  const profile = { url: "", note: "", cadence: "on_demand", lead: "", dayType: "business",
    cutoff: { mode: "relative", daysBefore: "2", time: "00:00", weekday: 1 }, minQuantity: "10", minUnit: "CTN",
    minQuantityScope: "order", amountCurrency: "AUD", amountBasis: "net" };
  const now = new Date("2026-12-01T03:00:00Z");
  const report = supplierSettingsReport(profile, [], now);
  assert.match(report.schedule, /另约/);
  assert.match(report.example, /2026-12-04（周五）.*2026-12-02（周三） 00:00 起/);
  assert.match(report.quantity, /整单至少 10 CTN（箱）/);
  assert.match(report.savedAmountTerms, /AUD、不含 GST/);
  assert.ok(report.pending.some(item => item.includes("提前期天数")));
  assert.deepEqual(supplierSettingsIssues(profile), {});
  assert.equal(requestedDeliveryIssue(profile, "2026-12-04", new Date("2026-12-01T12:59:00Z")), null);
  assert.match(requestedDeliveryIssue(profile, "2026-12-04", new Date("2026-12-01T13:00:00Z")), /已过截单/);
  assert.equal(profile.cutoff.daysBefore, "2");
  const partialCutoff = { ...profile, cutoff: { ...profile.cutoff, time: "14:" } };
  assert.equal(deliveryCutoffAt(partialCutoff, "2026-12-04"), null);
  assert.match(supplierSettingsReport(partialCutoff, [], now).example, /截单时间尚不能算出/);
});

test("confirmed repeating weeks and scope use only exact purchase units; freight and explicit no minimum remain separate", () => {
  const profile = { url: "", note: "", cadence: "fortnightly", repeatWeeks: 3, days: [5], anchor: "2026-12-04",
    cutoff: { mode: "day_before_end", daysBefore: "", weekday: -1, time: "" }, minimumMode: "quantity", minQuantity: "10", minUnit: "CTN",
    minQuantityScope: "group", minProductIds: ["boxed", "boxed-2"], minimum: "900", amountCurrency: "AUD", amountBasis: "net",
    freightMode: "charged", freight: "20", freeAt: "200", freightBasis: "gross", freightCurrency: "NZD" };
  const day = new Date("2026-12-01T03:00:00Z");
  assert.equal(requestedDeliveryIssue(profile, "2026-12-04", day), null);
  assert.match(requestedDeliveryIssue(profile, "2026-12-18", day), /周期/);
  assert.equal(requestedDeliveryIssue(profile, "2026-12-25", day), null);
  const priced = { amount: "12", currency: "AUD", basis: "net", effective: null };
  const line = (id, qty, unit) => ({ id, qty, unit, step: "1", price: priced, issues: [] });
  const draft = [line("boxed", "8", "CTN"), line("other", "30", "CTN"), line("bag", "200", "BAG")];
  assert.match(minimumOrderBlocks(profile, draft, "2026-12-04", day, "zh")[0], /当前 8/);
  assert.deepEqual(minimumOrderBlocks(profile, [...draft, line("boxed-2", "2", "CTN")], "", day), []);
  assert.deepEqual(minimumOrderBlocks({ ...profile, minimumMode: "none" }, draft, "", day), []);
  assert.match(supplierSettingsReport({ ...profile, minimumMode: "none" }, [], day).minimumNote, /不设最低/);
  assert.match(supplierSettingsReport({ ...profile, minimumMode: "unknown" }, [], day).minimumNote, /暂不确定/);
  const hints = orderRuleMessages(profile, draft, "", day);
  assert.ok(hints.some(hint => hint.includes("free-freight threshold")));
  assert.deepEqual(supplierSettingsIssues({ ...profile, minUnit: "", email: "x@", orderChannels: ["email"] }),
    { email: "邮箱格式不正确，请核对地址。", minUnit: "请选择最低数量单位。" });
});

test("save before leaving keeps existing drafts, saves all edited suppliers, and rejects invalid edits atomically", () => {
  const data = emptyData(), store = "MOOROOLBARK";
  const fish = validateManualProduct(manualInput);
  const other = validateManualProduct({ ...manualInput, id: "other", supplier: "Second supplier", step: "1" });
  data.catalog.products = [fish, other];
  const fishScope = key(store, fish.supplier), otherScope = key(store, other.supplier);
  const existingScope = key(store, "Other saved supplier");
  data.draft[existingScope] = { ...emptyDraft(), note: "Keep this" };
  const first = { ...emptyDraft(), lines: { [fish.id]: { qty: "2", note: "Keep note" } }, requestedDelivery: "2026-12-03" };
  const second = { ...emptyDraft(), lines: { [other.id]: { qty: "4", note: "" } } };
  const now = new Date("2026-12-01T01:00:00Z");
  const merged = draftsBeforeLeaving(data, store, { [fishScope]: first, [otherScope]: second }, now);
  assert.equal(merged.draft[fishScope], first);
  assert.equal(merged.draft[otherScope], second);
  assert.equal(merged.draft[existingScope], data.draft[existingScope]);
  assert.throws(() => draftsBeforeLeaving(data, store, {
    [fishScope]: first, [otherScope]: { ...second, lines: { [other.id]: { qty: "2.5", note: "" } } },
  }, now), /Second supplier/);
  assert.throws(() => draftsBeforeLeaving(data, store, { [fishScope]: { ...first, requestedDelivery: "2026-02-31" } }), /送货日期/);
  assert.throws(() => draftsBeforeLeaving(data, store, { [key("OTHER", fish.supplier)]: first }), /门店/);
  assert.deepEqual(Object.keys(data.draft), [existingScope]);
});

test("midnight before delivery means all of the previous Melbourne day in both daylight and standard time", () => {
  const cutoff = { mode: "day_before_end", daysBefore: "1", weekday: 1, time: "14:00" };
  const profile = { url: "", note: "", cadence: "weekly", days: [5], lead: "1", dayType: "calendar", cutoff };
  for (const [friday, utc] of [["2026-12-04", "2026-12-03T13:00:00.000Z"], ["2026-06-12", "2026-06-11T14:00:00.000Z"]]) {
    const boundary = new Date(utc);
    assert.equal(deliveryCutoffAt(profile, friday).toISOString(), utc);
    assert.equal(requestedDeliveryIssue(profile, friday, new Date(boundary.getTime() - 60_000)), null);
    assert.match(requestedDeliveryIssue(profile, friday, boundary), /已过截单.*00:00/);
  }
  const thursday = new Date("2026-12-03T12:59:00Z");
  assert.match(requestedDeliveryIssue(profile, "2026-12-03", thursday), /不送货/);
  assert.match(requestedDeliveryIssue(undefined, "2026-12-02", thursday), /已过去/);
  assert.equal(requestedDeliveryIssue(undefined, "2026-12-04", thursday), null);
  assert.equal(deliveryCheck(undefined, "2026-12-04", thursday).known, false);
  assert.equal(deliveryCutoffAt({ ...profile, cutoff: { ...cutoff, mode: "relative", time: "00:00" } }, "2026-12-04").toISOString(),
    "2026-12-02T13:00:00.000Z", "legacy rules are not reinterpreted");
});

test("drafts with missing prices save independently of thresholds, but past or missed dates are rejected on the server", () => {
  const data = emptyData(), store = "MOOROOLBARK", now = new Date("2026-12-04T02:00:00Z");
  const product = validateManualProduct(manualInput);
  data.catalog.products = [product];
  data.methods[key(product.supplier)] = { url: "", note: "", minimum: "200", amountBasis: "net", cadence: "weekly", days: [5] };
  const scope = key(store, product.supplier);
  const draft = { ...emptyDraft(), lines: { [product.id]: { qty: "1", note: "" } } };
  assert.equal(draftSaveIssue(data, store, product.supplier, draft, now), null);
  const manifest = (drafts = {}) => ({ state: { ...data, draft: drafts }, assets: [] });
  assert.doesNotThrow(() => prepareWorkspaceWrite(manifest(), manifest({ [scope]: draft }), "MANAGER", "id", false, now.toISOString(), store));
  const past = { ...draft, requestedDelivery: "2026-12-03" };
  assert.throws(() => prepareWorkspaceWrite(manifest(), manifest({ [scope]: past }), "MANAGER", "id", false, now.toISOString(), store), /已过去/);
  assert.doesNotThrow(() => prepareWorkspaceWrite(manifest({ [scope]: past }), manifest({ [scope]: past }), "MANAGER", "id", false, now.toISOString(), store),
    "an old unedited draft is preserved and doesn't block unrelated changes");
});

test("reference prices are keyed by supplier and SKU; blank, repeated and older changes cannot replace prices or snapshots", () => {
  const data = emptyData(), store = "MOOROOLBARK", now = new Date("2026-12-01T00:00:00Z");
  const product = validateManualProduct({ ...manualInput, amount: "10", effective: "2026-11-01" });
  const sameCode = { ...product, id: "other", supplier: "Second supplier" };
  data.catalog.products = [product, sameCode];
  data.orders = [snapshot(data, store, product.supplier, { ...emptyDraft(), lines: { [product.id]: { qty: "1", note: "" } } }, "order", now.toISOString())];
  assert.deepEqual(referenceCandidates(data.catalog.products, product.supplier, product.code, "").candidates, [product]);
  assert.equal(referenceCandidates(data.catalog.products, product.supplier, "", product.name).exact, false);
  assert.equal(referenceCandidates([...data.catalog.products, { ...product, id: "duplicate" }], product.supplier, product.code, "").exact, false);
  const result = readPriceTable(parsePriceText("商品编码,商品名称,单价,购买单位,币种,GST 口径,生效日期\nMAN-01,\"Sauce, large\",12.50,BTL,AUD,未含GST,2026-11-10\nSECOND,Blank,,BOX,AUD,net,2026-11-10"), "CSV", product.supplier);
  assert.equal(result[0].name, "Sauce, large");
  assert.equal(result[1].amount, "");
  const request = { ...result[0], productId: product.id, basis: "net" };
  const apply = (rows, previous = data) => updateReferencePrices(previous, store, rows, { kind: "list", label: "manual.csv" }, "owner-id", now);
  assert.throws(() => apply([{ ...request, amount: "" }]), /空白/);
  assert.throws(() => apply([{ ...request, amount: "0" }]), /大于零/);
  assert.throws(() => apply([{ ...request, effective: "2026-10-01" }]), /早于/);
  assert.throws(() => apply([request, request]), /不重复/);
  const next = { ...data, ...apply([request]) };
  assert.equal(next.prices[key(store, product.id)].amount, "12.50");
  assert.equal(next.referencePriceHistory[0].reviewer, "owner-id");
  assert.equal(next.referencePriceHistory[0].source.label, "manual.csv");
  assert.equal(next.orders[0].lines[0].price.amount, "10");
  assert.throws(() => apply([request], next), /没有需要更新/);
});

test("example email is non-ordering; actual mail retains original names and inserts only confirmed text", () => {
  const profile = { url: "", note: "", minimum: "999", orderEmail: { fromEmail: "example@example.test", cc: "sample@example.test",
    subject: "Order {reference}", body: "For {deliveryDate}", thanks: "Many thanks.", itemsPosition: "before_details" } };
  const sample = sampleOrderEmail("Example", profile);
  assert.match(sample.subject, /EXAMPLE-ONLY/);
  assert.match(sample.body, /\[EXAMPLE\]/);
  assert.doesNotMatch(sample.body, /Reference only/);
  const product = validateManualProduct(manualInput);
  const lines = [{ ...product, qty: "2", note: "No substitutes" }];
  const draft = { ...emptyDraft(), orderNumber: "real", specialRequest: { chinese: "不要换品牌", english: "Do not substitute the brand." } };
  const mail = makeOrderEmail("Example", draft, lines, profile, false);
  assert.match(mail.body, /Teriyaki sauce.*750 mL.*2 BTL.*No substitutes/);
  assert.doesNotMatch(mail.body, /Do not substitute the brand/);
  const inserted = insertEmailRequest(mail.body, orderEmailItems(lines, false), draft.specialRequest.english, undefined, "items");
  assert.ok(inserted.indexOf("Teriyaki sauce") < inserted.indexOf("Do not substitute the brand") && inserted.indexOf("Do not substitute the brand") < inserted.indexOf("Many thanks."));
  assert.equal(purchaseUnitLabel("BTL"), "BTL（瓶）");
  assert.equal(purchaseUnitLabel("JAR"), "JAR（罐）");
  assert.equal(purchaseUnitLabel("BKT"), "BKT（桶）");
  assert.equal(purchaseUnitLabel("CTN"), "CTN（箱）");
  assert.equal(purchaseUnitLabel("BAG"), "BAG（袋）");
  assert.equal(purchaseUnitLabel("CRATE 2"), "CRATE 2");
});

test("manual catalogue validates prices, rate terms and supplier-scoped duplicates", () => {
  const manual = validateManualProduct(manualInput);
  assert.equal(manual.origin, "manual");
  assert.equal(manual.price, null);
  assert.deepEqual(manual.referenceTerms, { currency: "AUD", basis: "net" });
  assert.throws(() => validateManualProduct({ ...manualInput, amount: "0" }), /positive reference price/);
  assert.throws(() => validateManualProduct({ ...manualInput, step: "0" }), /positive quantity increment/);
  assert.equal(findProductDuplicate([manual], { ...manual, id: "other", code: "man-01" })?.type, "code");
  assert.equal(findProductDuplicate([manual], { ...manual, id: "other", code: "" })?.type, "possible");
  assert.equal(findProductDuplicate([manual], { ...manual, id: "other", code: "", pack: "1 L" }), null);
  assert.equal(findProductDuplicate([manual], { ...manual, id: "other", supplier: "Another supplier" }), null);
});

test("manual ID and user fields survive Excel import and deactivation preserves history", () => {
  const state = emptyData();
  const manual = validateManualProduct({ ...manualInput, amount: "5.55" });
  const draft = { ...emptyDraft(), lines: { [manual.id]: { qty: "2", note: "Order-only note" } } };
  state.catalog = mergeCatalog({ products: [manual], sheets: [] }, { products: [
    { ...manual, id: "excel", origin: undefined, name: "Imported conflicting SKU" },
    { ...manual, id: "additional", code: "NEW", origin: undefined },
  ], sheets: [] });
  assert.deepEqual(state.catalog.products.map(p => p.id), [manual.id, "additional"]);
  state.orders.push(snapshot(state, "A", manual.supplier, draft, "one", "2026-11-03"));
  const edited = validateManualProduct({ ...manualInput, name: "New name", inactive: true }, manual);
  assert.equal(edited.id, manual.id);
  state.catalog.products[0] = edited;
  assert.throws(() => snapshot(state, "A", manual.supplier, draft, "two", "2026-11-03"), /inactive products/);
  assert.equal(state.orders[0].lines[0].price.amount, "5.55");
  assert.equal(state.orders[0].lines[0].name, manual.name);
});

test("backup restores manual products and previews duplicates without overwriting live data", async () => {
  const state = emptyData();
  const manual = validateManualProduct({ ...manualInput, inactive: true });
  state.catalog.products = [manual];
  state.productPreferences = { [manual.id]: { category: "sauces" } };
  const { file, count } = await createProductBackup(state);
  assert.equal(count, 1, "a manual product with no photo or notes is still exported");
  const rows = await readProductBackup(file);
  const blank = emptyData();
  const result = await restoreProductBackup(blank, rows, new Set());
  assert.equal(result.restored, 1);
  assert.deepEqual(result.data.catalog.products[0], manual);
  assert.equal(result.data.productPreferences[manual.id].category, "sauces");
  assert.equal(previewProductBackup(result.data, rows)[0].state, "same");
  const existing = emptyData();
  existing.catalog.products = [{ ...manual, id: "different-id" }];
  assert.equal(previewProductBackup(existing, rows)[0].state, "blocked");
  assert.equal((await restoreProductBackup(existing, rows, new Set([manual.id]))).restored, 0);
  const noSku = emptyData();
  noSku.catalog.products = [{ ...manual, code: "" }];
  const noSkuRows = await readProductBackup((await createProductBackup(noSku)).file);
  assert.equal(previewProductBackup(existing, noSkuRows)[0].state, "possible");
  assert.equal((await restoreProductBackup(existing, noSkuRows, new Set())).restored, 0);
  assert.equal((await restoreProductBackup(existing, noSkuRows, new Set([manual.id]))).data.catalog.products.length, 2);
});

const product = {
  id: "coffee", supplier: "Demo supplier", code: "01", name: "Whole bean coffee", pack: "1 KG", unit: "KG", step: "0.001",
  price: { amount: "12.3400", currency: "AUD", basis: "net", effective: "2026-08-01" }, source: [3], issues: [],
};
function sample() {
  const state = emptyData();
  state.catalog.products = [product];
  return state;
}
function bill(overrides = {}) {
  return {
    id: "inv", store: "A", supplier: product.supplier, kind: "invoice", against: "", number: "INV-001",
    date: "2026-10-01", total: "16.50", gst: "1.50", category: "Food", currency: "AUD", scan: "review",
    lines: [], shipping: "0", discount: "0", digest: "", source: "manual", raw: [], audit: [], ...overrides,
  };
}
function line(overrides = {}) {
  return {
    id: "line", productId: product.id, code: "01", description: product.name, price: "15", qty: "1",
    pack: product.pack, unit: product.unit, basis: "net", special: "standard", amount: "15", gst: "1.5", ...overrides,
  };
}

test("decimal quantities and immutable order snapshot stay outside costs", () => {
  assert.equal(quantity("0.125", "0.001"), 125n);
  assert.equal(quantity("0.125", "1"), null);
  assert.equal(quantity("-2", "1"), null);
  const state = sample();
  const draft = { ...emptyDraft(), lines: { coffee: { qty: "1.125", note: "For Monday" } } };
  state.orders.push(snapshot(state, "A", product.supplier, draft, "order", "2026-10-01"));
  state.prices[key("A", product.id)] = { ...product.price, amount: "15" };
  assert.equal(state.orders[0].lines[0].price.amount, "12.3400");
  assert.equal([...estimate(state.orders[0].lines).totals.values()][0], 1388n);
  assert.equal(totalCost(state, "A", "", ""), 0n);
  assert.equal(estimate([{ ...state.orders[0].lines[0], price: null }]).incomplete, true);
  assert.equal([...estimate([{ ...state.orders[0].lines[0], price: { ...product.price, amount: "0" } }]).totals.values()][0], 0n);
});

test("unmatched lines allow independent cost confirmation with reconciliation", () => {
  const state = sample(), invoice = bill({ lines: [line({ productId: "" })] });
  assert.equal(totalCost({ ...state, invoices: [invoice] }, "A", "", ""), 0n);
  const cost = approveCost(state, invoice, "approved", false);
  const confirmed = { ...invoice, cost };
  state.invoices.push(confirmed);
  assert.equal(approveCost(state, confirmed, "retry", false), cost);
  assert.equal(totalCost(state, "A", "2026-10-01", "2026-10-01"), 1650n);
  assert.equal(totalCost(state, "B", "", ""), 0n);
  assert.throws(() => approveCost(state, bill({ id: "another", number: "inv 001" }), "retry", true), /duplicate/);
  assert.throws(() => approveCost(state, bill({ id: "new", number: "new", total: "20" }), "new", false), /reconciliation/);
});

test("legacy linkage contributes one cost and a credit offsets an audited original", () => {
  const state = sample();
  const invoice = bill();
  state.legacy.push({ ...invoice, id: "old" });
  assert.equal(duplicateCosts(state, invoice)[0].id, "old");
  const cost = approveCost(state, invoice, "linked", true, "old");
  state.invoices.push({ ...invoice, cost });
  assert.equal(totalCost(state, "A", "", ""), 1650n);
  const credit = bill({ id: "credit", number: "CR-1", kind: "credit", against: invoice.id, adjustmentReason: "return", distinctReason: "Credit note against INV-001" });
  state.invoices.push({ ...credit, cost: approveCost(state, credit, "approved", true) });
  assert.equal(totalCost(state, "A", "", ""), 0n);
  assert.throws(() => approveCost(state, { ...credit, id: "excess", number: "CR-2" }, "approved", true), /exceed/);
});

test("price changes require matching unit, pack, currency, GST and later invoice date", () => {
  const state = sample(), invoice = bill();
  assert.equal(comparePrice(state, invoice, line()).difference, 26600n);
  assert.equal(comparePrice(state, invoice, line({ price: "10" })).difference, -23400n);
  for (const changed of [{ unit: "CTN" }, { pack: "5 KG" }, { basis: "gross" }, { special: "discount" }]) {
    assert.ok(comparePrice(state, invoice, line(changed)).error);
  }
  assert.ok(comparePrice(state, { ...invoice, currency: "USD" }, line()).error);
  assert.ok(comparePrice(state, { ...invoice, date: "2026-07-30" }, line()).error);
  assert.ok(comparePrice(state, { ...invoice, kind: "credit" }, line()).error);
  assert.equal(matchProduct(state, product.supplier, line()).exact, product);
  assert.equal(matchProduct(state, "Other supplier", line()).exact, null);
  assert.equal(matchProduct(state, product.supplier, line({ code: "", description: "whole bean" })).exact, null);
});

test("import merges identical rows, preserves conflicts and is repeatable", () => {
  const workbook = new Workbook();
  const sheet = workbook.addWorksheet("Extra Foods");
  sheet.getRow(2).values = [null, "Product code", "Description", "Unit", "Bin Loc", "Unit Price", "2026NewPrice"];
  sheet.addRow([null, "A", "Test one", "BAG", "A", 0]);
  sheet.addRow([null, "A", "Test one", "BAG", "A", 0]);
  sheet.addRow([null, "A", "Test different", "CTN", "B"]);
  const catalog = readCatalog(workbook);
  assert.equal(catalog.sheets[0].rows, 3);
  assert.equal(catalog.products.length, 2);
  assert.deepEqual(catalog.products[0].source, [3, 4]);
  assert.equal(catalog.products[0].price.amount, "0");
  assert.equal(catalog.products[1].price, null);
  assert.ok(catalog.products.every(p => p.issues.includes("Supplier code is ambiguous")));
  assert.equal(mergeCatalog(catalog, catalog).products.length, 2);
});

test("shop transfer requires explicit conflict choice and keeps the other draft, rules, invoices and snapshots", () => {
  const state = sample();
  state.draft[key("MOO", product.supplier)] = { ...emptyDraft(), note: "Old", requestedDelivery: "2026-12-01" };
  state.draft[key("MOOROOLBARK", product.supplier)] = { ...emptyDraft(), note: "Current" };
  state.methods[key(product.supplier)] = { url: "https://example.com", note: "Saved" };
  state.orders.push({ ...snapshot(state, "MOO", product.supplier, { ...emptyDraft(), lines: { coffee: { qty: "1", note: "Old note" } } }, "order", "2026-11-30"), requestedDelivery: "2026-12-01" });
  state.invoices.push(bill({ store: "MOO" }));
  state.prices[key("MOO", product.id)] = { ...product.price, amount: "13" };
  state.prices[key("MOOROOLBARK", product.id)] = product.price;
  assert.equal(storeInventory(state)[0][0], "MOO");
  assert.deepEqual(conflictingDrafts(state, "MOO"), [product.supplier]);
  assert.throws(() => transferStore(state, "MOO", {}, "", () => "archive"), /every conflict/);
  const next = transferStore(state, "MOO", { [product.supplier]: "current" }, "now", () => "archive");
  assert.equal(next.draft[key("MOOROOLBARK", product.supplier)].note, "Current");
  assert.equal(next.archivedDrafts[0].draft.requestedDelivery, "2026-12-01");
  assert.equal(next.archivedPrices[0].price.amount, "13");
  assert.equal(next.orders[0].requestedDelivery, "2026-12-01");
  assert.equal(next.invoices[0].store, "MOOROOLBARK");
  assert.equal(next.methods, state.methods);
  assert.equal(restoreDraft(next, "archive", () => "copy").archivedDrafts[0].draft.note, "Current");
});

test("delivery cutoffs use Melbourne daylight time, weekday overrides and fortnightly scheduling", () => {
  const profile = { url: "", note: "", cadence: "weekly", days: [2, 5], lead: "1", dayType: "calendar",
    cutoff: { mode: "relative", daysBefore: "1", weekday: 0, time: "14:00" },
    byDay: { 2: { mode: "weekday", daysBefore: "", weekday: 1, time: "16:00" } },
  };
  const now = new Date("2026-11-30T04:00:00Z"); // 15:00 Melbourne in summer.
  assert.equal(deliveryCheck(profile, "2026-12-01", now).eligible, true);
  assert.match(deliveryCheck({ ...profile, byDay: {} }, "2026-12-01", now).messages.join(" "), /Cutoff missed/);
  assert.equal(deliveryCheck(profile, "2026-12-02", now).eligible, false);
  assert.equal(deliveryCheck({ ...profile, cadence: "fortnightly", anchor: "2026-11-24" }, "2026-12-01", now).eligible, false);
  assert.equal(possibleDelivery(profile, now), "2026-12-01");
  assert.equal(possibleDelivery({ ...profile, cadence: "on_demand" }, now), null);
  assert.equal(deliveryCheck({ ...profile, byDay: {} }, "2026-06-02", new Date("2026-06-01T03:30:00Z")).eligible, true);
  const lines = [{ ...product, qty: "2", note: "" }];
  const hints = orderRuleMessages({ ...profile, minimum: "200", freeAt: "220", freight: "18", amountBasis: "net" }, lines, "", now);
  assert.match(minimumOrderBlocks({ ...profile, minimum: "200", amountBasis: "net" }, lines, "", now).join(" "), /175\.32/);
  assert.match(hints.join(" "), /Possible freight: AUD 18/);
  assert.match(minimumOrderBlocks({ ...profile, minimum: "200", amountBasis: "gross" }, lines, "", now).join(" "), /Cannot verify/);
});

test("minimums fail closed; currency, GST, exact units and configured scopes remain independent", () => {
  const clock = new Date("2026-11-30T04:00:00Z");
  const lines = [{ ...product, qty: "3", note: "" }, { ...product, id: "pack", unit: "CTN", qty: "20", note: "" }];
  const check = (rules, values = lines, requested = "") => minimumOrderBlocks({ url: "", note: "", ...rules }, values, requested, clock);
  assert.deepEqual(check({ freeAt: "10000" }), []);
  assert.match(check({ minQuantity: "5", minUnit: "KG" }).join(" "), /current 3; short by 2/);
  assert.match(check({ minQuantity: "1", minUnit: "BTL" }).join(" "), /current 0/);
  assert.match(check({ minQuantity: "4", minUnit: "KG", minQuantityScope: "product", minProductIds: ["pack"] }).join(" "), /Cannot verify/);
  assert.match(check({ minQuantity: "4", minUnit: "KG", minQuantityScope: "group", minProductIds: ["coffee", "pack"] }).join(" "), /Cannot verify/);
  assert.match(check({ minimum: "1", amountBasis: "net", amountCurrency: "USD" }).join(" "), /matching USD/);
  assert.match(check({ minimum: "1", amountBasis: "net" }, [{ ...lines[0], price: null }]).join(" "), /Confirm purchase units, prices/);
  assert.match(check({ minQuantity: "1", minUnit: "KG" }, [{ ...lines[0], unit: null }]).join(" "), /Cannot verify/);
  const both = { minimum: "50", amountBasis: "net", minQuantity: "5", minUnit: "KG" };
  assert.equal(check(both, [lines[0]]).length, 2);
  assert.deepEqual(check(both, [{ ...lines[0], qty: "6" }]), []);
  assert.equal(check({ ...both, effective: "2026-11-25" }, [lines[0]], "2026-11-24").length, 2);
});

test("mail uses the full draft and supplier terms, no default price, stale on relevant edits", () => {
  const profile = { url: "", note: "", orderEmail: { recipient: "orders@example.test", shop: "Demo WAK", address: "Example address",
    subject: "PO {reference} | {supplier}", signature: "Demo buyer" }};
  const draft = { ...emptyDraft(), orderNumber: "T-12", requestedDelivery: "2026-12-02", note: "Please deliver in the morning" };
  const lines = [{ ...product, qty: "3", note: "Please double bag" }, { ...product, id: "tea", code: "T", name: "Black tea", qty: "1", note: "" }];
  const email = makeOrderEmail(product.supplier, draft, lines, profile, false);
  assert.equal(email.subject, "PO T-12 | Demo supplier");
  assert.match(email.body, /Requested delivery: 2026-12-02/);
  assert.match(email.body, /Whole bean coffee \| SKU 01 \| 1 KG \| 3 KG \| Note: Please double bag/);
  assert.match(email.body, /Black tea/);
  assert.match(email.body, /Example address/);
  assert.doesNotMatch(email.body, /12\.34/);
  assert.match(makeOrderEmail(product.supplier, draft, lines, profile, true).body, /Reference only: AUD 12\.3400/);
  assert.notEqual(emailFingerprint(draft, lines, profile), emailFingerprint(draft, lines, { ...profile, minimum: "5" }));
  assert.notEqual(emailFingerprint(draft, lines, profile), emailFingerprint(draft, [{ ...lines[0], qty: "4" }, lines[1]], profile));
});

test("invoice order matching prefers exact number, never supplier alone, and uses order snapshots and prior billed quantities", () => {
  const state = sample();
  const order = (id, qty) => snapshot(state, "A", product.supplier, { ...emptyDraft(), orderNumber: id, lines: { coffee: { qty, note: "" } } },
    id, "2026-09-29T02:00:00Z");
  const first = order("P-01", "3"), second = order("P-02", "2");
  state.orders = [first, second, { ...first, id: "cancelled", number: "P-03", cancelledAt: "2026-09-29" }, { ...first, id: "elsewhere", store: "B" }];
  const base = bill({ orderReferences: "P-01", orderIds: ["P-01"], gst: "0.00", total: "12.34",
    lines: [line({ price: "12.3400", amount: "12.34", gst: "0", confidence: null })] });
  assert.equal(invoiceOrderCandidates(state, base)[0].order.id, first.id);
  assert.deepEqual(invoiceOrderCandidates(state, { ...base, orderReferences: "", lines: [] }), []);
  assert.equal(invoiceOrderCandidates(state, { ...base, orderReferences: "" }).length, 2);
  assert.match(invoiceOrderDiff(state, base).map(issue => issue.text).join(" "), /Unbilled quantity remains/);
  const partial = { ...base, partialBilling: true };
  assert.equal(invoiceOrderReviewError(state, partial), null);
  state.invoices.push({ ...partial, cost: approveCost(state, partial, "2026-10-01", false) });
  const multi = { ...base, id: "inv-2", number: "INV-2", orderReferences: "P-01, P-02", orderIds: ["P-01", "P-02"], total: "49.36",
    lines: [line({ qty: "4", price: "12.3400", amount: "49.36", gst: "0", confidence: null })] };
  assert.match(invoiceOrderReviewError(state, multi), /Resolve/);
  multi.lines[0].orderAllocations = [{ orderId: "P-01", qty: "2" }, { orderId: "P-02", qty: "2" }];
  assert.equal(invoiceOrderReviewError(state, multi), null);
  state.prices[key("A", product.id)] = { ...product.price, amount: "999.00" };
  assert.equal(invoiceOrderReviewError(state, multi), null, "today's price is not the order baseline");
  const overBilled = { ...multi, total: "67.89", lines: [{ ...multi.lines[0], qty: "5", amount: "67.89", price: "13.578",
    orderAllocations: [{ orderId: "P-01", qty: "3" }, { orderId: "P-02", qty: "2" }] }] };
  const issues = invoiceOrderDiff(state, overBilled);
  assert.match(issues.map(issue => issue.text).join(" "), /exceeds the snapshot/);
  assert.match(issues.map(issue => issue.text).join(" "), /price increased from 12\.3400/);
  assert.throws(() => approveCost(state, overBilled, "2026-10-01", false), /explicitly accept/);
  const accepted = { ...overBilled, orderReview: Object.fromEntries(issues.map(issue => [issue.id,
    { decision: "accept", reviewer: "Demo reviewer", reason: "Verified from example", at: "2026-10-01" }])) };
  assert.equal(approveCost(state, accepted, "2026-10-01", false).total, "67.89");
  assert.equal(state.receipts, undefined);
});

test("local PDF evidence never guesses an ambiguous date or conflicting totals; mock cannot approve an attachment", async () => {
  const raw = [{ page: 1, text: "Invoice number: AB-123\nInvoice date: 11/12/26\nPO number: PO-8\nTotal incl. GST: 12.34" },
    { page: 2, text: "Total incl. GST: 55.50" }];
  const parsed = recognizePdfText(raw);
  assert.equal(parsed.fields.number.value, "AB-123");
  assert.equal(parsed.fields.orderReferences.page, 1);
  assert.equal(parsed.fields.date, undefined);
  assert.equal(parsed.fields.total, undefined);
  assert.equal(parsed.fields.number.confidence, null);
  const result = await mockInvoiceOcr.recognize([]);
  assert.equal(result.provider, "mock");
  assert.throws(() => approveCost(sample(), bill({ source: "mock", imageDigests: ["local-file-hash"], recognition: result }), "2026-10-01", true), /Simulation values/);
});

test("purchase analysis excludes cancelled or duplicate orders and separates incompatible packs", () => {
  const state = sample(), draft = { ...emptyDraft(), orderNumber: "Original 01", lines: { coffee: { qty: "4", note: "" } } };
  const first = snapshot(state, "A", product.supplier, draft, "first", "2026-11-20T00:00:00Z");
  const second = { ...first, id: "second", number: "second", at: "2026-11-27T00:00:00Z" };
  const different = { ...first, id: "other", number: "", lines: first.lines.map(line => ({ ...line, pack: "5 KG" })) };
  state.orders = [first, { ...first, id: "duplicate", number: "ORIGINAL-01" }, second,
    { ...first, id: "cancelled", number: "cancelled", cancelledAt: "2026-11-23" }, different];
  const history = purchaseHistory(uniqueOrders(state, "A", product.supplier), "2026-11-17", "2026-11-30");
  assert.equal(history.length, 2);
  const row = history.find(group => group.pack === "1 KG");
  assert.equal(row.total, 8000n);
  assert.equal(row.perWeek, 4000n);
  assert.equal(row.typical, 7);
  assert.deepEqual(row.trend.map(value => value.qty), [4000n, 4000n]);
});

test("partial receipts, recorded loss, timely incoming stock and capped reorder stay traceable", () => {
  const original = sample(), item = stockItem("A", product);
  const order = snapshot(original, "A", product.supplier, {
    ...emptyDraft(), requestedDelivery: "2026-12-01", lines: { coffee: { qty: "4", note: "" } },
  }, "order", "2026-11-26T00:00:00Z");
  original.orders = [order];
  const state = recordReceipt(original, item, order, "receipt", "2026-11-29", "2", "2026-11-30");
  assert.equal(outstanding(state, item, order).remaining, 2000n);
  assert.throws(() => recordReceipt(state, item, order, "invalid", "2026-11-29", "3", "2026-11-30"), /unreceived balance/);
  assert.equal(recordReceipt(state, item, order, "receipt", "2026-11-29", "2", "2026-11-30"), state);
  state.counts = [{ ...item, id: "first", date: "2026-11-22", qty: "10", note: "" },
    { ...item, id: "last", date: "2026-11-30", qty: "3", note: "" }];
  state.adjustments = [{ ...item, id: "loss", kind: "waste", qty: "1", date: "2026-11-29", reason: "Damaged" }];
  assert.equal(measureStock(state, item, "2026-11-30").use, undefined);
  state.counts[1].coverageFrom = "first";
  assert.equal(measureStock(state, item, "2026-11-30").use, 8000n);
  assert.match(measureStock(state, item, "2026-12-04").message, /more than three days/);
  const profile = { url: "", note: "", cadence: "weekly", days: [2], lead: "1", dayType: "calendar",
    cutoff: { mode: "relative", daysBefore: "1", weekday: 0, time: "14:00" } };
  const now = new Date("2026-11-30T01:00:00Z");
  const settings = { safety: "1", coverDays: "4", packMultiple: "2", maxStock: "", shelfLife: "" };
  assert.equal(suggestOrder(state, item, product, [order], undefined, settings, now).suggested, undefined);
  const unknownArrival = suggestOrder(state, item, product, [order], profile, settings, now);
  assert.equal(unknownArrival.timely, 0n);
  assert.equal(unknownArrival.suggested, 4000n);
  const timely = [{ ...order, expectedDelivery: "2026-12-01" }];
  assert.equal(suggestOrder(state, item, product, timely, profile, settings, now).suggested, 2000n);
  assert.equal(suggestOrder(state, item, product, timely, profile, { ...settings, maxStock: "4" }, now).suggested, 0n);
  assert.equal(totalCost(state, "A", "", ""), 0n);
});

test("category rules use the product rather than a shared ingredient or container label", () => {
  const cases = [
    ["MASTERFOODS CHILLI SAUCE 3lt (4)", "sauces"],
    ["CHILLI POWDER 1kg", "seasonings"],
    ["TASTY SPICES CHICKEN SALT 10kg", "seasonings"],
    ["PACIFIC WEST BEER BATTER FISH 30x180gm", "seafood"],
    ["Vietnamese fish sauce 750ml", "sauces"],
    ["Shamrock 100ml Sauce Cup w/lid", "packaging"],
    ["5oz Grease Resistant Chip Bag", "packaging"],
    ["600ML X 12 PET GAT BERRY NO SUGAR", "drinks"],
    ["600ML X 24 PET SCH TRAD BROWN CREAM SODA", "drinks"],
    ["OPACK Foam Burger Clam TG200", "packaging"],
    ["Bleach satchel with gloves", "cleaning"],
    ["Bleach Satchel 49gsm 380x240+80", "packaging"],
    ["Oven grill cleaner", "cleaning"],
    ["Harvest Choice 13 mm (3x5kg)", "potatoes"],
    ["200 X G650", "uncategorized"],
  ];
  for (const [name, expected] of cases) assert.equal(suggestCategory({ ...product, name }), expected, name);
  assert.equal(suggestCategory({ ...product, name: "A107", description: "Whole grain rice" }), "dry");
  assert.deepEqual(groupCategories(cases.slice(0, 2), ([name]) => suggestCategory({ ...product, name })).map(group => group.category),
    ["sauces", "seasonings"]);
});

test("favourites and manual classifications survive reimport and leave past order labels untouched", () => {
  const state = sample(), fish = { ...product, name: "Beer Battered Fish" };
  state.catalog.products = [fish];
  const order = snapshot(state, "A", product.supplier, { ...emptyDraft(), lines: { coffee: { qty: "1", note: "" } } }, "id", "2026-11-30");
  state.orders = [order];
  state.productPreferences = { [fish.id]: { favorite: true, category: "uncategorized" } };
  const after = { ...state, catalog: mergeCatalog(state.catalog, { ...state.catalog }) };
  assert.equal(effectiveCategory(fish, after.productPreferences[fish.id]), "uncategorized");
  assert.equal(after.productPreferences[fish.id].favorite, true);
  assert.equal(after.orders[0].lines[0].categoryAtOrder, "seafood");
});

test("a unique supplier SKU can be renamed without changing its product ID, while different packs stay separate", () => {
  const old = { ...product, id: JSON.stringify(["demo supplier", "01", "roasted coffee 1 kg", "kg", "1 kg"]), name: "Roasted coffee 1 kg" };
  const next = { ...old, id: JSON.stringify(["demo supplier", "01", "whole bean coffee 1 kg", "kg", "1 kg"]), name: "Whole bean coffee 1 kg" };
  const merged = mergeCatalog({ products: [old], sheets: [] }, { products: [next], sheets: [] });
  assert.equal(merged.products.length, 1);
  assert.equal(merged.products[0].name, next.name);
  assert.equal(merged.products[0].id, old.id);
  const larger = { ...next, id: JSON.stringify(["demo supplier", "01", "whole bean coffee 5 kg", "kg", "5 kg"]), name: "Whole bean coffee 5 kg", pack: "5 KG" };
  assert.equal(mergeCatalog(merged, { products: [larger], sheets: [] }).products.length, 2);
  const differentUnit = { ...next, id: JSON.stringify(["demo supplier", "01", "whole bean coffee 1 l", "kg", "1 kg"]), name: "Whole bean coffee 1 l" };
  assert.equal(mergeCatalog(merged, { products: [differentUnit], sheets: [] }).products.length, 2);
});

test("frequency counts product at most once per eligible order and breaks ties by recent date", () => {
  const state = sample();
  const fish = { ...product, id: "fish", name: "Fish" }, chips = { ...product, id: "chips", name: "Chips" };
  state.catalog.products = [fish, chips, product];
  function placed(id, number, date, productId, qty) {
    return snapshot(state, "A", product.supplier, { ...emptyDraft(), orderNumber: number, lines: { [productId]: { qty, note: "" } } },
      id, date + "T01:00:00Z");
  }
  const original = placed("first", "ABC 1", "2026-10-19", "fish", "1");
  original.lines.push(original.lines[0]);
  state.orders = [original, { ...original, id: "duplicate", number: "ABC-1" },
    placed("new", "ABC2", "2026-11-29", "fish", "1"),
    placed("chips1", "CHIPS1", "2026-11-30", "chips", "300"),
    placed("chips2", "CHIPS2", "2026-10-13", "chips", "500"),
    { ...placed("cancelled", "IGNORE", "2026-11-29", "fish", "400"), cancelledAt: "2026-11-29" },
    placed("old", "OLD", "2026-07-31", "coffee", "1")];
  const now = new Date("2026-11-30T05:00:00Z");
  const stat = purchaseFrequency(uniqueOrders(state, "A", product.supplier), now, 30);
  assert.equal(stat.get("fish").count90, 2);
  assert.equal(stat.get("fish").count, 1);
  assert.equal(stat.get("chips").count90, 2);
  assert.equal(stat.get("coffee").count90, 0);
  assert.equal(stat.get("coffee").lastDate, "2026-07-31");
  assert.deepEqual([product, fish, chips].sort((a, b) => compareProducts(a, b, stat, "frequent")).map(p => p.id), ["chips", "fish", "coffee"]);
  assert.deepEqual([product, fish, chips].sort((a, b) => compareProducts(a, b, stat, "name", { fish: { favorite: true } })).map(p => p.id), ["fish", "chips", "coffee"]);
});
