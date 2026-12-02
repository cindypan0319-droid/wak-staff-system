import type { GetServerSideProps } from "next";
import Head from "next/head";
import { useCallback, useEffect, useRef, useState } from "react";
import { readCatalog, type Catalog } from "../../lib/supply/catalog";
import { allowSupplyDemo } from "../../lib/supply/demo-access";
import { load, save } from "../../lib/supply/local-store";
import { emptyDraft, key, mergeCatalog, totalCost, money, quantity, type Data, type Draft } from "../../lib/supply/model";
import { SupplyOrder } from "../../components/supply/SupplyOrder";
import { InvoiceReview } from "../../components/supply/InvoiceReview";
import { STORE, conflictingDrafts, restoreDraft, storeInventory, transferStore } from "../../lib/supply/stores";
import { PurchaseHistory, StockPlanning } from "../../components/supply/StockPlanning";
import { categoryLabel, effectiveCategory } from "../../lib/supply/categories";
import { CatalogueManagement } from "../../components/supply/CatalogueManagement";
import { stepForProduct } from "../../lib/supply/purchase-quantity";
import { ProductBackup } from "../../components/supply/ProductBackup";
import { CatalogueProductEditor } from "../../components/supply/CatalogueProductEditor";
import { FullBackup } from "../../components/supply/FullBackup";
import { SupplyAccess, SupplyAccessMessage } from "../../components/supply/SupplyAccess";
import { sharedSupplyStore, SupplyRequestError, type SharedSupplyStore } from "../../lib/supply/shared-store";
import { draftsBeforeLeaving } from "../../lib/supply/draft-review";
import { remainingDraftEdits } from "../../lib/supply/draft-patch";
import { updateReferencePrices, type ReferencePriceInput, type ReferencePriceSource } from "../../lib/supply/reference-prices";
import { LocalDialog } from "../../components/supply/PhotoGallery";
import styles from "../../styles/Supply.module.css";

const HOME = "/staff/home";
const DRAFT_IDLE_SAVE_MS = 3500;
const PRIMARY_TABS = [["Supply List", "采购清单"], ["Purchase History", "采购记录"], ["Invoices", "发票"]] as const;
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
  const [readStatus, setReadStatus] = useState(0);
  const [supplier, setSupplier] = useState(incoming?.sheets[0]?.name ?? "");
  const [tab, setTab] = useState("Supply List");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [draftEdits, setDraftEdits] = useState<Record<string, Draft>>({});
  const draftQueue = useRef<Record<string, Draft>>({});
  const [draftSaving, setDraftSaving] = useState(false);
  const [draftFailure, setDraftFailure] = useState("");
  const [draftBlocked, setDraftBlocked] = useState(false);
  const [from, setFrom] = useState("");
  const [through, setThrough] = useState("");
  const [sourceStore, setSourceStore] = useState("");
  const [draftChoices, setDraftChoices] = useState<Record<string, "current" | "old">>({});
  const [leaveOpen, setLeaveOpen] = useState(false);
  const [leaveError, setLeaveError] = useState("");
  const more = useRef<HTMLDetailsElement>(null);
  const active = useRef(false);
  const leaving = useRef(false);
  const hasUnsavedDraft = Object.keys(draftEdits).length > 0;
  const writing = busy || draftSaving;
  const changeDraftEdits = useCallback((update: (current: Record<string, Draft>) => Record<string, Draft>) => {
    const next = update(draftQueue.current);
    draftQueue.current = next;
    setDraftEdits(next);
    return next;
  }, []);
  useEffect(() => {
    if (!hasUnsavedDraft) return;
    const warn = (event: BeforeUnloadEvent) => {
      if (leaving.current) return;
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasUnsavedDraft]);
  useEffect(() => {
    let mounted = true;
    (adapter ? adapter.read().then(result => {
      if (mounted) {
        setRemote(result); setData(result.data); setSupplier(result.data.catalog.products[0]?.supplier ?? "");
      }
    }) : load().then(value => { if (mounted) setData(value); }))
      .catch(error => {
        if (!mounted) return;
        if (adapter && error instanceof SupplyRequestError) setReadStatus(error.status);
        else setReadError(error instanceof Error ? error.message : "Could not open procurement data.");
      });
    return () => { mounted = false; };
  }, [adapter]);
  const commit = useCallback(async (next: Data, message: string, importing = false, onFailure?: (reason: string) => void) => {
    if (active.current || !data) {
      onFailure?.("有其他资料正在保存。请稍候重试。");
      return false;
    }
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
      const reason = error instanceof Error ? error.message : "Your inputs are still on screen.";
      setStatus(`Save failed. ${reason}`);
      onFailure?.(reason);
      return false;
    } finally { active.current = false; setBusy(false); }
  }, [adapter, data]);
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
  const saveDraftChanges = useCallback(async (captured: Record<string, Draft>, automatic = false) => {
    if (!data || active.current || !Object.keys(captured).length) return false;
    let next: Data;
    try { next = draftsBeforeLeaving(data, storeId, captured); }
    catch (error) { setDraftFailure((error as Error).message); return false; }

    if (!adapter) {
      if (!await commit(next, "草稿已保存。")) return false;
      changeDraftEdits(current => remainingDraftEdits(current, captured));
      return true;
    }

    // Hold the shared write lock, not the UI. Edits made while this request is pending remain queued.
    active.current = true;
    setDraftSaving(true);
    setDraftFailure("");
    try {
      const saved = await adapter.saveDrafts(captured, data.version);
      setData(current => current && ({ ...current, version: saved.version, draft: { ...current.draft, ...saved.drafts } }));
      const remaining = changeDraftEdits(current => remainingDraftEdits(current, captured));
      setDraftBlocked(false);
      if (!automatic || !Object.keys(remaining).length) setStatus(automatic ? "草稿已自动保存。" : "草稿已保存。");
      return true;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "网络暂时不可用，请重试。";
      setDraftFailure(`${automatic ? "自动保存失败" : "保存失败"}，修改仍在页面上。 ${reason}`);
      setStatus(`Save failed. ${reason}`);
      setDraftBlocked(true);
      return false;
    } finally {
      active.current = false;
      setDraftSaving(false);
    }
  }, [adapter, data, storeId, commit, changeDraftEdits]);

  useEffect(() => {
    if (!adapter || !storeId || !hasUnsavedDraft || writing || leaveOpen || draftFailure || draftBlocked) return;
    // Shoppers often pause briefly to scan the next item; batch across those pauses.
    const timer = window.setTimeout(() => void saveDraftChanges(draftQueue.current, true), DRAFT_IDLE_SAVE_MS);
    return () => window.clearTimeout(timer);
  }, [adapter, storeId, hasUnsavedDraft, writing, leaveOpen, draftFailure, draftBlocked, draftEdits, saveDraftChanges]);

  function editDraft(value: Draft | ((current: Draft) => Draft)) {
    changeDraftEdits(previous => ({ ...previous, [scope]: typeof value === "function" ? value(previous[scope] ?? draft) : value }));
    setStatus(current => /^草稿已(?:自动)?保存。$/.test(current) ? "" : current);
    // A corrected validation error can resume autosave. Connection/version failures require explicit retry.
    if (!draftBlocked) setDraftFailure("");
  }
  function saveCurrentDraft() {
    const current = draftQueue.current[scope];
    if (current) void saveDraftChanges({ [scope]: current });
  }
  async function reviewPrices(rows: ReferencePriceInput[], source: ReferencePriceSource, expectedVersion: number) {
    if (!data || busy || active.current || data.version !== expectedVersion) throw new Error("资料已更新，请关闭价格面板后重新预览。");
    if (!adapter) {
      const changes = updateReferencePrices(data, storeId, rows, source, "本机演示", new Date());
      if (!await commit({ ...data, ...changes }, "参考价格已更新。")) throw new Error("价格保存失败，现有资料未修改。");
      return;
    }
    if (remote?.role !== "OWNER") throw new Error("只有店主可确认价格更新。");
    active.current = true; setBusy(true);
    try {
      const result = await adapter.reviewPrices(rows, source, expectedVersion);
      setRemote(result); setData(result.data); setStatus("参考价格已更新，历史订单未修改。");
    } finally { active.current = false; setBusy(false); }
  }
  const extraTabs = [
    ["Catalogue Products", "商品管理"], ["Catalogue Categories", "管理分类"],
    ["Stock & Reorder", "库存与补货"],
    adapter ? ["Cost Reconciliation", "成本核对"] : ["Cost Preview", "成本预览"],
    ["Product Backup", "商品备份"], ["Full Backup", "完整备份"],
    ...(!adapter ? [["Import", "导入 Excel"]] : []),
  ];
  function selectTab(name: string) {
    setTab(name);
    setStatus("");
    if (more.current) more.current.open = false;
  }
  function leaveHome() {
    leaving.current = true;
    window.location.assign(HOME);
  }
  async function saveAndLeave() {
    if (!data || !storeId || writing || active.current) return;
    setLeaveError("");
    try {
      if (await saveDraftChanges(draftQueue.current)) leaveHome();
      else setLeaveError("草稿保存失败，仍留在本页。请检查后再试。");
    } catch (error) {
      setLeaveError(error instanceof Error ? error.message : "草稿保存失败，仍留在本页。");
    }
  }

  if (readStatus || (adapter && !data && !readError)) return <SupplyAccessMessage status={readStatus} />;
  return (
    <main className={styles.page}>
      <Head><title>Supply List | WAK Staff</title><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" /></Head>
      <header className={`${styles.header} ${styles.workspaceHeader}`}>
        <div><span>WAK STAFF{storeId ? ` · ${storeId}` : ""}{!adapter && " · 本地演示"}</span><h1>供应商采购</h1></div>
        <a className={styles.backHome} href={HOME} onClick={event => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          if (!hasUnsavedDraft && !writing) return;
          event.preventDefault(); setLeaveError(""); setLeaveOpen(true);
        }}>← 返回首页</a>
      </header>
      <nav className={`${styles.tabs} ${styles.workspaceTabs}`} aria-label="采购导航">
        {PRIMARY_TABS.map(([name, label]) =>
          <button key={name} type="button" aria-current={name === tab ? "page" : undefined} onClick={() => selectTab(name)} disabled={busy}>{label}</button>)}
        <details ref={more} className={styles.moreTabs}>
          <summary className={extraTabs.some(([name]) => name === tab) ? styles.activeMore : undefined}>更多</summary>
          <div>{extraTabs.map(([name, label]) =>
            <button key={name} type="button" aria-current={name === tab ? "page" : undefined} onClick={() => selectTab(name)} disabled={busy}>{label}</button>)}</div>
        </details>
      </nav>
      {status && <p role="status" className={status === "草稿已自动保存。" ? styles.backgroundSaved : styles.status}>{status}</p>}
      {leaveOpen && <LocalDialog title={hasUnsavedDraft ? "还有未保存的草稿" : writing ? "正在保存采购资料" : "返回首页"} closeLabel="取消" closeDisabled={writing} onClose={() => setLeaveOpen(false)}>
        <p>{hasUnsavedDraft ? "离开前可以保存各供应商的草稿。直接离开只会丢弃还没保存的修改。" : writing ? "请等待保存完成。" : "草稿已保存，可以返回首页。"}</p>
        {leaveError && <p role="alert" className={styles.error}>{leaveError}{status.startsWith("Save failed.") ? ` ${status}` : ""}</p>}
        <div className={styles.actions}>
          {hasUnsavedDraft && <button className={styles.primary} type="button" disabled={writing} onClick={() => void saveAndLeave()}>{writing ? "正在保存…" : "保存后离开"}</button>}
          <button type="button" disabled={writing} onClick={leaveHome}>{hasUnsavedDraft ? "直接离开" : "返回首页"}</button>
        </div>
      </LocalDialog>}
      {!data ? <p role={readError ? "alert" : "status"}>{readError || "正在打开采购目录…"}</p> : <>
        {adding && <CatalogueProductEditor data={data} store={storeId} supplier={suppliers.includes(supplier) ? supplier : ""}
          busy={writing} commit={commit} onClose={() => setAdding(false)} onSaved={setSupplier} shared={!!adapter} role={remote?.role} />}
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
                <p>{categoryLabel(effectiveCategory(p, data.productPreferences?.[p.id], data.productCategories), data.productCategories)} · {data.productPreferences?.[p.id]?.category ? "Manual" : "Suggested"}</p>
                {!!p.issues.length && <small>{p.issues.join(" · ")}</small>}
              </div>)}
            </details>)}
          </>}
        </section>}
        {!["Import", "Cost Preview", "Cost Reconciliation", "Product Backup", "Full Backup", "Catalogue Products", "Catalogue Categories"].includes(tab) && suppliers.length > 0 && <section className={styles.supplierSelect}>
          <label>供应商<select aria-label="供应商" value={suppliers.includes(supplier) ? supplier : ""} onChange={event => setSupplier(event.target.value)} disabled={busy}>
            <option value="">选择供应商</option>{suppliers.map(name => <option key={name}>{name}</option>)}
          </select></label>
        </section>}
        {!["Import", "Cost Preview", "Cost Reconciliation", "Product Backup", "Full Backup", "Catalogue Products", "Catalogue Categories"].includes(tab) && !suppliers.length && <section className={styles.card}>
          <p>{adapter ? "还没有商品。可以添加商品，或请店主核对备份。" : "还没有商品。可以添加商品，或从 Excel 导入。"}</p>
        {tab === "Supply List" && <button type="button" disabled={writing} onClick={() => setAdding(true)}>＋添加商品</button>}
          <button type="button" onClick={() => selectTab(adapter ? "Full Backup" : "Import")}>打开导入预览</button></section>}
        {!["Import", "Cost Preview", "Cost Reconciliation", "Product Backup", "Full Backup", "Catalogue Products", "Catalogue Categories"].includes(tab) && !!suppliers.length && !suppliers.includes(supplier) && <p>请选择供应商。</p>}
        {(tab === "Catalogue Products" || tab === "Catalogue Categories") &&
          <CatalogueManagement key={tab} mode={tab === "Catalogue Products" ? "products" : "categories"}
            data={data} store={storeId} commit={(next, message, onFailure) => commit(next, message, false, onFailure)}
            busy={writing} shared={!!adapter} role={remote?.role} />}
        {tab === "Product Backup" && <ProductBackup data={data} busy={writing} commit={commit} />}
        {tab === "Full Backup" && <FullBackup data={data} onImport={adapter && !writing && remote?.role === "OWNER" && data.version === 0 ?
          value => commit(value, "Selected data imported. No costs posted.", true) : undefined} />}
        {tab === "Supply List" && storeId && suppliers.includes(supplier) &&
          <SupplyOrder key={scope} data={data} store={storeId} supplier={supplier} draft={draft} dirty={!!draftEdits[scope]} busy={busy} commit={commit} onStatus={setStatus}
            shared={!!adapter} readVersion={adapter?.version} role={remote?.role} onAdd={() => setAdding(true)} status={status}
            draftSaving={draftSaving} draftFailure={draftFailure} onReviewPrices={reviewPrices}
            onEdit={editDraft} onSaveDraft={saveCurrentDraft} onSaved={() => {
              setDraftFailure("");
              setDraftBlocked(false);
              changeDraftEdits(previous => { const result = { ...previous }; delete result[scope]; return result; });
            }} />}
        {tab === "Invoices" && storeId && suppliers.includes(supplier) &&
          <InvoiceReview key={scope} data={data} store={storeId} supplier={supplier} busy={writing} commit={commit} onStatus={setStatus}
            sharedRole={remote?.role} invoiceLinks={remote?.links} onLinkExisting={adapter ? linkInvoice : undefined} />}
        {tab === "Purchase History" && suppliers.includes(supplier) &&
          <PurchaseHistory key={scope} data={data} store={storeId} supplier={supplier} busy={writing} commit={commit} onStatus={setStatus} />}
        {tab === "Stock & Reorder" && suppliers.includes(supplier) &&
          <StockPlanning key={scope} data={data} store={storeId} supplier={supplier} draft={draft} busy={writing} commit={commit} onStatus={setStatus}
            onApply={(id, qty) => {
              const product = data.catalog.products.find(p => p.id === id && p.supplier === supplier);
              if (!product || !quantity(qty, stepForProduct(product))) return;
              if (product.inactive) { setStatus("Reactivate this product before adding it to a draft."); return; }
              changeDraftEdits(previous => {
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
