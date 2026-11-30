import { useState } from "react";
import { allocationsFor, eligibleOrders, invoiceOrderCandidates, invoiceOrderDiff, invoiceOrderIds, orderLabel } from "../../lib/supply/invoice-orders";
import { canonical, decimal, decimalText, type Data, type Invoice, type InvoiceLine } from "../../lib/supply/model";
import styles from "../../styles/Supply.module.css";

export function InvoiceOrderReview({ data, invoice, locked, reviewer, onChange }: {
  data: Data; invoice: Invoice; locked: boolean; reviewer: string; onChange: (patch: Partial<Invoice>) => void;
}) {
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const ids = invoiceOrderIds(invoice);
  const candidates = invoiceOrderCandidates(data, invoice);
  const possible = eligibleOrders(data, invoice);
  const linked = possible.filter(order => ids.includes(order.id));
  const differences = invoiceOrderDiff(data, invoice);
  function link(id: string, add: boolean) {
    onChange({ orderIds: add ? [...ids, id] : ids.filter(value => value !== id), orderId: undefined,
      lines: invoice.lines.map(line => ({ ...line, orderAllocations: line.orderAllocations?.filter(part => part.orderId !== id) })) });
  }
  function allocate(line: InvoiceLine, orderId: string, qty: string) {
    const allocations = allocationsFor(line, linked).filter(part => part.orderId !== orderId);
    if (qty.trim()) allocations.push({ orderId, qty });
    onChange({ lines: invoice.lines.map(row => row.id === line.id ? { ...row, orderAllocations: allocations } : row) });
  }
  return <section aria-label="Invoice order comparison" className={styles.line}>
    <h3>Match orders and review differences</h3>
    <fieldset disabled={locked}>
      <label>Order number(s) on invoice<input value={invoice.orderReferences ?? ""} placeholder="Separate order numbers with commas"
        onChange={event => onChange({ orderReferences: event.target.value })} /></label>
      {invoice.supplierDetected !== undefined && <label>Supplier on document<input value={invoice.supplierDetected}
        onChange={event => onChange({ supplierDetected: event.target.value })} /></label>}
      {candidates.length ? <ul>{candidates.map(candidate => <li key={candidate.order.id}>
        <label className={styles.check}><input type="checkbox" checked={ids.includes(candidate.order.id)} onChange={event => link(candidate.order.id, event.target.checked)} />
          {orderLabel(candidate.order)} · {candidate.exact ? "Exact order number" : `${candidate.overlap} shared item(s) · ${candidate.quantities} compatible quantities · ${candidate.days} day(s) apart`}</label>
      </li>)}</ul> : <p>No likely order match. You can review this invoice on its own.</p>}
      <details><summary>Choose other orders or review links</summary>
        {possible.filter(order => !candidates.some(candidate => candidate.order.id === order.id)).map(order =>
          <label className={styles.check} key={order.id}><input type="checkbox" checked={ids.includes(order.id)} onChange={event => link(order.id, event.target.checked)} /> {orderLabel(order)}</label>)}
        {ids.filter(id => !possible.some(order => order.id === id)).map(id =>
          <button type="button" key={id} onClick={() => link(id, false)}>Remove unavailable order association</button>)}
        {!possible.length && <p>No eligible saved order snapshots.</p>}
      </details>
      {linked.length > 0 && <label className={styles.check}><input type="checkbox" checked={!!invoice.partialBilling}
        onChange={event => onChange({ partialBilling: event.target.checked })} /> This invoice covers only part of the order(s)</label>}
    </fieldset>
    <div className={styles.grid}>
      <div><h4>Saved order snapshots</h4>
        {linked.map(order => <details key={order.id} open><summary>{orderLabel(order)}</summary>
          {order.lines.map(row => {
            const received = (data.receipts ?? []).filter(receipt => receipt.orderId === order.id && receipt.productId === row.id &&
              canonical(receipt.unit) === canonical(row.unit ?? "") && canonical(receipt.pack) === canonical(row.pack ?? ""))
              .reduce((sum, receipt) => sum + (decimal(receipt.qty, 3) ?? 0n), 0n);
            return <p key={row.id}>{row.name} · {row.code || "No SKU"} · {row.pack || "Pack unknown"} · {row.qty} {row.unit} · {row.price ?
              `${row.price.currency ?? "?"} ${row.price.amount}/${row.unit} (${row.price.basis} GST basis)` : "Price unknown"} · actual received: {decimalText(received, 3)}</p>;
          })}
        </details>)}
        {!linked.length && <p>No order linked. Historical and unplanned purchases can be reviewed independently.</p>}
      </div>
      <div><h4>Invoice under review</h4>
        <p>{invoice.currency || "Currency unknown"} · total {invoice.total || "?"} · GST {invoice.gst || "?"} · freight {invoice.shipping || "?"} · discount {invoice.discount || "?"}</p>
        {invoice.lines.map((line, index) => <div key={line.id}>
          <p>{line.description || line.code || `Line ${index + 1}`} · {line.pack || "Pack unknown"} · {line.qty || "?"} {line.unit} · unit {line.price || "?"} · line {line.amount || "?"}</p>
          {linked.length > 1 && !["discount", "freight"].includes(line.special) && <details><summary>Allocate line {index + 1} across linked orders</summary>
            <fieldset disabled={locked}>
              {linked.map(order => <label key={order.id}>Quantity on {orderLabel(order)}<input inputMode="decimal"
                value={allocationsFor(line, linked).find(part => part.orderId === order.id)?.qty ?? ""}
                onChange={event => allocate(line, order.id, event.target.value)} /></label>)}
            </fieldset>
          </details>}
        </div>)}
      </div>
    </div>
    <p>Invoices do not record receipt or change inventory. Enter actual deliveries separately in Stock &amp; Reorder.</p>
    <h4>Differences{differences.length ? ` · ${differences.length}` : ""}</h4>
    {!differences.length && <p>No differences detected from the available, comparable data.</p>}
    {differences.map((issue, index) => {
      const reviewed = invoice.orderReview?.[issue.id];
      const reason = reasons[issue.id] ?? reviewed?.reason ?? "";
      const actions = [["accept", "Accept difference"], ["reject", "Reject difference"], ["hold", "Defer difference"]] as const;
      return <div key={issue.id} className={styles.line}>
        <p className={styles.error}>{issue.text}</p>
        {reviewed && <p>{reviewed.decision} · {reviewed.reviewer} · {reviewed.reason}</p>}
        {issue.blocker ? <p>Correct this before continuing.</p> : <fieldset disabled={locked}>
          <label>Reason for difference {index + 1}<input value={reason} maxLength={500}
            onChange={event => setReasons(previous => ({ ...previous, [issue.id]: event.target.value }))} /></label>
          <div className={styles.actions}>{actions.map(([decision, label]) => <button key={decision} type="button" disabled={!reason.trim() || !reviewer.trim()} onClick={() => {
            const entry = { decision, reason: reason.trim(), reviewer: reviewer.trim(), at: new Date().toISOString() };
            onChange({ orderReview: { ...invoice.orderReview, [issue.id]: entry },
              audit: [...invoice.audit, `${entry.at} · ${entry.reviewer} · ${label} · ${issue.text} · ${entry.reason}`] });
          }}>{label}</button>)}</div>
        </fieldset>}
      </div>;
    })}
  </section>;
}
