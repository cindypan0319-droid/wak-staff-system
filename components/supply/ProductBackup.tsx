import { useRef, useState } from "react";
import type { Data } from "../../lib/supply/model";
import { createProductBackup, previewProductBackup, readProductBackup, restoreProductBackup } from "../../lib/supply/product-backup";
import type { Commit } from "./SupplyOrder";
import styles from "../../styles/Supply.module.css";

export function ProductBackup({ data, busy, commit }: { data: Data; busy: boolean; commit: Commit }) {
  const [incoming, setIncoming] = useState<{ rows: Awaited<ReturnType<typeof readProductBackup>>; version: number }>();
  const [replace, setReplace] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  const active = useRef(false);
  const preview = incoming ? previewProductBackup(data, incoming.rows) : [];
  const count = preview.filter(item => item.state === "new" ||
    ((item.state === "conflict" || item.state === "possible") && replace.has(item.row.id))).length;

  function toggle(id: string, checked: boolean) {
    setReplace(previous => {
      const next = new Set(previous);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  async function download() {
    if (active.current) return;
    active.current = true;
    setWorking(true);
    setError("");
    try {
      const { file, count } = await createProductBackup(data);
      if (!count) { setMessage("No manual products or saved product details to back up yet."); return; }
      const url = URL.createObjectURL(file);
      const link = document.createElement("a");
      link.href = url;
      link.download = `wak-product-details-${new Date().toISOString().slice(0, 10)}.wak-product-backup`;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setMessage(`Backup prepared for ${count} products. Check your downloads.`);
    } catch (problem) { setError(problem instanceof Error ? problem.message : "Backup could not be prepared."); }
    finally { active.current = false; setWorking(false); }
  }
  async function previewFile(file: File) {
    setIncoming(undefined); setReplace(new Set()); setError(""); setMessage("");
    setWorking(true);
    try { setIncoming({ rows: await readProductBackup(file), version: data.version }); }
    catch (problem) { setError(problem instanceof Error ? problem.message : "Backup could not be read."); }
    finally { setWorking(false); }
  }
  async function restore() {
    if (!incoming || active.current || busy || !count) return;
    if (incoming.version !== data.version) { setError("Local data changed after preview. Select the backup again before restoring."); return; }
    active.current = true;
    setWorking(true); setError("");
    setMessage("Checking photos before restoring…");
    try {
      const result = await restoreProductBackup(data, incoming.rows, replace);
      if (await commit(result.data, `Restored details for ${result.restored} products.`)) {
        setIncoming(undefined);
        setMessage(`Restored details for ${result.restored} products.`);
      } else {
        setMessage("");
        setError("Restore failed. Previous saved data is unchanged.");
      }
    } catch (problem) {
      setMessage("");
      setError(problem instanceof Error ? problem.message : "Backup could not be restored.");
    } finally { active.current = false; setWorking(false); }
  }
  return <section className={styles.card}>
    <h2>商品资料备份 / Product details backup</h2>
    <p>Includes manually added products, aliases, long-term notes, photos and covers. Excel products still need the same catalogue before restoring. Invoice files, reviewed invoice prices, supplier rules, drafts and orders are excluded.</p>
    <button type="button" disabled={busy || working} onClick={download}>Download product backup</button>
    <label>Preview product backup<input type="file" accept=".wak-product-backup" disabled={busy || working} onChange={e => {
      const file = e.currentTarget.files?.[0];
      e.currentTarget.value = "";
      if (file) void previewFile(file);
    }} /></label>
    {incoming && <>
      <h3>Restore preview · {preview.length} products</h3>
      <p>Existing product details are kept unless you select a replacement. Unmatched Excel items and conflicting SKUs are skipped.</p>
      {preview.map(({ row, state }) => <div className={styles.line} key={row.id}>
        <strong>{row.supplier} · {row.code} · {row.name}</strong>
        <p>{state === "missing" ? "No matching product ID" : state === "same" ? "Already identical" :
          state === "conflict" ? "Existing details differ" : state === "blocked" ? "Conflicting supplier SKU or product ID · will not restore" :
          state === "possible" ? "Possible duplicate · review before restoring" : "Ready to restore"} · {row.photos.length} photos</p>
        <p>Backup: {row.details.alias || "No alias"} · {row.details.note || "No note"}</p>
        {row.manual && <p>Manual catalogue item · {row.manual.pack ?? "No specification"} · {row.manual.unit} · step {row.manual.step} · {row.manual.price ?
          [row.manual.price.amount, row.manual.price.currency, row.manual.price.basis].filter(Boolean).join(" ") : "Price unknown"} · {row.manual.inactive ? "Inactive" : "Active"}</p>}
        {state === "conflict" && <>
          <p>Local: {data.productDetails?.[row.id]?.alias || "No alias"} · {data.productDetails?.[row.id]?.note || "No note"} · {data.productPhotos?.[row.id]?.length ?? 0} photos</p>
          <label className={styles.check}><input type="checkbox" checked={replace.has(row.id)} disabled={busy || working}
            onChange={e => toggle(row.id, e.target.checked)} /> {row.manual ? "Replace this manual product’s catalogue fields, details and photos" :
            "Replace this product’s local details and photos with the backup"}</label>
        </>}
        {state === "possible" && <label className={styles.check}>
          <input type="checkbox" checked={replace.has(row.id)} disabled={busy || working} onChange={e => toggle(row.id, e.target.checked)} />
          Restore this backup item with its own ID, without merging duplicates
        </label>}
      </div>)}
      <button type="button" disabled={!count || busy || working} onClick={() => void restore()}>Restore {count} selected products</button>
    </>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert" className={styles.error}>{error}</p>}
  </section>;
}
