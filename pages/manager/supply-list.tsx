import type { GetServerSideProps } from "next";
import Head from "next/head";
import { useEffect, useRef, useState } from "react";
import { readCatalog, type Catalog } from "../../lib/supply/catalog";
import { allowSupplyDemo } from "../../lib/supply/demo-access";
import { load, save } from "../../lib/supply/local-store";
import { emptyDraft, key, mergeCatalog, totalCost, money, quantity, type Data, type Draft } from "../../lib/supply/model";
import { SupplyOrder } from "../../components/supply/SupplyOrder";
import { InvoiceReview } from "../../components/supply/InvoiceReview";
import { STORE, conflictingDrafts, restoreDraft, storeInventory, transferStore } from "../../lib/supply/stores";
import { PurchaseHistory, StockPlanning } from "../../components/supply/StockPlanning";
import { categories, effectiveCategory } from "../../lib/supply/categories";
import { ProductBackup } from "../../components/supply/ProductBackup";
import { CatalogueProductEditor } from "../../components/supply/CatalogueProductEditor";
import { FullBackup } from "../../components/supply/FullBackup";
import { SupplyAccess } from "../../components/supply/SupplyAccess";
import { sharedSupplyStore, type SharedSupplyStore } from "../../lib/supply/shared-store";
import styles from "../../styles/Supply.module.css";

export const getServerSideProps: GetServerSideProps = async ({ req, res }) => {
  res.setHeader("Cache-Control", "private, no-store");
  if (!allowSupplyDemo(req)) {
    return process.env.WAK_SUPPLY_ENABLED === "1"
      ? { props: { shared: true, incoming: null } }
      : { notFound: true };
  }
  try {
    const { Workbook } = await import("exceljs");
    const workbook = new Workbook();
    await workbook.xlsx.readFile(process.env.WAK_SUPPLY_WORKBOOK ?? "");
    return { props: { supplierLocalDemo: true, incoming: readCatalog(workbook) } };
  } catch {
    return { props: { supplierLocalDemo: true, incoming: null } };
  }
};

export default function SupplyList({ incoming, shared }: { incoming: Catalog | null; shared?: boolean }) {
  return shared ? <SupplyAccess>{userId => <SharedSupplyWorkspace userId={userId} key={userId} />}</SupplyAccess> :
    <SupplyWorkspace incoming={incoming} />;
}

function SharedSupplyWorkspace({ userId }: { userId: string }) {
  const [adapter] = useState(() => sharedSupplyStore(userId));
  return <SupplyWorkspace incoming={null} adapter={adapter} />;
}

function SupplyWorkspace({ incoming, adapter }: { incoming: Catalog | null; adapter?: SharedSupplyStore }) {
  const [data, setData] = useState<Data>();
  const [remote, setRemote] = useState<Awaited<ReturnType<SharedSupplyStore["read"]>>>();
  const [readError, setReadError] = useState("");
  const [supplier, setSupplier] = useState(incoming?.sheets[0]?.name ?? "");
  const [tab, setTab] = useState("Supply List");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [draftEdits, setDraftEdits] = useState<Record<string, Draft>>({});
  const [from, setFrom] = useState("");
  const [through, setThrough] = useState("");
  const [sourceStore, setSourceStore] = useState("");
  const [draftChoices, setDraftChoices] = useState<Record<string, "current" | "old">>({});
  const active = useRef(false);
  useEffect(() => {
    let mounted = true;
    (adapter ? adapter.read().then(result => {
      if (mounted) {
        setRemote(result); setData(result.data); setSupplier(result.data.catalog.products[0]?.supplier ?? "");
      }
    }) : load().then(value => { if (mounted) setData(value); }))
      .catch(error => { if (mounted) setReadError(error instanceof Error ? error.message : "Could not open procurement data."); });
    return () => { mounted = false; };
  }, [adapter]);
  async function commit(next: Data, message: string, importing = false) {
    if (active.current || !data) return false;
    active.current = true;
    setBusy(true);
    setStatus("Saving…");
    try {
      if (adapter) {
        const result = await adapter.save(next, importing);
        setRemote(result); setData(result.data);
        if (importing) setSupplier(result.data.catalog.products[0]?.supplier ?? "");
      } else setData(await save(next, data));
      setStatus(adapter ? message.replace(/(?:in|to) this browser/g,"for this WAK store") : message);
      return true;
    } catch (error) {
      setStatus(`Save failed. ${error instanceof Error ? error.message : "Your inputs are still on screen."}`);
      return false;
    } finally { active.current = false; setBusy(false); }
  }
  async function linkInvoice(id: string, reason: string) {
    if (!adapter || !data || active.current) return false;
    active.current = true; setBusy(true); setStatus("Checking existing WAK invoice…");
    try {
      const result = await adapter.link(id, data.version, reason);
      setRemote(result); setData(result.data);
      setStatus("Linked to the existing WAK invoice. No new cost was posted.");
      return true;
    } catch (error) { setStatus((error as Error).message); return false; }
    finally { active.current = false; setBusy(false); }
  }
  const storeId = adapter ? remote?.store ?? "" : STORE;
  const scope = key(storeId, supplier);
  const suppliers = [...new Set(data?.catalog.products.map(p => p.supplier) ?? [])];
  const storedStores = data ? storeInventory(data) : [];
  const oldStores = storedStores.filter(([code]) => code !== STORE);
  const conflicts = data && sourceStore ? conflictingDrafts(data, sourceStore) : [];
  const draft = draftEdits[scope] ?? data?.draft[scope] ?? emptyDraft();

  return (
    <main className={styles.page}>
      <Head><title>Supply List | WAK Staff</title><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" /></Head>
      <header className={styles.header}><span>WAK STAFF{storeId ? ` · ${storeId}` : ""}</span><h1>Supplier Ordering</h1></header>
      <p className={styles.notice}>{adapter ? "Shared procurement · Uses your existing WAK access. Invoice links do not add new costs." :
        "本地演示，未写入正式系统 · Photos, notes and drafts stay in this browser."}</p>
      <nav className={styles.tabs} aria-label="Supply sections">
        {["Supply List", "Purchase History", "Stock & Reorder", "Invoices", adapter ? "Cost Reconciliation" : "Cost Preview", "Product Backup", "Full Backup", ...(!adapter ? ["Import"] : [])].map(name =>
          <button key={name} type="button" aria-current={name === tab ? "page" : undefined} onClick={() => { setTab(name); setStatus(""); }} disabled={busy}>{name}</button>)}
      </nav>
      <p role="status" className={styles.status}>{status}</p>
      {!data ? <p>{readError || (adapter ? "Opening the authorized WAK store…" : "Opening local storage…")}</p> : <>
        {tab === "Supply List" && <div className={styles.actions}>
          <button className={styles.primary} type="button" disabled={busy} onClick={() => setAdding(true)}>＋添加商品 / Add product</button>
        </div>}
        {adding && <CatalogueProductEditor data={data} store={storeId} supplier={suppliers.includes(supplier) ? supplier : ""}
          busy={busy} commit={commit} onClose={() => setAdding(false)} onSaved={setSupplier} />}
        {!adapter && (oldStores.length > 0 || !!data.archivedDrafts?.length || !!data.archivedPrices?.length || !!data.storeTransfers?.length) &&
          <details className={styles.card} open={oldStores.length > 0 || undefined}>
            <summary>Review local data from older store codes</summary>
            {storedStores.map(([code, count]) => <p key={code}>{code || "(empty code)"} · {count.drafts} drafts · {count.orders} orders · {count.invoices} invoices · {count.prices} price records</p>)}
            {!!oldStores.length && <>
              <p>Choose a code only if its records belong to MOOROOLBARK. Other codes stay in browser storage.</p>
              <label>Old store code to review<select aria-label="Old store code to review" value={sourceStore} disabled={busy} onChange={e => {
                setSourceStore(e.target.value); setDraftChoices({});
              }}><option value="">Choose records to review</option>{oldStores.map(([code]) => <option key={code}>{code}</option>)}</select></label>
              {conflicts.map(name => <div className={styles.line} key={name}>
                {[STORE, sourceStore].map(code => {
                  const saved = data.draft[key(code, name)];
                  return <details key={code}><summary>{code} draft · {name}</summary>
                    <p>{saved.requestedDelivery || "No requested date"} · {saved.orderNumber || "No order number"} · {saved.note}</p>
                    {Object.entries(saved.lines).map(([id, line]) => <p key={id}>{data.catalog.products.find(p => p.id === id)?.name ?? id} · {line.qty} · {line.note}</p>)}
                  </details>;
                })}
                <label>Active draft for {name}<select aria-label={`Active draft for ${name}`} value={draftChoices[name] ?? ""} onChange={e =>
                  setDraftChoices({ ...draftChoices, [name]: e.target.value as "current" | "old" })}>
                  <option value="">Choose which draft to open</option><option value="current">Keep MOOROOLBARK draft</option><option value="old">Use old draft</option>
                </select></label>
                <p>The other draft stays in saved copies.</p>
              </div>)}
              <button type="button" disabled={busy || !sourceStore || !oldStores.some(([code]) => code === sourceStore) ||
                conflicts.some(name => !draftChoices[name]) || Object.keys(draftEdits).length > 0}
                onClick={() => {
                  try {
                    const merged = transferStore(data, sourceStore, draftChoices, new Date().toISOString(), () => crypto.randomUUID());
                    void commit(merged, "Selected records moved to MOOROOLBARK. Conflicting drafts and prices were preserved.").then(ok => {
                      if (ok) { setSourceStore(""); setDraftChoices({}); }
                    });
                  } catch (error) { setStatus((error as Error).message); }
                }}>Confirm these records belong to MOOROOLBARK</button>
              {Object.keys(draftEdits).length > 0 && <p>Save current draft edits before moving old records.</p>}
            </>}
            {data.archivedDrafts?.map(copy => <div className={styles.line} key={copy.id}>
              <p>Saved copy · {copy.supplier} · {copy.source} · {Object.keys(copy.draft.lines).length} item entries · {copy.draft.requestedDelivery || "No requested date"} · {copy.draft.note}</p>
              <button type="button" disabled={busy || !!draftEdits[key(STORE, copy.supplier)]}
                onClick={() => void commit(restoreDraft(data, copy.id, () => crypto.randomUUID()), "Saved copy opened. The previous saved draft is kept in copies.")
                  .then(ok => { if (ok) { setSupplier(copy.supplier); setTab("Supply List"); } })}>Open saved copy</button>
            </div>)}
            {data.archivedPrices?.map((copy, index) => <p key={index}>Archived price · {copy.source} · {data.catalog.products.find(p => p.id === copy.productId)?.name ?? copy.productId} · {copy.price.amount} {copy.price.currency} · {copy.price.basis}</p>)}
            {data.storeTransfers?.map(record => <p key={`${record.source}:${record.at}`}>Moved {record.source} → {STORE} · {record.at.slice(0, 10)}</p>)}
          </details>}
        {tab === "Import" && <section className={styles.card}>
          <h2>Excel import preview</h2>
          {!incoming ? <p>Workbook unavailable or template not recognised. Check the preview launch path and headers.</p> : <>
            <p>{incoming.products.length} distinct product records from {incoming.sheets.reduce((sum, x) => sum + x.rows, 0)} source rows.</p>
            <button type="button" disabled={busy} onClick={() => void commit({ ...data, catalog: mergeCatalog(data.catalog, incoming) }, "Catalogue saved to this browser.")}>Import catalogue</button>
            {incoming.sheets.map(sheet => <details key={sheet.name}>
              <summary>{sheet.name} · {sheet.rows} source products · {sheet.formulas} formulas</summary>
              <p>{sheet.headers.join(" · ")}</p>
              {!!sheet.skipped.length && <p>Skipped headings or incomplete rows: {sheet.skipped.join(", ")}</p>}
              {incoming.products.filter(p => p.supplier === sheet.name).map(p => <div className={styles.line} key={p.id}>
                <strong>{p.code} · {p.name}</strong>
                <p>Excel row {p.source.join(", ")} · {p.unit ?? "Unit unconfirmed"} · {p.pack ?? "Pack unconfirmed"} · Original {p.base ?? "—"} · 2026 {p.revision ?? "—"} · GST {p.gst ?? "—"}</p>
                <p>{categories[effectiveCategory(p, data.productPreferences?.[p.id])]} · {data.productPreferences?.[p.id]?.category ? "Manual" : "Suggested"}</p>
                {!!p.issues.length && <small>{p.issues.join(" · ")}</small>}
              </div>)}
            </details>)}
          </>}
        </section>}
        {!["Import", "Cost Preview", "Cost Reconciliation", "Product Backup", "Full Backup"].includes(tab) && suppliers.length > 0 && <section className={`${styles.card} ${styles.grid}`}>
          <label>Supplier<select aria-label="Supplier" value={suppliers.includes(supplier) ? supplier : ""} onChange={event => setSupplier(event.target.value)} disabled={busy}>
            <option value="">Select supplier</option>{suppliers.map(name => <option key={name}>{name}</option>)}
          </select></label>
        </section>}
        {!["Import", "Cost Preview", "Cost Reconciliation", "Product Backup", "Full Backup"].includes(tab) && !suppliers.length && <section className={styles.card}>
          <p>{adapter ? "Add a product or ask the Owner to review a local backup." : "Add a product from Supply List or import the supplier catalogue from Excel."}</p>
          <button type="button" onClick={() => setTab(adapter ? "Full Backup" : "Import")}>Open import preview</button></section>}
        {!["Import", "Cost Preview", "Cost Reconciliation", "Product Backup", "Full Backup"].includes(tab) && !!suppliers.length && !suppliers.includes(supplier) && <p>Choose a supplier.</p>}
        {tab === "Product Backup" && <ProductBackup data={data} busy={busy} commit={commit} />}
        {tab === "Full Backup" && <FullBackup data={data} onImport={adapter && !busy && remote?.role === "OWNER" && data.version === 0 ?
          value => commit(value, "Selected data imported. No costs posted.", true) : undefined} />}
        {tab === "Supply List" && storeId && suppliers.includes(supplier) &&
          <SupplyOrder key={scope} data={data} store={storeId} supplier={supplier} draft={draft} dirty={!!draftEdits[scope]} busy={busy} commit={commit} onStatus={setStatus}
            shared={!!adapter} readVersion={adapter?.version}
            onEdit={value => setDraftEdits(previous => ({ ...previous, [scope]: value }))}
            onSaved={() => setDraftEdits(previous => { const result = { ...previous }; delete result[scope]; return result; })} />}
        {tab === "Invoices" && storeId && suppliers.includes(supplier) &&
          <InvoiceReview key={scope} data={data} store={storeId} supplier={supplier} busy={busy} commit={commit} onStatus={setStatus}
            sharedRole={remote?.role} invoiceLinks={remote?.links} onLinkExisting={adapter ? linkInvoice : undefined} />}
        {tab === "Purchase History" && suppliers.includes(supplier) &&
          <PurchaseHistory key={scope} data={data} store={storeId} supplier={supplier} busy={busy} commit={commit} onStatus={setStatus} />}
        {tab === "Stock & Reorder" && suppliers.includes(supplier) &&
          <StockPlanning key={scope} data={data} store={storeId} supplier={supplier} draft={draft} busy={busy} commit={commit} onStatus={setStatus}
            onApply={(id, qty) => {
              const product = data.catalog.products.find(p => p.id === id && p.supplier === supplier);
              if (!product || !quantity(qty, product.step)) return;
              if (product.inactive) { setStatus("Reactivate this product before adding it to a draft."); return; }
              setDraftEdits(previous => {
                const current = previous[scope] ?? data.draft[scope] ?? emptyDraft();
                return { ...previous, [scope]: { ...current, lines: { ...current.lines, [id]: { qty, note: current.lines[id]?.note ?? "" } } } };
              });
              setTab("Supply List");
              setStatus("Suggested quantity added to the unsaved draft.");
            }} />}
        {tab === "Cost Reconciliation" && remote && <section className={styles.card}>
          <h2>Invoice links and reconciliation</h2>
          <p>Supplier Invoices remains the financial record. Procurement does not add costs or include a second total.</p>
          {data.invoices.map(invoice => {
            const link = remote.links.find(row => row.documentId === invoice.id);
            return <p key={invoice.id}>{invoice.supplier} · {invoice.number || "No invoice number"} · {
              link?.status === "linked" ? `Linked to existing invoice #${link.invoiceId}` :
                link ? "Existing invoice was changed or removed; reconcile before relying on this link" : "Not linked; no new cost posted"
            }</p>;
          })}
          {!data.invoices.length && <p>No documents to reconcile yet.</p>}
        </section>}
        {tab === "Cost Preview" && storeId && <section className={styles.card}>
          <h2>Approved procurement costs</h2>
          <p>Demo groups by invoice date and uses the reviewed invoice total, including GST. The deployed report’s aggregation is pending verification.</p>
          <div className={styles.grid}><label>From<input type="date" value={from} onChange={event => setFrom(event.target.value)} /></label>
          <label>Through<input type="date" value={through} onChange={event => setThrough(event.target.value)} /></label></div>
          <p><strong>AUD {money(totalCost(data, storeId, from, through))}</strong></p>
          {data.legacy.filter(i => i.store === storeId && (!from || i.date >= from) && (!through || i.date <= through)).map(i =>
            <p key={i.id}>{i.date} · {i.supplier} · {i.number} · {i.category} · AUD {i.total} · Existing invoice fixture</p>)}
          {data.invoices.filter(i => i.store === storeId && i.cost && (!from || i.cost.date >= from) && (!through || i.cost.date <= through)).map(i =>
            <p key={i.id}>{i.cost?.date} · {i.supplier} · {i.cost?.number} · {i.cost?.category} · {i.cost?.legacyId ? "Linked to existing cost" : `AUD ${i.kind === "credit" ? "−" : ""}${i.cost?.total}`}</p>)}
        </section>}
      </>}
    </main>
  );
}
