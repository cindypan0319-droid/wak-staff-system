import { approveCost, canonical, comparePrice, decimal, emptyDraft, invoiceNumber, key, matchProduct, priceFor, selectedLines, snapshot, validDate, type Data, type Order } from "./model.ts";
import { minimumOrderBlocks, requestedDeliveryIssue } from "./delivery.ts";
import { invoiceOrderReviewError } from "./invoice-orders.ts";
import type { WorkspaceManifest, WorkspaceWire } from "./workspace-wire.ts";
import { object, shortText } from "./workspace-wire.ts";

export type WorkspaceRole = "OWNER" | "MANAGER";
type LedgerItem = { invoice_id: string; identity: string; file_digests: string[] };
export class WorkspaceConflict extends Error {}
const fail = (message: string): never => { throw new WorkspaceConflict(message); };
const stable = (value: unknown): string => JSON.stringify(value, (_, item: unknown) => object(item)
  ? Object.fromEntries(Object.keys(item).sort().filter(key => item[key] !== undefined).map(key => [key, item[key]])) : item);
const same = (a: unknown, b: unknown) => stable(a) === stable(b);

export function otherStoreCodes(state: WorkspaceWire | Data, storeId: string) {
  const values = new Set<string>();
  for (const rows of [state.orders, state.invoices, state.legacy, state.history, state.counts ?? [], state.receipts ?? [], state.adjustments ?? []]) {
    for (const row of rows) values.add(row.store);
  }
  for (const map of [state.draft, state.prices, state.reorder ?? {}]) {
    for (const entry of Object.keys(map)) {
      const scope: unknown = JSON.parse(entry);
      if (!Array.isArray(scope) || typeof scope[0] !== "string") throw new WorkspaceConflict("Invalid store scope in procurement data.");
      values.add(scope[0]);
    }
  }
  return [...values].filter(value => value !== storeId);
}

function uniqueRows(rows: { id: string }[], label: string) {
  if (!Array.isArray(rows) || rows.length > 5000 || rows.some(row => !object(row) || !shortText(row.id, 2000) || !row.id) ||
    new Set(rows.map(row => row.id)).size !== rows.length) fail(`Invalid or duplicated ${label} IDs.`);
}

function validateState(manifest: WorkspaceManifest, storeId: string) {
  const state = manifest.state;
  uniqueRows(state.catalog.products, "product");
  uniqueRows(state.orders, "order");
  uniqueRows(state.invoices, "invoice");
  uniqueRows(state.legacy, "legacy invoice");
  uniqueRows(state.counts ?? [], "stock count");
  uniqueRows(state.receipts ?? [], "receipt");
  uniqueRows(state.adjustments ?? [], "stock adjustment");
  if (!storeId || otherStoreCodes(state, storeId).length) fail("This store cannot accept another store's records. Review old store codes and re-export; nothing was imported.");
  const invoiceIds = new Set(state.invoices.map(row => row.id)), productIds = new Set(state.catalog.products.map(row => row.id));
  const documentHashes = new Set<string>();
  for (const id of Object.keys(state.invoicePhotos ?? {})) if (!invoiceIds.has(id)) fail("An invoice photo does not belong to an invoice.");
  for (const id of Object.keys(state.productPhotos ?? {})) if (!productIds.has(id)) fail("A product photo does not belong to a catalogue item.");
  for (const invoice of state.invoices) {
    if (!shortText(invoice.supplier, 200) || !invoice.supplier.trim() || !shortText(invoice.number, 200) || !shortText(invoice.digest, 128) ||
      !Array.isArray(invoice.lines) || invoice.lines.length > 500 || !Array.isArray(invoice.audit)) fail("Invalid invoice metadata.");
    uniqueRows(invoice.lines, "invoice line");
    const hashes = new Set([invoice.digest, ...(invoice.imageDigests ?? []), ...(state.invoicePhotos?.[invoice.id] ?? []).map(photo => photo.digest)].filter(Boolean));
    if ([...hashes].some(hash => documentHashes.has(hash))) fail("An invoice original is already attached to another procurement document.");
    for (const hash of hashes) documentHashes.add(hash);
  }
  return state;
}

export function verifiedLedger(state: WorkspaceWire): LedgerItem[] {
  const rows: LedgerItem[] = [], identities = new Set<string>(), digests = new Set<string>();
  function add(id: string, supplier: string, number: string, hashes: string[]) {
    const identity = key(canonical(supplier), invoiceNumber(number));
    if (!invoiceNumber(number) || identities.has(identity) || hashes.some(hash => digests.has(hash))) {
      fail("Possible duplicate confirmed invoice number or original file. Review it in the current workspace before importing or approving again.");
    }
    identities.add(identity);
    for (const hash of hashes) digests.add(hash);
    rows.push({ invoice_id: id, identity, file_digests: hashes });
  }
  for (const invoice of state.legacy) add(`legacy:${invoice.id}`, invoice.supplier, invoice.number, []);
  const linkedLegacy = new Set<string>();
  for (const invoice of state.invoices) {
    if (!invoice.cost) continue;
    const hashes = [...new Set([invoice.digest, ...(invoice.imageDigests ?? []), ...(state.invoicePhotos?.[invoice.id] ?? []).map(photo => photo.digest)].filter(Boolean))];
    if (invoice.cost.legacyId) {
      const existing = state.legacy.find(row => row.id === invoice.cost?.legacyId);
      if (!existing || linkedLegacy.has(existing.id) || canonical(existing.supplier) !== canonical(invoice.supplier) ||
          invoiceNumber(existing.number) !== invoiceNumber(invoice.cost.number) || existing.date !== invoice.cost.date ||
          decimal(existing.total) !== decimal(invoice.cost.total) || decimal(existing.gst) !== decimal(invoice.cost.gst)) fail("Unsupported or repeated legacy invoice link.");
      if (hashes.some(hash => digests.has(hash))) fail("This invoice file is already linked to another confirmed cost.");
      const old = rows.find(row => row.invoice_id === `legacy:${existing!.id}`)!;
      old.file_digests = hashes;
      for (const hash of hashes) digests.add(hash);
      linkedLegacy.add(existing!.id);
      continue;
    }
    add(invoice.id, invoice.supplier, invoice.cost.number, hashes);
  }
  return rows;
}

const immutableOrder = (order: Order) => ({ ...order, expectedDelivery: undefined, cancelledAt: undefined });
// Blobs are represented by registered object IDs on this side; accounting rules don't read file bytes.
export function accountingState(state: WorkspaceWire): Data {
  return { ...state, productPhotos: undefined, invoicePhotos: undefined,
    invoices: state.invoices.map(({ file, ...invoice }) => ({ ...invoice, file: file ? {} as File : undefined })) };
}

export function prepareWorkspaceWrite(previous: WorkspaceManifest, incoming: WorkspaceManifest, role: WorkspaceRole, actor: string,
  importing: boolean, when: string, storeId: string) {
  const next = validateState(incoming, storeId), before = previous.state;
  if (next.version !== before.version) fail("A different device saved a newer version. Your unsaved edits are still on this screen.");
  if (importing) {
    if (role !== "OWNER" || before.version !== 0) fail("An initial reviewed import is Owner-only and requires an empty set of procurement records for this store.");
    if (next.invoices.length || next.legacy.length || next.history.length || Object.keys(next.prices).length ||
        next.counts?.length || next.receipts?.length || next.adjustments?.length || next.referencePriceHistory?.length) {
      fail("Invoices, approved costs, reviewed prices and inventory reconciliation records cannot be imported from a browser backup.");
    }
    return verifiedLedger(next);
  }
  if (!same(before.referencePriceHistory ?? [], next.referencePriceHistory ?? [])) fail("Reference-price history can only be written by the Owner review action.");
  if (!same(before.legacy, next.legacy)) fail("Legacy costs can only be brought in through the explicit backup import.");
  for (const order of before.orders) {
    const candidate = next.orders.find(row => row.id === order.id);
    if (!candidate || !same(immutableOrder(order), immutableOrder(candidate))) fail("Existing order snapshots cannot be rewritten.");
  }
  for (const invoice of before.invoices) {
    const candidate = next.invoices.find(row => row.id === invoice.id);
    if (!candidate) fail("Existing invoices cannot be deleted.");
    const protectedInvoice = (row: WorkspaceWire["invoices"][number]) => ({
      store: row.store, supplier: row.supplier, kind: row.kind, against: row.against,
      file: row.file, imageDigests: row.imageDigests, number: row.number, date: row.date, category: row.category,
      currency: row.currency, total: row.total, gst: row.gst, shipping: row.shipping, discount: row.discount,
      cost: row.cost, orderId: row.orderId, orderIds: row.orderIds, orderReferences: row.orderReferences,
      lines: row.lines.map(line => ({ code: line.code, description: line.description, qty: line.qty, unit: line.unit,
        pack: line.pack, price: line.price, amount: line.amount, gst: line.gst, basis: line.basis, special: line.special, orderAllocations: line.orderAllocations })),
    });
    if (invoice.cost && (!same(protectedInvoice(invoice), protectedInvoice(candidate!)) ||
        !same(before.invoicePhotos?.[invoice.id] ?? [], next.invoicePhotos?.[invoice.id] ?? []))) fail("Confirmed invoice amounts and originals cannot be rewritten.");
  }
  for (const id of before.catalog.products.map(row => row.id)) if (!next.catalog.products.some(row => row.id === id)) fail("Deactivate a catalogue item instead of deleting its ID.");
  for (const field of ["counts", "receipts", "adjustments"] as const) {
    const updated = (next[field] ?? []) as { id: string }[];
    if ((before[field] ?? []).some(row => !same(row, updated.find(candidate => candidate.id === row.id)))) fail("Existing stock records cannot be rewritten; use an adjustment.");
  }
  if (next.history.length < before.history.length || !same(next.history.slice(0, before.history.length), before.history)) fail("Price history is append-only.");
  const addedHistory = next.history.slice(before.history.length);
  const costApprovals = next.invoices.filter(invoice => invoice.cost && !before.invoices.some(row => row.id === invoice.id && row.cost));
  const priceChanges = [...new Set([...Object.keys(before.prices), ...Object.keys(next.prices)])].filter(id => !same(before.prices[id], next.prices[id]));
  if (role !== "OWNER" && (addedHistory.length || costApprovals.length || priceChanges.length ||
    before.catalog.products.some(product => next.catalog.products.some(row => row.id === product.id && !same(row.price, product.price))))) {
    fail("Only a workspace Owner can confirm purchase costs or change an existing reference price.");
  }
  if (costApprovals.length > 1 || addedHistory.length > 1) fail("Review one cost or price change at a time.");
  const current = accountingState(before), updated = accountingState(next);
  for (const [scope, draft] of Object.entries(next.draft)) {
    if (same(before.draft[scope], draft)) continue;
    const [, supplier] = JSON.parse(scope) as [string, string];
    const problem = requestedDeliveryIssue(next.methods[key(supplier)], draft.requestedDelivery, new Date(when));
    if (problem) fail(problem);
  }
  for (const order of next.orders.filter(row => !before.orders.some(old => old.id === row.id))) {
    const draft = { ...emptyDraft(), note: order.note, orderNumber: order.number, requestedDelivery: order.requestedDelivery,
      lines: Object.fromEntries(order.lines.map(line => [line.id, { qty: line.qty, note: line.note }])) };
    const blockers = minimumOrderBlocks(current.methods[key(order.supplier)], selectedLines(current, storeId, order.supplier, draft),
      draft.requestedDelivery ?? "", new Date(when));
    const dateProblem = requestedDeliveryIssue(current.methods[key(order.supplier)], draft.requestedDelivery, new Date(when));
    if (dateProblem) fail(dateProblem);
    if (blockers.length) fail(blockers.join(" "));
    const verified = snapshot(current, storeId, order.supplier, draft, order.id, when);
    if (!same(verified.lines, order.lines) || !same(verified.supplierRules, order.supplierRules)) fail("The order snapshot does not match current products and supplier rules.");
    order.at = when;
  }
  for (const invoice of costApprovals) {
    if (invoice.source === "mock") fail("Simulated OCR cannot be used to confirm a test database cost.");
    const normalized = updated.invoices.find(row => row.id === invoice.id)!;
    const { cost, ...unconfirmed } = normalized;
    const reconcileAccepted = unconfirmed.audit.some(message => message.endsWith("Reconciliation exception acknowledged"));
    const approved = approveCost(current, unconfirmed, when, reconcileAccepted, cost?.legacyId);
    const proposed = { ...cost, at: undefined };
    const reproduced = { ...approved, at: undefined };
    if (!same(proposed, reproduced)) fail("The submitted cost does not match verified invoice fields.");
    invoice.cost = approved;
    invoice.audit.push(`${when} · Authenticated approver ${actor}`);
  }
  for (const review of addedHistory) {
    const invoice = updated.invoices.find(row => row.id === review.invoiceId);
    const line = invoice?.lines.find(row => row.id === review.lineId);
    if (!invoice || !line || invoice.source === "mock" || invoiceOrderReviewError(current, invoice) || line.productId !== review.productId ||
      !validDate(invoice.date) || !invoice.number.trim() || before.history.some(row => row.invoiceId === invoice.id && row.lineId === line.id)) fail("The invoice or price review is invalid.");
    if (next.invoices.some(other => other.id !== invoice!.id && canonical(other.supplier) === canonical(invoice!.supplier) &&
      invoiceNumber(other.number) === invoiceNumber(invoice!.number) && !!other.cost)) fail("A matching invoice has already been confirmed.");
    const priceId = key(storeId, review.productId);
    const comparison = comparePrice(current, invoice!, line!);
    const newProduct = next.catalog.products.find(row => row.id === review.productId && !before.catalog.products.some(old => old.id === row.id));
    const fromNew = newProduct && matchProduct(current, invoice!.supplier, line!).candidates.length === 0 && !review.old &&
      review.next.effective === invoice!.date && decimal(review.next.amount, 4) === decimal(line!.price, 4) &&
      review.next.currency === invoice!.currency && review.next.basis === line!.basis && ["net", "gross"].includes(line!.basis) &&
      newProduct.supplier === invoice!.supplier && newProduct.unit === line!.unit.trim() && newProduct.pack === line!.pack.trim();
    if ((!fromNew && (!comparison.next || comparison.difference === 0n || !same(comparison.next, review.next) || !same(comparison.old, review.old))) ||
        !same(next.prices[priceId], review.next)) fail("Review the current price again; the proposed price could not be verified.");
    review.store = storeId;
    review.supplier = invoice!.supplier;
    review.reviewer = actor;
    review.at = when;
  }
  for (const field of priceChanges) {
    const id = before.catalog.products.find(row => key(storeId, row.id) === field)?.id;
    if (id && !addedHistory.some(row => row.productId === id)) {
      fail("Change an existing reference price through the Owner price review.");
    }
  }
  if (before.catalog.products.some(product => {
    const updatedProduct = next.catalog.products.find(row => row.id === product.id);
    return updatedProduct && (!same(product.price, updatedProduct.price) ||
      (priceFor(current, storeId, product) && product.unit !== updatedProduct.unit));
  })) fail("Review changes to an existing price or its purchase unit through the Owner price editor.");
  for (const invoice of next.invoices) {
    const old = before.invoices.find(row => row.id === invoice.id);
    for (const [id, decision] of Object.entries(invoice.orderReview ?? {})) {
      if (!same(old?.orderReview?.[id], decision)) {
        if (!decision.reason.trim() || !["accept", "reject", "hold"].includes(decision.decision)) fail("Enter a reason and valid invoice review decision.");
        decision.reviewer = actor;
        decision.at = when;
      }
    }
  }
  return verifiedLedger(next);
}
