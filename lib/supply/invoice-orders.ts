import { canonical, decimal, decimalText, invoiceNumber, lineSubtotal, money, reconciliation, reconciliationNotes, validDate,
  type Data, type Invoice, type InvoiceLine, type Order } from "./model.ts";
import { melbourneDay } from "./delivery.ts";

type SnapshotLine = Order["lines"][number];
export type InvoiceDifference = { id: string; text: string; blocker?: boolean };
export const invoiceOrderIds = (invoice: Invoice) => invoice.orderIds ?? (invoice.orderId ? [invoice.orderId] : []);
const billedLine = (line: InvoiceLine) => !["freight", "discount"].includes(line.special);
export const orderLabel = (order: Order) => order.number || `Unnamed order · ${order.at.slice(0, 10)} · ${order.id.slice(0, 8)}`;
export const eligibleOrders = (data: Data, invoice: Invoice) => data.orders.filter(order => !order.cancelledAt &&
  order.store === invoice.store && canonical(order.supplier) === canonical(invoice.supplier));
const matchesSku = (line: InvoiceLine, row: SnapshotLine) => !!line.code.trim() && canonical(line.code) === canonical(row.code);
const matchesItem = (line: InvoiceLine, row: SnapshotLine) => line.productId ? line.productId === row.id : matchesSku(line, row);
const sameUnitAndPack = (line: InvoiceLine, row: SnapshotLine) => !!line.unit.trim() && !!row.unit && !!line.pack.trim() && !!row.pack &&
  canonical(line.unit) === canonical(row.unit) && canonical(line.pack) === canonical(row.pack);
const suggestsItem = (line: InvoiceLine, row: SnapshotLine) => matchesItem(line, row) ||
  (!!line.description.trim() && canonical(line.description) === canonical(row.name) && sameUnitAndPack(line, row));

export function invoiceOrderCandidates(data: Data, invoice: Invoice) {
  const references = new Set((invoice.orderReferences ?? "").split(/[,;\n]+/).map(invoiceNumber).filter(Boolean));
  return eligibleOrders(data, invoice).flatMap(order => {
    const exact = !!order.number && references.has(invoiceNumber(order.number));
    const overlap = invoice.lines.filter(line => billedLine(line) && order.lines.some(row => suggestsItem(line, row)));
    const quantities = overlap.filter(line => order.lines.some(row => suggestsItem(line, row) && sameUnitAndPack(line, row) &&
      decimal(line.qty, 3) !== null && decimal(line.qty, 3)! <= (decimal(row.qty, 3) ?? 0n))).length;
    const snapshotDate = order.requestedDelivery || (Number.isFinite(Date.parse(order.at)) ? melbourneDay(new Date(order.at)) : "");
    const days = validDate(invoice.date) ? Math.abs(Date.parse(invoice.date) - Date.parse(snapshotDate)) / 86_400_000 : Infinity;
    if (!exact && (!overlap.length || !Number.isFinite(days) || days > 30)) return [];
    const score = (exact ? 10000 : 0) + overlap.length * 20 + quantities * 5 + (Number.isFinite(days) ? Math.max(0, 30 - days) : 0);
    return [{ order, exact, overlap: overlap.length, quantities, days, score }];
  }).sort((a, b) => b.score - a.score || b.order.at.localeCompare(a.order.at) || a.order.id.localeCompare(b.order.id)).slice(0, 8);
}

export function allocationsFor(line: InvoiceLine, orders: Order[]) {
  if (line.orderAllocations?.length) return line.orderAllocations;
  const matches = orders.filter(order => order.lines.filter(row => matchesItem(line, row)).length === 1);
  return matches.length === 1 ? [{ orderId: matches[0].id, qty: line.qty }] : [];
}

export function invoiceOrderDiff(data: Data, invoice: Invoice): InvoiceDifference[] {
  const issues: InvoiceDifference[] = [], ids = invoiceOrderIds(invoice);
  const orders = eligibleOrders(data, invoice).filter(order => ids.includes(order.id));
  const add = (key: string, text: string, blocker = false) => issues.push({ id: JSON.stringify([key, text, ids]), text, blocker });
  if (orders.length !== new Set(ids).size) add("invalid-orders", "An order is cancelled, missing, or belongs to another supplier/location. Remove that association.", true);
  if (invoice.supplierDetected && canonical(invoice.supplierDetected) !== canonical(invoice.supplier)) {
    add("supplier", `Detected supplier “${invoice.supplierDetected}” differs from selected supplier “${invoice.supplier}”. Verify the original.`);
  }
  if (invoice.orderReferences?.trim() && (!orders.length || invoice.orderReferences.split(/[,;\n]+/).map(invoiceNumber)
    .filter(Boolean).some(reference => !orders.some(order => invoiceNumber(order.number) === reference)))) {
    add("references", `Not all invoice order numbers are linked: ${invoice.orderReferences}. Verify the link or record why this invoice stands alone.`);
  }
  for (const [field, source] of Object.entries(invoice.recognition?.fields ?? {})) {
    if (source.confidence !== null && source.confidence < 0.8) add(`confidence:${field}`, `Low recognition confidence for ${field}. Check the source document.`);
  }
  const applied = new Map<string, bigint>();
  for (const [index, line] of invoice.lines.entries()) {
    if (line.confidence !== null && line.confidence < 0.8) add(`confidence:${line.id}`, `Line ${index + 1} has low recognition confidence: ${line.description || "unlabelled item"}. Verify its original values.`);
    if (!orders.length || !billedLine(line) || invoice.kind === "credit") continue;
    const label = `Line ${index + 1} · ${line.description || line.code || "unnamed item"}`;
    const allocations = allocationsFor(line, orders);
    if (!allocations.length) {
      const hits = orders.flatMap(order => order.lines).filter(row => matchesItem(line, row));
      add(line.id, hits.length ? `${label}: allocate this item to the correct order(s).` :
        `${label}: extra item or possible replacement; no confirmed item match in the linked snapshots.`, hits.length > 0);
      continue;
    }
    if (allocations.reduce((sum, part) => sum + (decimal(part.qty, 3) ?? 0n), 0n) !== decimal(line.qty, 3) ||
        allocations.some(part => !decimal(part.qty, 3)) || new Set(allocations.map(part => part.orderId)).size !== allocations.length) {
      add(line.id, `${label}: positive allocations must add up to the invoice quantity.`, true);
      continue;
    }
    for (const part of allocations) {
      const order = orders.find(row => row.id === part.orderId);
      const orderRows = order?.lines.filter(row => matchesItem(line, row)) ?? [];
      if (!order || orderRows.length !== 1) { add(line.id, `${label}: allocated item is not uniquely present on the selected order.`, true); continue; }
      const row = orderRows[0], identifier = JSON.stringify([order.id, row.id]);
      if (!sameUnitAndPack(line, row)) {
        add(`${line.id}:unit:${order.id}`, `${label} · ${orderLabel(order)}: pack or unit differs, or is missing (ordered ${row.pack ?? "?"} / ${row.unit ?? "?"}; billed ${line.pack || "?"} / ${line.unit || "?"}). Not added to comparable units.`);
        continue;
      }
      applied.set(identifier, (applied.get(identifier) ?? 0n) + decimal(part.qty, 3)!);
      const baseline = row.price, price = decimal(line.price, 4);
      const former = baseline && decimal(baseline.amount, 4);
      if (price === null || former === null || baseline?.currency !== invoice.currency || baseline?.basis !== line.basis || line.basis === "unknown") {
        add(`${line.id}:price:${order.id}`, `${label} · ${orderLabel(order)}: snapshot and invoice unit prices are not comparable (currency, GST basis or price missing/mismatched).`);
      } else if (price !== former) {
        add(`${line.id}:price:${order.id}`, `${label} · ${orderLabel(order)}: price ${price > former ? "increased" : "decreased"} from ${baseline.amount} to ${line.price} ${invoice.currency} per ${line.unit}.`);
      }
    }
  }
  if (orders.length && invoice.kind !== "credit") {
    const earlier = data.invoices.filter(other => other.id !== invoice.id && other.cost && other.kind === "invoice" &&
      other.store === invoice.store && canonical(other.supplier) === canonical(invoice.supplier));
    let complete = true, comparableTotal: bigint | null = 0n;
    for (const order of orders) for (const row of order.lines) {
      const id = JSON.stringify([order.id, row.id]), expected = decimal(row.qty, 3);
      if (expected === null) continue;
      let previouslyBilled = 0n;
      for (const previous of earlier) {
        if (!invoiceOrderIds(previous).includes(order.id)) continue;
        const linked = eligibleOrders(data, previous).filter(o => invoiceOrderIds(previous).includes(o.id));
        for (const line of previous.lines) if (billedLine(line) && matchesItem(line, row) && sameUnitAndPack(line, row)) {
          previouslyBilled += allocationsFor(line, linked).filter(part => part.orderId === order.id).reduce((sum, part) => sum + (decimal(part.qty, 3) ?? 0n), 0n);
        }
      }
      const current = applied.get(id) ?? 0n, billed = current + previouslyBilled;
      if (billed !== expected || previouslyBilled) complete = false;
      const summary = `${orderLabel(order)} · ${row.name}: ordered ${row.qty}, earlier invoiced ${decimalText(previouslyBilled, 3)}, this invoice ${decimalText(current, 3)} ${row.unit ?? ""}.`;
      if (billed > expected) add(`over:${id}`, `${summary} Invoiced quantity exceeds the snapshot.`);
      else if (billed < expected && !invoice.partialBilling) add(`under:${id}`, `${summary} Unbilled quantity remains. Mark partial billing or review the difference; it is not evidence of a stock shortage.`);
      const subtotal = lineSubtotal(row);
      if (comparableTotal !== null) comparableTotal = subtotal !== null && row.price?.basis === "gross" && row.price.currency === invoice.currency
        ? comparableTotal + subtotal : null;
    }
    const total = decimal(invoice.total);
    if (decimal(invoice.shipping) || invoice.lines.some(line => line.special === "freight")) {
      add("freight", `Invoice includes freight (header ${invoice.shipping || "?"}). The saved order does not fix an actual freight charge; verify against supplier terms.`);
    }
    if (decimal(invoice.discount) || invoice.lines.some(line => line.special === "discount")) {
      add("discount", `Invoice includes a discount (header ${invoice.discount || "?"}). The saved order does not record an agreed discount; verify it against the original.`);
    }
    if (complete && comparableTotal !== null && total !== null && total !== comparableTotal) {
      add("total", `Invoice total ${invoice.currency} ${money(total)} differs from the snapshot merchandise total (incl. GST) ${money(comparableTotal)}. Snapshot freight and discounts were not committed amounts.`);
    }
  }
  if (orders.length || invoice.recognition) {
    const diff = reconciliation(invoice);
    if (diff !== 0n) add("reconciliation", diff === null ? "Invoice line, freight, discount, GST and total reconciliation is incomplete." :
      `Invoice lines, freight, discount and GST differ from the stated total by ${invoice.currency} ${money(diff)}.`);
    for (const note of reconciliationNotes(invoice)) add(`reconcile:${note}`, note);
  }
  return issues;
}

export function invoiceOrderReviewError(data: Data, invoice: Invoice) {
  if (invoice.source === "mock" && (invoice.file || invoice.imageDigests?.length)) return "Simulation values cannot approve an attached invoice. Clear them and review the actual document first.";
  const issues = invoiceOrderDiff(data, invoice);
  if (issues.some(issue => {
    const approval = invoice.orderReview?.[issue.id];
    return issue.blocker || approval?.decision !== "accept" || !approval.reviewer.trim() || !approval.reason.trim();
  })) return "Resolve or explicitly accept each invoice difference with a reviewer and reason before approval.";
  return null;
}
