import { useState } from "react";
import { addDays, melbourneDay, profileSummary } from "../../lib/supply/delivery";
import { decimal, key, priceFor, validDate, type Data, type Draft, type Order } from "../../lib/supply/model";
import { outstanding, purchaseHistory, recordReceipt, stockItem, stockKey, stockQty, stockRecords, suggestOrder, uniqueOrders, type ReorderSettings, type StockAdjustment } from "../../lib/supply/stock";
import type { Product } from "../../lib/supply/catalog";
import { stepForProduct } from "../../lib/supply/purchase-quantity";
import type { Commit } from "./SupplyOrder";
import styles from "../../styles/Supply.module.css";

type Props = {
  data: Data; store: string; supplier: string; busy: boolean; commit: Commit;
  onStatus: (message: string) => void;
};
const dateNow = () => melbourneDay(new Date());
const uid = () => crypto.randomUUID();
const read = (form: FormData, name: string) => String(form.get(name) ?? "").trim();

export function PurchaseHistory({ data, store, supplier, busy, commit, onStatus }: Props) {
  const today = dateNow();
  const [from, setFrom] = useState(() => addDays(today, -55));
  const [through, setThrough] = useState(today);
  const [cancelId, setCancelId] = useState("");
  const orders = uniqueOrders(data, store, supplier);
  const summary = purchaseHistory(orders, from, through);
  function cancel(order: Order) {
    if (data.receipts?.some(record => record.orderId === order.id)) return onStatus("This order has recorded receipts. Correct stock through an adjustment.");
    void commit({ ...data, orders: data.orders.map(row => row.id === order.id ? { ...row, cancelledAt: new Date().toISOString() } : row) },
      "Order marked cancelled. Its snapshot is retained.").then(ok => { if (ok) setCancelId(""); });
  }
  return <>
    <section className={styles.card}>
      <h2>采购记录 · {supplier}</h2>
      <p>Quantities from orders marked as placed. Weekly averages cover the selected date range. Receipt and usage data are separate.</p>
      <div className={styles.grid}>
        <label>Purchase period from<input type="date" value={from} onChange={e => setFrom(e.target.value)} /></label>
        <label>Purchase period through<input type="date" value={through} onChange={e => setThrough(e.target.value)} /></label>
      </div>
      {(!from || !through || from > through) ? <p>Choose a valid start and end date.</p> :
        !summary.length ? <p>No placed orders for this supplier in the selected period.</p> : summary.map(row => <article className={styles.line} key={row.id}>
          <h3>{row.name}</h3><p>{row.unit} · {row.pack}</p>
          <p>Most recent in period: {row.recent} · {stockQty(row.recentQty)} {row.unit}</p>
          <p>Total ordered: {stockQty(row.total)} {row.unit} · Weekly average: {stockQty(row.perWeek)} {row.unit}</p>
          <p>Typical interval: {row.typical === null ? "At least two order days needed" : `${row.typical} days (median)`}</p>
          <details><summary>Weekly purchase trend</summary>
            {row.trend.map(week => <p key={week.start}>{week.start} – {week.end}: {stockQty(week.qty)} {row.unit}</p>)}
          </details>
        </article>)}
    </section>
    <section className={styles.card}>
      <h2>已下单</h2>
      {orders.map(order => <details key={order.id}><summary>{order.number || "No order number"} · {melbourneDay(new Date(order.at))}</summary>
        <p>Requested delivery: {order.requestedDelivery || "Unrecorded"}</p>
        <form onSubmit={e => {
          e.preventDefault();
          const date = read(new FormData(e.currentTarget), "date");
          if (date && (!validDate(date) || date < melbourneDay(new Date(order.at)))) return onStatus("Enter a confirmed date on or after the order date.");
          void commit({ ...data, orders: data.orders.map(row => row.id === order.id ? { ...row, expectedDelivery: date } : row) }, "Supplier-confirmed arrival saved.");
        }} className={styles.actions}>
          <label>Supplier-confirmed arrival<input type="date" name="date" defaultValue={order.expectedDelivery || ""} /></label>
          <button type="submit" disabled={busy}>Save confirmed date</button>
        </form>
        {order.lines.map(line => <p key={line.id}>{line.name} · {line.qty} {line.unit ?? "unit unconfirmed"} · {line.pack ?? "pack unconfirmed"}</p>)}
        {cancelId === order.id ? <div className={styles.actions}><p>Cancel this order in purchase history?</p>
          <button type="button" disabled={busy} onClick={() => cancel(order)}>Confirm cancellation</button>
          <button type="button" onClick={() => setCancelId("")}>Back</button></div> :
          <button type="button" disabled={busy || data.receipts?.some(row => row.orderId === order.id)} onClick={() => setCancelId(order.id)}>Mark cancelled</button>}
      </details>)}
      {!orders.length && <p>No active placed orders.</p>}
      {data.orders.filter(o => o.store === store && o.supplier === supplier && o.cancelledAt).map(o =>
        <p key={o.id}>Cancelled · {o.number || melbourneDay(new Date(o.at))} · snapshot retained</p>)}
      <details><summary>原始采购快照</summary>
        {data.orders.filter(order => order.store === store && order.supplier === supplier).map(record => <details key={record.id}>
          <summary>{melbourneDay(new Date(record.at))} · {record.number || "无订单号"} · {record.lines.length} 项</summary>
          <p>希望送货日期：{record.requestedDelivery || "未记录"}</p>
          {record.supplierRules && <p>下单时供应商规则：{profileSummary(record.supplierRules)}</p>}
          {record.email && <details><summary>订购邮件快照</summary>
            <p>{record.email.recipient}</p><p>{record.email.subject}</p><p className={styles.source}>{record.email.body}</p>
          </details>}
          {record.note && <p>{record.note}</p>}
          {record.lines.map(line => <p key={line.id}>{line.qty} {line.unit} · {line.name} · {line.pack ?? "规格待确认"} · {line.price?.amount ?? "价格待确认"}{line.price?.currency ? ` ${line.price.currency}` : ""}{line.note && ` · ${line.note}`}{(line.categoryLabelAtOrder || line.categoryAtOrder) && ` · ${line.categoryLabelAtOrder || line.categoryAtOrder}`}</p>)}
        </details>)}
      </details>
    </section>
  </>;
}

export function StockPlanning({ data, store, supplier, busy, commit, onStatus, draft, onApply }: Props & {
  draft: Draft; onApply: (productId: string, qty: string) => void;
}) {
  const [productId, setProductId] = useState("");
  const [includeInactive, setIncludeInactive] = useState(false);
  const products = data.catalog.products.filter(p => p.supplier === supplier && (!p.inactive || includeInactive));
  const product = products.find(p => p.id === productId);
  return <>
    <section className={styles.card}><h2>Stock &amp; Reorder</h2>
      <label className={styles.check}><input type="checkbox" checked={includeInactive} onChange={e => setIncludeInactive(e.target.checked)} />也查看已停用商品的库存记录</label>
      <label>Stock product<select aria-label="Stock product" value={product?.id ?? ""} onChange={e => setProductId(e.target.value)}>
        <option value="">Choose a product</option>{products.map(p => <option key={p.id} value={p.id}>{p.name} · {p.unit ?? "?"} · {p.pack ?? "?"}{p.inactive ? " · 已停用" : ""}</option>)}
      </select></label>
    </section>
    {product && <StockProduct key={product.id} {...{ data, store, supplier, busy, commit, onStatus, product, draft, onApply }} />}
  </>;
}

function StockProduct({ data, store, supplier, busy, commit, onStatus, product, draft, onApply }: Props & {
  product: Product; draft: Draft; onApply: (productId: string, qty: string) => void;
}) {
  const [showRecommendation, setShowRecommendation] = useState(false);
  const [receiptOrder, setReceiptOrder] = useState("");
  const item = stockItem(store, product);
  if (!item) return <section className={styles.card}>
    <p>Verify the purchase unit and pack size in Supply List before recording stock for this product.</p>
    <p>Current reference price: {priceFor(data, store, product)?.amount ?? "Unknown"}</p>
  </section>;
  const now = new Date(), today = melbourneDay(now), identity = stockKey(item);
  const orders = uniqueOrders(data, store, supplier);
  const savedSettings = data.reorder?.[identity];
  const records = stockRecords(data, item);
  const recommendation = suggestOrder(data, item, product, orders, data.methods[key(supplier)], savedSettings, now);
  const balance = recommendation.stock;
  const pending = orders.filter(order => !!outstanding(data, item, order)?.remaining);
  const open = pending.find(order => order.id === receiptOrder) ?? pending[0];
  const validInputDate = (date: string) => validDate(date) && date <= today;

  return <>
    <section className={styles.card}>
      <h2>Stock records · {product.name}</h2><p>{item.unit} · {item.pack}</p>
      <details open><summary>Record actual receipt</summary>
        <p>Actual date and quantity. Partial deliveries leave an unreceived balance.</p>
        {open ? <form onSubmit={e => {
          e.preventDefault();
          const form = e.currentTarget, fields = new FormData(form);
          try {
            const next = recordReceipt(data, item, open, uid(), read(fields, "date"), read(fields, "qty"), today);
            void commit(next, "Actual receipt recorded.").then(ok => { if (ok) form.reset(); });
          } catch (error) { onStatus((error as Error).message); }
        }}>
          <div className={styles.grid}>
            <label>Order to receive<select aria-label="Order to receive" value={open.id} onChange={e => setReceiptOrder(e.target.value)}>{pending.map(order =>
              <option key={order.id} value={order.id}>{order.number || melbourneDay(new Date(order.at))} · {stockQty(outstanding(data, item, order)!.remaining)} {item.unit} remaining</option>)}</select></label>
            <label>Actual receipt date<input required type="date" name="date" max={today} defaultValue={today} /></label>
            <label>Received quantity<input required inputMode="decimal" name="qty" /></label>
          </div>
          <button type="submit" disabled={busy}>Save receipt</button>
        </form> : <p>No unreceived quantities for this exact purchase unit and pack.</p>}
      </details>
      <details><summary>Record closing stock count</summary>
        <p>Count at the end of the date shown. Movements on that date are included in the count.</p>
        <form onSubmit={e => {
          e.preventDefault();
          const form = e.currentTarget, fields = new FormData(form), date = read(fields, "date"), qty = read(fields, "qty");
          if (!validInputDate(date) || decimal(qty, 3) === null) return onStatus("Check the count date and non-negative quantity.");
          if (records.counts.some(row => row.date === date)) return onStatus("A count for that date already exists. Use a stock adjustment to record corrections.");
          const previousCount = records.counts.findLast(row => row.date < date);
          if (fields.has("complete") && !previousCount) return onStatus("Record the opening count before confirming movement coverage.");
          const counts = [...data.counts ?? [], { ...item, id: uid(), date, qty, note: read(fields, "note"),
            coverageFrom: fields.has("complete") ? previousCount?.id : undefined }];
          void commit({ ...data, counts }, "Stock count saved.").then(ok => { if (ok) form.reset(); });
        }}>
          <div className={styles.grid}>
            <label>Count date<input required type="date" name="date" max={today} defaultValue={today} /></label>
            <label>Stock on hand ({item.unit})<input required inputMode="decimal" name="qty" /></label>
            <label>Count note<input name="note" /></label>
          </div>
          <label className={styles.check}><input type="checkbox" name="complete" /> Receipts, waste and adjustments are complete since the previous count, including any days with none.</label>
          <button type="submit" disabled={busy}>Save stock count</button>
        </form>
      </details>
      <details><summary>Record waste or adjustment</summary>
        <form onSubmit={e => {
          e.preventDefault();
          const form = e.currentTarget, fields = new FormData(form), date = read(fields, "date"), qty = read(fields, "qty"), reason = read(fields, "reason");
          if (!validInputDate(date) || !decimal(qty, 3) || !reason) return onStatus("Enter a valid date, positive quantity and reason.");
          const kind = read(fields, "kind") as StockAdjustment["kind"];
          const adjustments = [...data.adjustments ?? [], { ...item, id: uid(), kind, date, qty, reason }];
          void commit({ ...data, adjustments }, "Stock adjustment saved.").then(ok => { if (ok) form.reset(); });
        }}>
          <div className={styles.grid}>
            <label>Adjustment type<select name="kind"><option value="waste">Waste</option><option value="increase">Increase</option><option value="decrease">Decrease</option></select></label>
            <label>Adjustment date<input required type="date" name="date" max={today} defaultValue={today} /></label>
            <label>Adjustment quantity<input required inputMode="decimal" name="qty" /></label>
            <label>Reason<input required name="reason" /></label>
          </div>
          <button type="submit" disabled={busy}>Save adjustment</button>
        </form>
      </details>
      <details><summary>View stock records</summary>
        {records.counts.map(row => <p key={row.id}>{row.date} · Stock count {row.qty} {item.unit} · {row.note}</p>)}
        {records.receipts.map(row => <p key={row.id}>{row.date} · Actual receipt {row.qty} {item.unit} · order {data.orders.find(o => o.id === row.orderId)?.number || row.orderId.slice(0, 8)}</p>)}
        {records.adjustments.map(row => <p key={row.id}>{row.date} · {row.kind} {row.qty} {item.unit} · {row.reason}</p>)}
      </details>
    </section>
    <section className={styles.card}>
      <h2>Reorder suggestion</h2>
      {balance.latest && <p>Last count: {balance.latest.qty} {item.unit} · {balance.latest.date}</p>}
      {balance.period && balance.decrease !== undefined && <p>{balance.first?.date} to {balance.latest?.date} · received {stockQty(balance.period.received)} · gross stock removed {stockQty(balance.decrease)} · recorded waste {stockQty(balance.period.waste)} · other reductions {stockQty(balance.period.decreases)} {item.unit}</p>}
      {balance.use !== undefined && <p>Estimated usage: {stockQty(balance.use)} {item.unit} over {balance.days} days.</p>}
      <p>Ordered and not yet received: {stockQty(recommendation.pending)} {item.unit}.</p>
      {recommendation.message ? <><p>{recommendation.message}</p><p>Use Purchase History for ordering reference until stock and delivery details are complete.</p></> : <>
        <p><strong>Suggested: {stockQty(recommendation.suggested!)} {item.unit}</strong></p>
        <p>Under saved rules, earliest delivery is {recommendation.date}. Cover {recommendation.coverage} days with a target of {stockQty(recommendation.target!)} {item.unit} including safety stock.</p>
        <p>Subtract estimated available stock {stockQty(balance.available!)} and confirmed timely deliveries {stockQty(recommendation.timely!)}. Round in increments of {stockQty(recommendation.multiple!)} {item.unit}.</p>
        {recommendation.warns?.map(note => <p key={note} className={styles.error}>{note}</p>)}
        {!!recommendation.suggested && (showRecommendation ? <div className={styles.actions}>
          <p>Set this draft line to {stockQty(recommendation.suggested)} {item.unit}? Current draft quantity: {draft.lines[product.id]?.qty || "0"}.</p>
          <button type="button" disabled={busy} onClick={() => onApply(product.id, stockQty(recommendation.suggested!))}>Confirm quantity in draft</button>
          <button type="button" onClick={() => setShowRecommendation(false)}>Back</button>
        </div> : <button type="button" disabled={busy} onClick={() => setShowRecommendation(true)}>Use suggested quantity</button>)}
      </>}
      <details><summary>Reorder settings</summary>
        <p>All quantities use {item.unit}. Enter zero safety stock if intended. Coverage days count from the earliest delivery.</p>
        <form onSubmit={e => {
          e.preventDefault();
          const values = new FormData(e.currentTarget);
          const settings: ReorderSettings = { safety: read(values, "safety"), coverDays: read(values, "coverDays"), packMultiple: read(values, "packMultiple"), maxStock: read(values, "maxStock"), shelfLife: read(values, "shelfLife") };
          const cover = Number(settings.coverDays), life = Number(settings.shelfLife);
          const increment = stepForProduct(product);
          const multiple = decimal(settings.packMultiple || increment, 3), step = decimal(increment, 3);
          if (decimal(settings.safety, 3) === null || !Number.isInteger(cover) || cover < 1 || cover > 90 || !multiple || !step || multiple % step !== 0n ||
              (settings.maxStock && decimal(settings.maxStock, 3) === null) || (settings.shelfLife && (!Number.isInteger(life) || life < 1 || life > 365))) {
            return onStatus("Check safety stock, coverage days (1–90), pack multiple, storage limit and shelf life (1–365).");
          }
          void commit({ ...data, reorder: { ...data.reorder, [identity]: settings } }, "Reorder settings saved.");
        }}>
          <div className={styles.grid}>
            {([["safety", "Safety stock"], ["coverDays", "Coverage days"], ["packMultiple", "Purchase multiple"], ["maxStock", "Storage limit"], ["shelfLife", "Shelf life days"]] as const).map(([field, label]) =>
              <label key={field}>{label}<input name={field} inputMode="decimal" defaultValue={savedSettings?.[field] ?? (field === "packMultiple" ? stepForProduct(product) : "")} /></label>)}
          </div>
          <button type="submit" disabled={busy}>Save reorder settings</button>
        </form>
      </details>
    </section>
  </>;
}
