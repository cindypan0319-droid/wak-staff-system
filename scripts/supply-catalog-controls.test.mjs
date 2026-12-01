import { test } from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { readCatalog } from "../lib/supply/catalog.ts";
import { defaultPurchaseStep, stepForProduct } from "../lib/supply/purchase-quantity.ts";
import { readSupplyBackup, createSupplyBackup } from "../lib/supply/full-backup.ts";
import { catalogueCategories, effectiveCategory, groupCategories, suggestCategory } from "../lib/supply/categories.ts";
import { archiveProductCategory, deactivateProducts, moveCategoryPosition, moveProductsToCategory, saveProductCategory, setProductInactive } from "../lib/supply/catalogue-controls.ts";
import { draftSaveIssue } from "../lib/supply/draft-review.ts";
import { emptyData, emptyDraft, key, estimate, matchProduct, mergeCatalog, quantity, selectedLines, snapshot } from "../lib/supply/model.ts";
import { validateManualProduct } from "../lib/supply/manual-products.ts";
import { minimumOrderBlocks } from "../lib/supply/delivery.ts";
import { orderEmailItems } from "../lib/supply/order-email.ts";
import { suggestOrder } from "../lib/supply/stock.ts";

const store = "MOOROOLBARK", supplier = "Example";
const draftKey = key(store, supplier);
const now = new Date("2026-12-01T02:00:00Z");
const soda = { id: "soda", code: "CS01", supplier, name: "600ML X 24 PET COLA", unit: "CS", pack: "24 x 600 mL",
  step: "0.001", source: [], issues: [], price: { amount: "25.985", currency: "AUD", basis: "net", effective: "2026-11-09" } };
const cleanser = { ...soda, id: "cleaner", code: "CLEAN", supplier: "Other", name: "Oven Grill Cleaner", unit: "BTL" };
const draft = qty => ({ ...emptyDraft(), lines: { soda: { qty, note: "Keep original name" } } });
const data = () => ({ ...emptyData(), catalog: { products: [soda, cleanser], sheets: [] } });

test("legacy fallback becomes a whole purchase unit, including CS, without using the packaging count", () => {
  for (const unit of ["CS", "CTN", "BTL", "CAN", "PKT", "PACK", null]) {
    assert.equal(defaultPurchaseStep(unit), "1");
    assert.equal(stepForProduct({ unit, step: "0.001" }), "1");
  }
  assert.equal(stepForProduct({ unit: "CS", step: "3", stepExplicit: true }), "3");
  assert.equal(stepForProduct({ unit: "KG", step: "0.125" }), "0.125");
  assert.equal(stepForProduct({ unit: "KG", step: "0.001" }), "0.001");
  assert.equal(stepForProduct({ unit: "CUSTOM", step: "0.001", stepExplicit: true }), "0.001");
  assert.throws(() => validateManualProduct({ id: "product", supplier, name: "Drink", code: "", pack: "",
    unit: "CS", step: "0.5", inactive: false, amount: "", currency: "", basis: "unknown", effective: "" }), /正整数/);
});

test("the workbook import and its recognized case units agree with UI defaults", () => {
  const book = new ExcelJS.Workbook(), sheet = book.addWorksheet("O'Kelly");
  sheet.addRows([["Fixture"], ["", "Code", "Description", "Unit", "Pack", "Price", "GST"],
    ["", "C1", "Case of springwater", "CS", "24 x 600mL", "32.00", "3.20"],
    ["", "K1", "Bulk product", "KG", "1 kg", "1.99", "0.20"],
    ["", "M1", "Unknown unit", "", "", "12.20", "1.22"]]);
  const imported = readCatalog(book).products;
  assert.deepEqual(imported.map(row => [row.unit, row.step]), [["CS", "1"], ["KG", "0.001"], [null, "1"]]);
  assert.ok(!imported[0].issues.includes("Purchase unit needs confirmation"));
  assert.ok(imported[2].issues.includes("Purchase unit needs confirmation"));
});

test("existing fractional case draft remains unchanged; pricing and order preparation use the same valid amount", () => {
  const before = data();
  before.draft[draftKey] = draft("0.002");
  const rows = selectedLines(before, store, supplier, before.draft[draftKey]);
  assert.equal(rows[0].qty, "0.002");
  assert.equal(rows[0].step, "1");
  assert.equal(quantity(rows[0].qty, rows[0].step), null);
  assert.equal(draftSaveIssue(before, store, supplier, { ...draft("0.002"), note: "Keep exact quantity" }, now), null);
  assert.match(draftSaveIssue(before, store, supplier, draft("0.001"), now), /购买步长/);
  assert.equal(estimate(rows).incomplete, true);
  assert.throws(() => snapshot(before, store, supplier, draft("0.002"), "invalid", now.toISOString()), /valid quantities/);
  const verified = selectedLines(before, store, supplier, draft("2"));
  assert.equal(quantity(verified[0].qty, verified[0].step), 2000n);
  assert.equal(estimate(verified).totals.get("AUD · net GST basis"), 5197n);
  assert.equal(orderEmailItems(verified, false).includes("600ML X 24 PET COLA"), true);
  assert.equal(orderEmailItems(verified, false).includes("2 CS"), true);
  assert.equal(minimumOrderBlocks({ minQuantity: "2", minUnit: "CS" }, verified, "", now).length, 0);
  assert.ok(minimumOrderBlocks({ minQuantity: "3", minUnit: "CS" }, verified, "", now).length);
});

test("inactive products preserve stable references and order snapshots while blocking ordering and replenishment", () => {
  const before = data();
  before.orders = [snapshot(before, store, supplier, draft("1"), "finished", now.toISOString())];
  before.draft[draftKey] = draft("2");
  before.productDetails = { soda: { alias: "可乐", note: "仓库", coverId: "pic" } };
  before.productPreferences = { soda: { favorite: true, category: "drinks" } };
  const saved = setProductInactive(before, soda.id, true);
  assert.equal(saved.draft[draftKey].lines.soda.qty, "2");
  assert.equal(saved.productDetails, before.productDetails);
  assert.equal(saved.productPreferences, before.productPreferences);
  assert.equal(saved.orders[0], before.orders[0]);
  assert.throws(() => snapshot(saved, store, supplier, draft("2"), "blocked", now.toISOString()), /inactive/);
  assert.equal(matchProduct(saved, supplier, { code: soda.code }).exact.id, soda.id);
  assert.equal(suggestOrder(saved, { store, productId: soda.id, unit: "CS", pack: soda.pack }, saved.catalog.products[0], [],
    undefined, undefined, now).suggested, undefined);
  const merged = mergeCatalog(saved.catalog, { products: [{ ...soda }, { ...soda, id: "changed-source" }], sheets: [] });
  assert.equal(merged.products.filter(p => p.code === soda.code).length, 1);
  assert.equal(merged.products[0].inactive, true);
  assert.equal(setProductInactive(saved, soda.id, false).catalog.products[0].inactive, false);
});

test("shared categories round-trip; rename, manual bulk assignment and archive preserve history", async () => {
  const original = data();
  original.orders = [snapshot(original, store, supplier, draft("2"), "old", now.toISOString())];
  original.productPreferences = { soda: { favorite: true, category: "supplies" } };
  assert.equal(effectiveCategory(soda, original.productPreferences.soda), "supplies");
  assert.equal(suggestCategory(cleanser), "cleaning");
  let shared = saveProductCategory(original, null, "Family favourites", "家人常用");
  const category = catalogueCategories(shared.productCategories).find(row => row.name === "Family favourites");
  shared = moveCategoryPosition(shared, category.id, -1);
  shared = moveProductsToCategory(shared, [soda.id, cleanser.id], category.id);
  shared = saveProductCategory(shared, category.id, "Daily checklist", "每日清单");
  const restored = (await readSupplyBackup(await createSupplyBackup(shared))).data;
  assert.deepEqual(restored.productCategories, shared.productCategories);
  assert.equal(restored.productPreferences[soda.id].favorite, true);
  assert.equal(groupCategories(restored.catalog.products, p => effectiveCategory(p, restored.productPreferences[p.id], restored.productCategories),
    restored.productCategories)[0].items.length, 2);
  assert.throws(() => archiveProductCategory(restored, category.id, ""), /先选择/);
  const archived = archiveProductCategory(restored, category.id, "uncategorized");
  assert.ok(catalogueCategories(archived.productCategories, true).find(row => row.id === category.id).archived);
  assert.ok(!catalogueCategories(archived.productCategories).some(row => row.id === category.id));
  assert.equal(archived.productPreferences[cleanser.id].category, "uncategorized");
  assert.equal(archived.orders[0].lines[0].categoryLabelAtOrder, "饮品");
});

test("batch deactivation is all-or-nothing and touches only the selected products' active flags", () => {
  const before = data();
  const untouched = { ...soda, id: "unselected", code: "KEEP" };
  before.catalog.products.push(untouched);
  before.draft[draftKey] = draft("2");
  before.orders = [snapshot(before, store, supplier, draft("1"), "historical", now.toISOString())];
  const prior = structuredClone(before);
  for (const invalid of [[], [soda.id, "missing"], [soda.id, soda.id]]) {
    assert.throws(() => deactivateProducts(before, invalid), /本次未停用任何商品/);
    assert.deepEqual(before, prior);
  }
  const after = deactivateProducts(before, [soda.id, cleanser.id]);
  assert.deepEqual(after.catalog.products, [{ ...soda, inactive: true }, { ...cleanser, inactive: true }, untouched]);
  assert.deepEqual(before, prior);
  const {catalog: oldCatalog,...oldOther}=before, {catalog: newCatalog,...newOther}=after;
  assert.deepEqual(newOther, oldOther);
  assert.equal(newCatalog.products[2], oldCatalog.products[2]);
  assert.throws(() => deactivateProducts(after,[soda.id,untouched.id]), /已停用/);
  assert.equal(after.catalog.products[2].inactive, undefined);
});
