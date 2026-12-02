import test from "node:test";
import assert from "node:assert/strict";
import { emptyData, key, totalCost } from "../lib/supply/model.ts";
import { createSupplyBackup, readSupplyBackup } from "../lib/supply/full-backup.ts";
import { createProductBackup, readProductBackup } from "../lib/supply/product-backup.ts";
import { packWorkspace, unpackSharedWorkspace } from "../lib/supply/workspace-wire.ts";
import { resolveInvoiceFile } from "../lib/supply/attachments.ts";
import { prepareDraftPatch, remainingDraftEdits } from "../lib/supply/draft-patch.ts";
import { prepareWorkspaceWrite, verifiedLedger } from "../lib/supply/store-validation.ts";
import { importChoices, importChoice, reviewedImportBundle } from "../lib/supply/import-review.ts";

const when = "2026-11-30T04:00:00Z";
const store = "MOOROOLBARK";
const row = {
  id: "fixture", store, supplier: "Sample supplier", number: "PO-1", date: "2026-11-30", currency: "AUD",
  category: "Samples", total: "11.00", gst: "1.00", kind: "invoice", against: "", digest: "doc1",
  shipping: "0", discount: "0", raw: [], lines: [], audit: [`${when} · Reconciliation exception acknowledged`], source: "manual", scan: "review",
};
const cost = { number: row.number, date: row.date, category: row.category, currency: row.currency, total: row.total, gst: row.gst, at: when };
const wire = data => packWorkspace(data, async () => { throw new Error("Unexpected test file"); });
const write = (before, after, role, actor, importing, at) => prepareWorkspaceWrite(before, after, role, actor, importing, at, store);
test("reviewed import is opt-in and excludes every invoice, finance item and unselected demo order", () => {
  const data = emptyData();
  data.catalog.products = [{ id: "chosen", name: "Real fish", supplier: row.supplier }, { id: "demo", name: "Sample", supplier: row.supplier }];
  data.orders = [{ id: "real-order", supplier: row.supplier, at: when, lines: [{ id: "chosen" }] },
    { id: "demo-order", supplier: row.supplier, at: when, lines: [{ id: "demo" }] }];
  data.invoices = [{ ...row, cost, source: "mock" }];
  data.history = [{ id: "price-history" }];
  assert.equal(importChoices(data).length, 4);
  assert.throws(() => reviewedImportBundle(data, new Set()), /Choose real/);
  assert.throws(() => reviewedImportBundle(data, new Set([importChoice("Order", "real-order")])), /Select the products/);
  const reviewed = reviewedImportBundle(data, new Set([importChoice("Order", "real-order"), importChoice("Product", "chosen")]));
  assert.deepEqual(reviewed.orders.map(order => order.id), ["real-order"]);
  assert.deepEqual(reviewed.catalog.products.map(product => product.id), ["chosen"]);
  assert.deepEqual(reviewed.invoices, []);
  assert.deepEqual(reviewed.history, []);
  assert.equal(data.invoices[0].source, "mock");
});

test("full browser export and preview round-trip binary images, invoices, notes, drafts and stock", async () => {
  const data = emptyData(), binary = new Blob([Uint8Array.of(23, 9, 12, 0, 255)], { type: "image/png" });
  data.catalog.products = [{ id: "product-01" }];
  data.productDetails = { "product-01": { alias: "中文便利名称", note: "test note" } };
  data.productPhotos = { "product-01": [{ id: "photo", image: binary, thumb: binary, digest: "photo", name: "label.png", rotation: 90 }] };
  data.invoices = [{ ...row, file: new File(["%PDF-fixture"], "original.pdf", { type: "application/pdf" }) }];
  data.draft[key(store, row.supplier)] = { orderNumber: "", note: "delivery draft", lines: {} };
  data.orders = [{ id: "prior-order" }];
  data.counts = [{ id: "stock", qty: "3" }];
  data.archivedDrafts = [{ source: "MOO", id: "archived", supplier: row.supplier, draft: { orderNumber: "", note: "archived", lines: {} } }];
  const backup = await createSupplyBackup(data);
  const preview = await readSupplyBackup(backup);
  assert.equal(preview.files, 2);
  assert.equal(await preview.data.invoices[0].file.text(), "%PDF-fixture");
  assert.deepEqual([...new Uint8Array(await preview.data.productPhotos["product-01"][0].image.arrayBuffer())], [23, 9, 12, 0, 255]);
  assert.equal(preview.data.productDetails["product-01"].alias, "中文便利名称");
  assert.equal(preview.data.draft[key(store, row.supplier)].note, "delivery draft");
  assert.equal(preview.data.counts[0].qty, "3");
  assert.equal(preview.data.orders[0].id, "prior-order");
  assert.equal(preview.data.archivedDrafts[0].draft.note, "archived");
  await assert.rejects(() => readSupplyBackup(backup.slice(0, -1)), /incomplete/);
});

test("writes enforce Owner approval, latest revision, immutable approved cost and one contribution", async () => {
  const before = emptyData();
  before.invoices = [row];
  const posted = { ...before, invoices: [{ ...row, audit: [...row.audit], cost }] };
  assert.throws(() => write(awaitableEmpty(before), awaitableEmpty(posted), "MANAGER", "manager", false, when), /Only a workspace Owner/);
  const prepared = await wire(posted);
  assert.equal(write(await wire(before), prepared, "OWNER", "owner", false, when).length, 1);
  assert.equal(totalCost(posted, store, "", ""), 1100n);
  assert.match(prepared.state.invoices[0].audit.at(-1), /Authenticated approver owner/);
  assert.throws(() => write(awaitableEmpty({ ...before, version: 2 }), prepared, "OWNER", "owner", false, when), /newer version/);
  const duplicate = { ...posted, invoices: [...posted.invoices, { ...row, id: "second", number: "po1", cost: { ...cost, number: "po1" } }] };
  assert.throws(() => verifiedLedger(duplicate), /duplicate/);
  assert.throws(() => write(awaitableEmpty(posted), awaitableEmpty(before), "OWNER", "owner", false, when), /cannot be rewritten/);
  assert.throws(() => write(awaitableEmpty(emptyData()), awaitableEmpty(posted), "OWNER", "owner", true, when), /cannot be imported/);
  assert.throws(() => write(awaitableEmpty({ ...posted, version: 1 }), awaitableEmpty({ ...posted, version: 1 }), "OWNER", "owner", true, when), /empty set/);
  assert.throws(() => write(awaitableEmpty(emptyData()), awaitableEmpty({ ...before, invoices: [{ ...row, store: "MOO" }] }), "OWNER", "owner", true, when), /old store codes/);
});

test("only an Owner can append verified price history; an old invoice cannot replace a newer price", () => {
  const before = emptyData();
  const old = { amount: "10", basis: "net", currency: "AUD", effective: "2026-10-30" };
  before.catalog.products = [{ id: "p", supplier: row.supplier, unit: "CTN", pack: "4 x 1 L", price: old }];
  const line = { id: "line", productId: "p", code: "test", qty: "1", unit: "CTN", pack: "4 x 1 L", price: "12", basis: "net", special: "standard", confidence: null };
  before.invoices = [{ ...row, lines: [line] }];
  const next = { ...old, amount: "12", effective: row.date };
  const change = { invoiceId: row.id, lineId: line.id, productId: "p", store, supplier: row.supplier, reviewer: "not trusted", at: when, old, next };
  const posted = { ...before, prices: { [key(store, "p")]: next }, history: [change] };
  assert.throws(() => write(awaitableEmpty(before), awaitableEmpty(posted), "MANAGER", "manager", false, when), /Only a workspace Owner/);
  const payload = awaitableEmpty(posted);
  write(awaitableEmpty(before), payload, "OWNER", "test-owner", false, when);
  assert.equal(payload.state.history[0].reviewer, "test-owner");
  const alreadyNewer = { ...before, prices: { [key(store, "p")]: { ...old, effective: "2026-12-01" } } };
  assert.throws(() => write(awaitableEmpty(alreadyNewer), awaitableEmpty(posted), "OWNER", "test-owner", false, when), /proposed price could not be verified/);
});

function awaitableEmpty(data) {
  return { state: structuredClone(data), assets: [] };
}

test("shared snapshot and metadata-only saves never read originals; exports keep their actual bytes", async () => {
  const original = new Blob(["original-photo"], {type:"image/jpeg"});
  const thumb = new Blob(["thumb-photo"], {type:"image/jpeg"});
  const pdf = new File(["%PDF-private"],"private.pdf",{type:"application/pdf"});
  const blobs=[original,thumb,pdf];
  const assets=blobs.map((blob,i)=>({id:`00000000-0000-4000-8000-00000000000${i+1}`,name:i===2?pdf.name:"photo.jpg",type:blob.type,size:blob.size}));
  const state = emptyData();
  state.catalog.products=[{id:"photo",name:"Fixture",supplier:"Example",code:"A1",unit:"CTN",pack:null,step:"1",
    price:null,base:null,gst:null,revision:null,source:[],issues:[]}];
  state.invoices=[{id:"invoice",file:pdf,lines:[],audit:[]}];
  state.productPhotos={photo:[{id:"cover",name:"photo.jpg",digest:"a".repeat(64),image:original,thumb,rotation:0}]};
  const manifest=await packWorkspace(state,async blob=>assets[blobs.indexOf(blob)]);
  let gets=0;
  const defer=unpackSharedWorkspace(manifest,asset=>({...asset,load:async()=>{
    gets++;return blobs[assets.findIndex(a=>a.id===asset.id)];
  }}));
  assert.equal(gets,0);
  assert.equal(defer.invoices[0].file.name,pdf.name);
  const repacked=await packWorkspace(defer,async ({id,name,size,type})=>({id,name,size,type}));
  assert.deepEqual(repacked,manifest);
  assert.equal(gets,0);
  assert.equal(await (await resolveInvoiceFile(defer.invoices[0].file)).text(),"%PDF-private");
  const backup=await readSupplyBackup(await createSupplyBackup(defer));
  assert.equal(await backup.data.productPhotos.photo[0].image.text(),"original-photo");
  assert.equal(await backup.data.productPhotos.photo[0].thumb.text(),"thumb-photo");
  assert.equal(await backup.data.invoices[0].file.text(),"%PDF-private");
  const product=await readProductBackup((await createProductBackup(defer)).file);
  assert.equal(await product[0].files[0].text(),"original-photo");
  assert.equal(gets,5);
});

test("draft-only write validates catalogue scope and amounts, and acknowledgements retain later edits", () => {
  const scope = key(store, "Test Foods");
  const data = { ...emptyData(), catalog: { products: [{ id:"p", supplier:"Test Foods", name:"An item", unit:"CTN",
    pack:null, price:null, step:"1", issues:[] }], sheets:[] } };
  const draft = { note:"keep", orderNumber:"", lines:{ p:{qty:"2",note:"keep line"} } };
  const base = structuredClone(data);
  const added = prepareDraftPatch(data,store,{[scope]:{...draft,price:"do not copy"}}).draft[scope];
  assert.equal(added.note,draft.note);
  assert.equal(added.lines.p.qty,"2");
  assert.equal(Object.hasOwn(added,"price"),false);
  assert.deepEqual(data,base);
  assert.throws(() => prepareDraftPatch(data,store,{[key("foreign","Test Foods")]:draft}),/供应商/);
  assert.throws(() => prepareDraftPatch(data,store,{[scope]:{...draft,lines:{ alien:{qty:"2",note:""} }}}),/无法验证/);
  assert.throws(() => prepareDraftPatch(data,store,{[scope]:{...draft,lines:{ p:{qty:1,note:""} }}}),/无法验证/);
  assert.throws(() => prepareDraftPatch(data,store,{[scope]:{...draft,lines:{ p:{qty:"0.001",note:""} }}}),/购买步长/);
  assert.throws(() => prepareDraftPatch(data,store,{[scope]:{...draft,requestedDelivery:"2024-01-02"}}),/过去|earlier|past/i);
  const later = {...draft,note:"typed while saving"};
  assert.deepEqual(remainingDraftEdits({[scope]:later},{[scope]:draft}),{[scope]:later});
  assert.deepEqual(remainingDraftEdits({[scope]:draft},{[scope]:draft}),{});
});
