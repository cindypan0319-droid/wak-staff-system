import { useState } from "react";
import { createSupplyBackup, readSupplyBackup } from "../../lib/supply/full-backup";
import { importChoices, reviewedImportBundle } from "../../lib/supply/import-review";
import type { Data } from "../../lib/supply/model";
import styles from "../../styles/Supply.module.css";

export function FullBackup({ data, onImport }: { data: Data; onImport?: (data: Data) => Promise<boolean> }) {
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof readSupplyBackup>>>();
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [typed, setTyped] = useState("");
  async function download(mode: "full" | "reviewed") {
    setWorking(true); setError("");
    try {
      const dataToSave = mode === "reviewed" && preview ? reviewedImportBundle(preview.data, selected) : data;
      const blob = await createSupplyBackup(dataToSave);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `wak-supply-${mode}-${new Date().toISOString().slice(0, 10)}.wak-supply-backup`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setMessage(mode === "full" ? "Backup created. Store it privately: it contains original invoices and purchase records." :
        "Reviewed copy downloaded without invoices or costs. No data was uploaded or changed.");
    } catch (problem) { setError((problem as Error).message); }
    finally { setWorking(false); }
  }
  async function inspect(file: File) {
    setWorking(true); setError(""); setMessage(""); setPreview(undefined); setSelected(new Set()); setTyped("");
    try {
      setPreview(await readSupplyBackup(file));
    } catch (problem) { setError((problem as Error).message); }
    finally { setWorking(false); }
  }
  const choices = preview ? importChoices(preview.data) : [];
  async function importSelected() {
    if (!preview || !onImport || typed !== "IMPORT" || working) return;
    setWorking(true); setError(""); setMessage("");
    try {
      const candidate = reviewedImportBundle(preview.data, selected);
      if (await onImport({ ...candidate, version: data.version })) {
        setPreview(undefined); setSelected(new Set()); setTyped("");
        setMessage("Selected records imported. The original backup and local browser records were unchanged.");
      }
    } catch (problem) { setError((problem as Error).message); }
    finally { setWorking(false); }
  }
  return <section className={styles.card} aria-label="Full procurement backup">
    <h2>完整采购备份 / Full procurement backup</h2>
    <p>Includes saved supplier rules, products, photos, archived drafts, orders, invoice originals, approved costs, price history and inventory. Save draft edits first. The file is not encrypted.</p>
    <button type="button" disabled={working} onClick={() => void download("full")}>Download full procurement backup</button>
    <label>Preview a WAK full backup (no upload)<input type="file" accept=".wak-supply-backup" disabled={working}
      onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void inspect(file); }} /></label>
    {preview && <div className={styles.line}>
      <p>Preview only. No records or files have been uploaded.</p>
      <p>{preview.data.catalog.products.length} products · {Object.keys(preview.data.methods).length} supplier profiles · {Object.keys(preview.data.draft).length} drafts
        · {preview.data.orders.length} orders · {preview.data.invoices.length} invoices ({preview.data.invoices.filter(row => row.cost).length} confirmed)
        · {preview.data.history.length} price history records</p>
      <p>{preview.data.counts?.length ?? 0} counts · {preview.data.receipts?.length ?? 0} receipts · {preview.data.adjustments?.length ?? 0} adjustments
        · {preview.files} file entries · {(preview.bytes / 1024 / 1024).toFixed(1)} MB</p>
      <p>Nothing is selected by default. Select only real supplier profiles, products, drafts and orders. Keep your complete backup.</p>
      <p>Invoices, cost approvals, price history and inventory remain in the original backup for separate reconciliation. They cannot enter the reviewed copy.</p>
      {preview.data.invoices.length > 0 && <details><summary>Invoices left out of the reviewed copy</summary>
        {preview.data.invoices.map(row => <p key={row.id}>{row.supplier} · {row.number || "No invoice number"} · {row.date || "No date"}
          {" · "}{row.source === "mock" ? "Simulation" : row.cost ? "Locally approved; must check existing invoice" : "Unconfirmed"}</p>)}
      </details>}
      {(["Supplier profile", "Product", "Draft", "Order"] as const).map(type => {
        const entries = choices.filter(row => row.type === type);
        return entries.length ? <details key={type}><summary>{type} · {entries.length}</summary>
          {entries.map(row => <label key={row.id} className={styles.check}>
            <input type="checkbox" disabled={working} checked={selected.has(row.id)} onChange={event => {
              const next = new Set(selected);
              if (event.target.checked) next.add(row.id); else next.delete(row.id);
              setSelected(next);
            }} /> {row.label}
          </label>)}
        </details> : null;
      })}
      <button type="button" disabled={!selected.size || working} onClick={() => void download("reviewed")}>Download reviewed copy</button>
      {onImport && <div className={styles.line}>
        <p>Import the selected real records into the current WAK store. No invoice amounts are posted.</p>
        <label>Type IMPORT to confirm<input value={typed} onChange={event => setTyped(event.target.value)} /></label>
        <button type="button" disabled={!selected.size || working || typed !== "IMPORT"} onClick={() => void importSelected()}>Import selected real records</button>
      </div>}
    </div>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert" className={styles.error}>{error}</p>}
  </section>;
}
