import { useRef, useState } from "react";
import { resolveInvoiceFile } from "../../lib/supply/attachments";
import { approveCost, canonical, comparePrice, decimal, duplicateCosts, key, matchProduct, money, priceFor, reconciliation, reconciliationNotes, validDate, type Data, type Invoice, type InvoiceLine } from "../../lib/supply/model";
import { browserTextProvider, identifyFile, localTextProvider, mockInvoiceOcr, recognizePdfText, recognizedFields, type InvoiceRecognitionResult } from "../../lib/supply/recognition";
import type { WorkspaceRole } from "../../lib/supply/store-validation";
import type { InvoiceLink } from "../../lib/server/supplyAccess";
import { invoiceOrderIds, invoiceOrderReviewError } from "../../lib/supply/invoice-orders";
import { InvoiceOrderReview } from "./InvoiceOrderReview";
import { PHOTO_LIMIT, preparePhotos, type Photo } from "../../lib/supply/photos";
import { BlobLink, PhotoGallery, PhotoPicker } from "./PhotoGallery";
import type { Commit } from "./SupplyOrder";
import styles from "../../styles/Supply.module.css";

const newInvoice = (store: string, supplier: string): Invoice => ({
  id: crypto.randomUUID(), store, supplier, number: "", date: "", currency: "", category: "", total: "", gst: "",
  kind: "invoice", against: "", digest: "", shipping: "0", discount: "0", lines: [],
  source: "manual", raw: [], scan: "review", audit: [],
});
const newLine = (): InvoiceLine => ({
  id: crypto.randomUUID(), code: "", description: "", qty: "", unit: "", pack: "", price: "", amount: "",
  gst: "", basis: "unknown", special: "standard", productId: "", source: "", page: "", confidence: null,
});
const stamp = () => new Date().toISOString();
function withRecognition(invoice: Invoice, result: InvoiceRecognitionResult) {
  const values = Object.fromEntries(recognizedFields.flatMap(field => {
    const read = result.fields[field];
    return read ? [[field, read.value]] : [];
  }));
  return { ...invoice, ...values, raw: result.raw, recognition: result, orderReview: undefined, scan: "review" as const,
    lines: invoice.lines.length ? invoice.lines : result.lines.map(line => ({ ...newLine(), ...line.values,
      source: line.evidence.text, page: line.evidence.page?.toString() ?? "", confidence: line.evidence.confidence })) };
}
const priceKey = (store: string, id: string) => key(store, id);
function legacyPhoto(invoice: Invoice): Photo | undefined {
  const file = invoice.file;
  return file?.type.startsWith("image/") ? {
    id: `legacy:${invoice.id}`, name: file.name, digest: invoice.digest, image: file, thumb: file, rotation: 0,
  } : undefined;
}
function photosFor(data: Data, invoice: Invoice) {
  const previous = legacyPhoto(invoice);
  return [...(previous ? [previous] : []), ...(data.invoicePhotos?.[invoice.id] ?? [])];
}
function photoStatus(invoice: Invoice, count: number) {
  if (count) return `${count} saved photo${count === 1 ? "" : "s"} · Photo OCR not run`;
  if (invoice.file) return "Original saved";
  return "Manual invoice";
}
function recognitionStatus(invoice: Invoice) {
  if (invoice.scan === "failed") return "Text extraction failed";
  if (invoice.source === "pdf_text") return "PDF text extracted";
  if (invoice.source === "mock") return "Synthetic data";
  if (invoice.file?.type === "application/pdf" && invoice.scan === "waiting") return "PDF text not extracted";
  return invoice.scan === "review" ? "Manual review" : "Awaiting manual entry";
}

export function InvoiceReview({ data, store, supplier, busy, commit, onStatus, sharedRole, invoiceLinks, onLinkExisting }: {
  data: Data; store: string; supplier: string; busy: boolean; commit: Commit; onStatus: (message: string) => void; sharedRole?: WorkspaceRole;
  invoiceLinks?: InvoiceLink[]; onLinkExisting?: (id: string, reason: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<Invoice | null>(null);
  const [working, setWorking] = useState("");
  const [ack, setAck] = useState(false);
  const [photoError, setPhotoError] = useState("");
  const [retryPhotos, setRetryPhotos] = useState<{ files: File[]; target?: Invoice }>();
  const [alias, setAlias] = useState<Record<string, boolean>>({});
  const [reviewer, setReviewer] = useState("");
  const [linkReason, setLinkReason] = useState("");
  const [unsaved, setUnsaved] = useState(false);
  const active = useRef(false);
  const draftPhotos = draft ? photosFor(data, draft) : [];

  const list = data.invoices.filter(i => i.store === store && i.supplier === supplier);
  const products = data.catalog.products.filter(p => p.supplier === supplier);
  const matches = draft ? duplicateCosts(data, draft) : [];
  const duplicateBlocked = matches.some(i => i.hardMatch) || (!!matches.length && !draft?.distinctReason?.trim());
  const difference = draft ? reconciliation(draft) : null;
  const notes = draft ? reconciliationNotes(draft) : [];
  const requiresAck = difference !== 0n || notes.length > 0;
  const approvalError = draft && invoiceOrderReviewError(data, draft);
  const canApprove = !sharedRole || sharedRole === "OWNER";
  const canApproveDocument = canApprove && !(sharedRole && draft?.source === "mock");
  const existingLink = invoiceLinks?.find(row => row.documentId === draft?.id);
  const locked = !!draft?.cost || !!existingLink;
  function choose(value: Invoice) { setDraft(value); setUnsaved(false); setLinkReason(""); setAck(false); setAlias({}); setPhotoError(""); setRetryPhotos(undefined); }
  function change(value: Partial<Invoice>) {
    setDraft(previous => previous ? { ...previous, orderReview: value.orderReview, ...value } : previous);
    setUnsaved(true);
    setAck(false);
  }
  function editLine(id: string, patch: Partial<InvoiceLine>) {
    if (draft) change({ lines: draft.lines.map(line => line.id === id ? { ...line, ...patch } : line) });
  }
  function withDocument(value: Invoice, base = data) {
    return { ...base, invoices: [value, ...base.invoices.filter(i => i.id !== value.id)] };
  }
  async function persist(value: Invoice, message: string, base = data) {
    const earlier = base.invoices.find(i => i.id === value.id);
    const editedFields = fields.filter(([field]) => (earlier?.[field] ?? "") !== (value[field] ?? "")).map(([field, name]) =>
      `${name}: ${earlier?.[field] || "—"} → ${value[field] || "—"}`);
    const lineFields = ["code", "description", "qty", "unit", "pack", "price", "amount", "gst", "basis", "productId", "source", "page"] as const;
    if (JSON.stringify(earlier ? invoiceOrderIds(earlier) : []) !== JSON.stringify(invoiceOrderIds(value))) {
      editedFields.push(`Linked order snapshots: ${invoiceOrderIds(value).join(", ") || "none"}`);
    }
    if (earlier?.partialBilling !== value.partialBilling) editedFields.push(value.partialBilling ? "Partial billing marked" : "Partial billing not marked");
    for (const [index, line] of value.lines.entries()) {
      const previous = earlier?.lines.find(row => row.id === line.id);
      if (!previous) { editedFields.push(`Line ${index + 1} entered`); continue; }
      if (JSON.stringify(previous.orderAllocations) !== JSON.stringify(line.orderAllocations)) editedFields.push(`Line ${index + 1} order quantities updated`);
      for (const field of lineFields) {
        if (previous[field] !== line[field]) editedFields.push(`Line ${index + 1} ${field}: ${previous[field] || "—"} → ${line[field] || "—"}`);
      }
    }
    const recorded = editedFields.length
      ? { ...value, audit: [...value.audit, `${stamp()} · ${reviewer.trim() || "Local entry"} · ${editedFields.join(" / ")}`] }
      : value;
    const saved = await commit(withDocument(recorded, base), message);
    if (saved) { setDraft(recorded); setUnsaved(false); }
    return saved;
  }
  async function scan(invoice: Invoice) {
    const reading = { ...invoice, scan: "reading" as const, scanError: undefined };
    setDraft(reading);
    setWorking("Reading PDF text locally…");
    try {
      const ready = await readLocalPdf(reading);
      setDraft(ready);
      await persist(ready, ready.source === "pdf_text" ? "PDF text extracted. Check the prefilled fields against the original." : "No selectable text. Manual entry available. OCR is off.");
    } catch (error) {
      const failed = { ...reading, scan: "failed" as const, scanError: (error as Error).message };
      setDraft(failed);
      await persist(failed, "File saved locally. Reading failed.");
    }
  }
  async function readLocalPdf(invoice: Invoice): Promise<Invoice> {
    const result = await (sharedRole ? browserTextProvider : localTextProvider).extract(await resolveInvoiceFile(invoice.file!));
    if (result.source === "pdf_text" && !invoice.recognition && !invoice.number && !invoice.lines.length) {
      return { ...withRecognition(invoice, recognizePdfText(result.raw)), ...result };
    }
    return { ...invoice, ...result, scan: "review" };
  }
  async function uploadPdf(input: File) {
    if (active.current) return;
    active.current = true;
    setWorking("Checking file…");
    try {
      const checked = await identifyFile(input);
      if (checked.file.type !== "application/pdf") throw new Error("Choose a PDF here, or use Upload invoice photos for JPG and PNG.");
      const existing = data.invoices.find(i => i.digest === checked.digest && i.store === store);
      if (existing) {
        if (existing.supplier === supplier) choose(existing);
        onStatus(`This file is already recorded for ${existing.supplier}. Open the existing invoice.`);
        return;
      }
      const value = { ...newInvoice(store, supplier), ...checked, scan: "waiting" as const };
      setWorking("Reading PDF text locally…");
      let ready: Invoice;
      let message: string;
      try {
        ready = await readLocalPdf(value);
        message = ready.source === "pdf_text" ? "Original saved locally. PDF text extracted." : "Original saved locally. No selectable text; external OCR is off.";
      } catch (error) {
        ready = { ...value, scan: "failed", scanError: error instanceof Error ? error.message : "Reading failed." };
        message = "Original saved locally. Reading failed.";
      }
      await persist(ready, message);
      setAck(false); setAlias({});
    } catch (error) { onStatus((error as Error).message); }
    finally { setWorking(""); active.current = false; }
  }
  async function savePhotos(invoice: Invoice, photos: Photo[], message: string) {
    const legacy = legacyPhoto(invoice);
    const imageDigests = [...new Set([
      ...(invoice.imageDigests ?? []), ...(legacy?.digest ? [legacy.digest] : []), ...photos.map(photo => photo.digest),
    ])];
    return persist({
      ...invoice, file: legacy ? undefined : invoice.file, imageDigests,
      audit: [...invoice.audit, `${stamp()} · Saved invoice photo set (${photos.length} attachments)`],
    }, message, { ...data, invoicePhotos: { ...data.invoicePhotos, [invoice.id]: photos } });
  }
  async function uploadPhotos(files: File[], target?: Invoice) {
    if (active.current || busy) return;
    active.current = true;
    setPhotoError("");
    setRetryPhotos(undefined);
    setWorking("Checking and preparing invoice photos locally…");
    try {
      const invoice = target ?? { ...newInvoice(store, supplier), scan: "waiting" as const };
      const old = photosFor(data, invoice);
      const prepared = await preparePhotos(files, "invoice", PHOTO_LIMIT - old.length);
      const used = new Set(old.map(photo => photo.digest));
      for (const photo of prepared) {
        if (used.has(photo.digest)) throw new Error(`${photo.name} is already included in this invoice or file selection.`);
        used.add(photo.digest);
        const duplicate = data.invoices.find(other => other.store === store && other.id !== invoice.id &&
          (other.digest === photo.digest || other.imageDigests?.includes(photo.digest) ||
            data.invoicePhotos?.[other.id]?.some(item => item.digest === photo.digest)));
        if (duplicate) {
          if (!target && duplicate.supplier === supplier) choose(duplicate);
          throw new Error(`${photo.name} is already recorded on an invoice for ${duplicate.supplier}. Open that record rather than adding a duplicate.`);
        }
      }
      setWorking("Saving invoice photos to this browser…");
      if (await savePhotos(invoice, [...old, ...prepared], "照片已保存，尚未自动识别 / Photos saved. Automatic recognition has not run.")) {
        if (!target) { setAck(false); setAlias({}); }
      } else {
        setRetryPhotos({ files, target });
        setPhotoError("Photo save failed. Existing data is unchanged. You can retry without choosing files again.");
      }
    } catch (error) { setPhotoError(error instanceof Error ? error.message : "Unable to prepare invoice photos."); }
    finally { setWorking(""); active.current = false; }
  }
  async function confirmCost(legacyId?: string) {
    if (!draft || busy || active.current || draft.cost || !canApproveDocument || sharedRole) return;
    active.current = true;
    try {
      if ((invoiceOrderIds(draft).length || draft.recognition) && !reviewer.trim()) throw new Error("Enter the local reviewer name before confirming this invoice.");
      const cost = approveCost(data, draft, stamp(), ack, legacyId);
      await persist({ ...draft, cost, audit: [...draft.audit, `${cost.at} · ${reviewer.trim() || "Local review"} · ${legacyId ? "Linked existing cost " + legacyId : "Confirmed cost"}`,
        ...(draft.distinctReason?.trim() ? [`${cost.at} · Distinct invoice confirmed: ${draft.distinctReason.trim()}`] : []),
        ...(ack && requiresAck ? [`${cost.at} · Reconciliation exception acknowledged`] : [])] }, legacyId ? "Existing cost linked." : "Cost confirmed in the local report.");
    } catch (error) { onStatus((error as Error).message); }
    finally { active.current = false; }
  }
  async function priceDecision(line: InvoiceLine, decision: "update" | "keep" | "hold") {
    if (!draft) return;
    try {
      const comparison = comparePrice(data, draft, line);
      let next = data;
      if (decision === "update") {
        if (!canApproveDocument) throw new Error("An Owner can approve a price only after reviewing a real invoice.");
        if (approvalError) throw new Error(approvalError);
        if (line.decision === "update" || data.history.some(h => h.invoiceId === draft.id && h.lineId === line.id)) return;
        if (!comparison.next || comparison.difference === 0n) throw new Error(comparison.error || "Price has not changed.");
        if (!reviewer.trim()) throw new Error("Enter the local reviewer name.");
        if (!draft.cost && duplicateBlocked) throw new Error("Resolve the duplicate invoice before changing a price.");
        if (!draft.number.trim()) throw new Error("Enter the source invoice number before changing a price.");
        if (JSON.stringify(line.reviewedAgainst) !== JSON.stringify(comparison.old)) throw new Error("Review the current price again.");
        const at = stamp();
        next = { ...next, prices: { ...next.prices, [priceKey(store, line.productId)]: comparison.next },
          history: [...next.history, { store, supplier, productId: line.productId, invoiceId: draft.id, lineId: line.id,
            old: comparison.old, next: comparison.next, pack: line.pack, unit: line.unit, at, reviewer: reviewer.trim() }] };
      }
      if (alias[line.id] && line.description.trim() && products.some(p => p.id === line.productId)) {
        const aliasKey = key(supplier, canonical(line.description), canonical(line.unit), canonical(line.pack));
        if (next.aliases[aliasKey] && next.aliases[aliasKey] !== line.productId) throw new Error("This alias is already linked to another product.");
        next = { ...next, aliases: { ...next.aliases, [aliasKey]: line.productId } };
      }
      await persist({ ...draft, lines: draft.lines.map(row => row.id === line.id ? { ...row, decision } : row),
        audit: [...draft.audit, `${stamp()} · Price ${decision} · ${line.code || line.description}`] }, "Price review saved.", next);
    } catch (error) { onStatus((error as Error).message); }
  }
  function mock() {
    const value = newInvoice(store, supplier);
    const product = products.find(p => p.unit && p.pack && p.price);
    choose({ ...value, source: "mock", number: `MOCK-${value.id.slice(0, 8)}`, date: new Date().toLocaleDateString("sv-SE"),
      currency: "AUD", total: "36.30", gst: "3.30", category: "Demo supplies",
      lines: [{ ...newLine(), code: product?.code ?? "SIMULATED", description: product?.name ?? "Sample supply",
        unit: product?.unit ?? "", pack: product?.pack ?? "", qty: "1", price: "33", amount: "33", gst: "3.30", basis: "net", source: "Synthetic example. No OCR performed.", confidence: null }] });
  }
  async function simulateRecognition() {
    if (!draft || draft.cost || active.current || busy || draft.lines.length || draft.number) return;
    active.current = true;
    setWorking("Preparing simulated recognition (no file sent)…");
    try {
      const result = await mockInvoiceOcr.recognize([]);
      await persist({ ...withRecognition(draft, result), source: "mock" }, "Simulation ready. No attachment was sent or read by OCR.");
    } catch (error) { onStatus((error as Error).message); }
    finally { setWorking(""); active.current = false; }
  }
  function clearSimulation() {
    if (!draft) return;
    const fresh = newInvoice(store, supplier);
    change({ number: "", date: "", total: "", gst: "", currency: "", shipping: fresh.shipping, discount: fresh.discount, lines: [],
      supplierDetected: undefined, orderReferences: "", orderIds: [], orderId: undefined, recognition: undefined,
      raw: [], source: "manual", scan: "review", audit: [...draft.audit, `${stamp()} · Cleared simulated values for manual review`] });
  }
  const fields = [
    ["number", "Invoice / credit number"], ["date", "Document date", "date"], ["currency", "Currency (AUD)"],
    ["category", "Cost category"], ["total", "Total incl. GST"], ["gst", "Total GST"],
    ["shipping", "Freight ex GST"], ["discount", "Document discount ex GST"],
  ] as const;
  return <>
    <section className={styles.card} aria-label="Invoice upload">
      <h2>Invoices · {supplier}</h2>
      <PhotoPicker label="上传发票照片 / Upload invoice photos" disabled={busy || !!working} onFiles={files => void uploadPhotos(files)} />
      <p>Choose multiple pages of one invoice, or take a photo and add more pages to the opened record. JPG and PNG, 12 MB each, up to 12 photos.</p>
      <div className={styles.actions}>
        <button type="button" disabled={busy || !!working} onClick={() => choose(newInvoice(store, supplier))}>Manual invoice</button>
        {!sharedRole && <button type="button" disabled={busy || !!working} onClick={mock}>Load synthetic example</button>}
      </div>
      <label>Upload original PDF<input type="file" accept="application/pdf,.pdf" disabled={busy || !!working} onChange={event => {
        const file = event.target.files?.[0]; event.target.value = ""; if (file) void uploadPdf(file);
      }} /></label>
      <p>PDF text stays on this computer. Scans and photos require manual entry. External OCR is disabled.</p>
      {working && <p role="status">{working}</p>}
      {photoError && <p className={styles.error} role="alert">{photoError}</p>}
      {retryPhotos && <button type="button" disabled={busy || !!working} onClick={() => void uploadPhotos(retryPhotos.files, retryPhotos.target)}>Retry saving photos</button>}
      {list.map(i => <p key={i.id}><button type="button" disabled={busy || !!working} onClick={() => choose(i)}>{i.number || i.file?.name || photosFor(data, i)[0]?.name || "Unnumbered invoice"} · {
        sharedRole ? (invoiceLinks?.some(link => link.documentId === i.id && link.status === "linked") ? "Linked to WAK invoice" : "Pending reconciliation") :
          i.cost ? "Cost confirmed" : "Cost not confirmed"}</button>
        <small> {photoStatus(i, photosFor(data, i).length)} · {recognitionStatus(i)}</small></p>)}
    </section>
    {draft && <section className={styles.card}>
      <h2>Invoice review</h2>
      {draft.source === "mock" && <p className={styles.notice}>Synthetic example. These values were supplied by the demo.</p>}
      <div className={styles.invoiceCompare}><div>
      {draft.file?.type === "application/pdf" && <p><BlobLink blob={draft.file}>Open original PDF</BlobLink></p>}
      <section aria-label="Invoice photos" className={styles.line}>
        <h3>Invoice photos · {draftPhotos.length}</h3>
        <PhotoPicker label="Add photos to this invoice" disabled={busy || !!working || !!existingLink} onFiles={files => void uploadPhotos(files, draft)} />
        {!!draftPhotos.length && <p>照片已保存，尚未自动识别 / Photos are saved {sharedRole ? "privately for this store" : "in this browser"}. Automatic recognition has not run.</p>}
        <PhotoGallery key={draft.id} photos={draftPhotos} disabled={busy || !!working || !!existingLink} onChange={photos => {
          setPhotoError("");
          void savePhotos(draft, photos, "Invoice photos updated.").then(ok => {
            if (!ok) setPhotoError("Photo changes could not be saved. Previous photos are unchanged.");
          });
        }} />
        {draft.scan === "waiting" && draft.file?.type !== "application/pdf" &&
          <button type="button" disabled={busy || !!working} onClick={() => change({ scan: "review", source: "manual" })}>Enter manually / 人工填写</button>}
      </section>
      </div>
      <InvoiceOrderReview key={draft.id} data={data} invoice={draft} locked={busy || !!working || locked}
        reviewer={reviewer} onChange={change} />
      </div>
      <p>Recognition: {recognitionStatus(draft)} · {sharedRole ? (existingLink ? "Existing invoice link recorded" : "No cost posted") :
        `Cost: ${draft.cost ? "Confirmed" : "Not confirmed"}`}</p>
      {draft.scanError && <p className={styles.error}>{draft.scanError}</p>}
      {draft.scan === "failed" && <button type="button" disabled={busy || !!working} onClick={() => change({ scan: "review", scanError: undefined, source: "manual" })}>Enter PDF manually</button>}
      {!sharedRole && !draft.cost && !draft.lines.length && !draft.number && (draftPhotos.length > 0 || (draft.file && draft.scan !== "waiting" && draft.source !== "pdf_text")) &&
        <button type="button" disabled={busy || !!working} onClick={() => void simulateRecognition()}>Preview simulated OCR (no upload)</button>}
      {draft.source === "mock" && draft.recognition?.provider === "mock" && !draft.cost && <div>
        <p>Simulation cannot confirm this invoice or change its prices. Enter reviewed values from the original.</p>
        <button type="button" disabled={busy || !!working} onClick={clearSimulation}>Clear simulated values and enter manually</button>
      </div>}
      {draft.file?.type === "application/pdf" && !locked && draft.source !== "mock" && <button type="button" disabled={busy || !!working} onClick={() => {
        if (active.current) return;
        active.current = true;
        void scan(draft).finally(() => { active.current = false; setWorking(""); });
      }}>{draft.scan === "failed" ? "Retry PDF text" : "Read PDF text"}</button>}
      {!!draft.raw.length && <details><summary>Extracted text by page</summary>{draft.raw.map(page =>
        <pre key={page.page} className={styles.source}>Page {page.page}{"\n"}{page.text || "No selectable text"}</pre>)}</details>}
      {draft.recognition && <details><summary>Original recognition evidence</summary>
        {Object.entries(draft.recognition.fields).map(([field, evidence]) => <p key={field}>
          {field}: {evidence.value} · page {evidence.page ?? "unknown"} · confidence {evidence.confidence === null ? "not measured" : `${Math.round(evidence.confidence * 100)}%`} · {evidence.text}
          {evidence.polygon?.length ? ` · position ${evidence.polygon.join(", ")}` : ""}
        </p>)}
        {draft.recognition.lines.map((line, index) => <p key={index}>Original line {index + 1} · {Object.values(line.values).join(" · ")} · page {line.evidence.page ?? "?"}
          {line.evidence.confidence !== null ? ` · confidence ${Math.round(line.evidence.confidence * 100)}%` : ""} · {line.evidence.text}
          {line.evidence.polygon?.length ? ` · position ${line.evidence.polygon.join(", ")}` : ""}</p>)}
      </details>}
      <fieldset disabled={busy || !!working || locked || (draft.scan === "waiting" && draft.file?.type !== "application/pdf")}>
        <div className={styles.grid}>
          <label>Document type<select value={draft.kind} onChange={e => change({ kind: e.target.value as Invoice["kind"], against: "" })}>
            <option value="invoice">Invoice</option><option value="credit">Credit / void via offset</option>
          </select></label>
          {draft.kind === "credit" && <label>Original confirmed invoice<select value={draft.against} onChange={e => change({ against: e.target.value })}>
            <option value="">Select invoice</option>{list.filter(i => i.kind === "invoice" && i.cost).map(i => <option value={i.id} key={i.id}>{i.number} · {i.date}</option>)}
          </select></label>}
          {draft.kind === "credit" && <label>Adjustment reason<input value={draft.adjustmentReason ?? ""} onChange={e => change({ adjustmentReason: e.target.value })} /></label>}
          {fields.map(([name, label, type]) => <label key={name}>{label}<input type={type ?? "text"} inputMode={["total", "gst", "shipping", "discount"].includes(name) ? "decimal" : undefined} value={draft[name]}
            onChange={e => change({ [name]: name === "currency" ? e.target.value.toUpperCase() : e.target.value })} /></label>)}
        </div>
      </fieldset>
      <label>{sharedRole ? "Reviewer display name (the signed-in account is recorded by the server)" : "Local reviewer name"}<input value={reviewer} onChange={e => setReviewer(e.target.value)} /></label>
      {draft.lines.map((line, index) => {
        const match = matchProduct(data, supplier, line);
        const comparison = comparePrice(data, draft, line);
        const reviewed = JSON.stringify(line.reviewedAgainst) === JSON.stringify(comparison.old);
        return <details key={line.id} open={draft.lines.length === 1}>
          <summary>Line {index + 1} · {line.description || "Item details"} · {line.decision ?? (line.productId ? "Linked" : "Unmatched")}</summary>
          <fieldset className={styles.grid} disabled={busy || !!working || locked || line.decision === "update"}>
            {([["code", "Item code"], ["description", "Description"], ["qty", "Quantity"], ["unit", "Purchase unit"],
              ["pack", "Pack size"], ["price", "Unit price"], ["amount", "Line amount"], ["gst", "Line GST"], ["page", "Source page"], ["source", "Original text / position"]] as const).map(([name, label]) =>
              <label key={name}>{label}<input value={line[name]} onChange={e => editLine(line.id, { [name]: e.target.value, reviewedAgainst: undefined })} /></label>)}
            <label>GST basis<select value={line.basis} onChange={e => editLine(line.id, { basis: e.target.value as InvoiceLine["basis"], reviewedAgainst: undefined })}>
              <option value="unknown">Unknown</option><option value="net">Ex GST</option><option value="gross">Incl GST</option>
            </select></label>
            <label>Line type<select value={line.special} onChange={e => editLine(line.id, { special: e.target.value, reviewedAgainst: undefined })}>
              {["standard", "discount", "freight", "free item", "pack changed"].map(type => <option key={type}>{type}</option>)}
            </select></label>
          </fieldset>
          <fieldset disabled={busy || !!working || line.decision === "update"}>
            <label>Link product<select value={line.productId} onChange={e => {
              const product = products.find(p => p.id === e.target.value);
              editLine(line.id, { productId: product?.id ?? "", reviewedAgainst: product ? priceFor(data, store, product) : null });
            }}><option value="">Leave unmatched</option>
              <optgroup label="Suggested matches">{match.candidates.map(p => <option key={p.id} value={p.id}>{p.code} · {p.name}{match.exact?.id === p.id ? " (code or alias)" : ""}</option>)}</optgroup>
              <optgroup label="Other products">{products.filter(p => !match.candidates.includes(p)).map(p => <option key={p.id} value={p.id}>{p.code} · {p.name}</option>)}</optgroup>
            </select></label>
            <label className={styles.check}><input type="checkbox" checked={!!alias[line.id]} onChange={e => setAlias(prev => ({ ...prev, [line.id]: e.target.checked }))} /> Remember description and pack as a supplier alias</label>
            {comparison.next ? <p>{comparison.old.amount} → {comparison.next.amount} {comparison.next.currency} · change {(Number(comparison.difference) / 10000).toFixed(4)}
              {comparison.percent === null ? "" : ` (${comparison.percent}%)`} · {line.unit} · {line.pack} · {line.basis} GST basis</p> : <p>{comparison.error}</p>}
            <div className={styles.actions}>
              {!reviewed && comparison.old && <button type="button" onClick={() => editLine(line.id, { reviewedAgainst: comparison.old })}>Review current price</button>}
              <button type="button" disabled={!canApproveDocument || !!approvalError || !reviewed || !comparison.next || comparison.difference === 0n} onClick={() => void priceDecision(line, "update")}>Update price</button>
              <button type="button" onClick={() => void priceDecision(line, "keep")}>Keep price</button>
              <button type="button" onClick={() => void priceDecision(line, "hold")}>Defer</button>
              {!line.productId && line.description.trim() && line.unit.trim() && line.pack.trim() && line.basis !== "unknown" &&
              /^[A-Z]{3}$/.test(draft.currency) && validDate(draft.date) && !!draft.number.trim() && decimal(line.price, 4) !== null &&
              draft.kind === "invoice" && draft.scan === "review" && line.special === "standard" && <button type="button" disabled={!canApproveDocument || !!approvalError} onClick={() => {
                if (approvalError) return onStatus(approvalError);
                if (!reviewer.trim()) return onStatus("Enter the local reviewer name.");
                if (!draft.cost && duplicateBlocked) return onStatus("Resolve the duplicate before creating a catalogue product.");
                if (products.some(p => (line.code.trim() && canonical(line.code) === canonical(p.code)) ||
                  (canonical(line.description) === canonical(p.name) && canonical(line.pack) === canonical(p.pack ?? "")))) {
                  return onStatus("A matching code or description and pack already exists. Review existing products.");
                }
                const id = crypto.randomUUID();
                const at = stamp();
                const next = { amount: line.price, currency: draft.currency, basis: line.basis, effective: draft.date };
                void persist({ ...draft, lines: draft.lines.map(row => row.id === line.id ? { ...row, productId: id, decision: "update" } : row),
                  audit: [...draft.audit, `${at} · Catalogue product created · ${line.description}`] }, "Catalogue product created in this browser.", {
                  ...data, catalog: { ...data.catalog, products: [...data.catalog.products, {
                    id, name: line.description.trim(), code: line.code.trim(), supplier, unit: line.unit.trim(), pack: line.pack.trim(),
                    step: canonical(line.unit) === "kg" ? "0.001" : "1", price: null, gst: null, revision: null, base: null, source: [], issues: [],
                  }] },
                  prices: { ...data.prices, [priceKey(store, id)]: next },
                  history: [...data.history, { store, supplier, productId: id, invoiceId: draft.id, lineId: line.id,
                    old: null, next, pack: line.pack, unit: line.unit, at, reviewer: reviewer.trim() }],
                });
              }}>Confirm new product</button>}
              {!locked && <button type="button" onClick={() => change({ lines: draft.lines.filter(row => row.id !== line.id) })}>Remove unsaved line</button>}
            </div>
          </fieldset>
        </details>;
      })}
      {!locked && <button type="button" disabled={busy || !!working} onClick={() => change({ lines: [...draft.lines, newLine()] })}>Add invoice line</button>}
      {sharedRole ? <section className={styles.line}>
        <h3>Existing WAK invoice link</h3>
        <p>This page never creates a cost. For new costs use the existing Supplier Invoices page, then link the matching record here.</p>
        {existingLink ? <p role="status">{existingLink.status === "linked" ? `Linked to existing invoice #${existingLink.invoiceId}` :
          "The existing financial record was changed or removed. This link needs reconciliation."}</p> : <>
          <button type="button" disabled={busy || !!working} onClick={() => void persist(draft, "Review draft saved.")}>Save review draft</button>
          {unsaved && <p>Save your review before linking.</p>}
          {approvalError && <p className={styles.error}>{approvalError}</p>}
          {canApprove && requiresAck && <label>Reason for unresolved reconciliation<input maxLength={500} value={linkReason} onChange={event => setLinkReason(event.target.value)} /></label>}
          <button type="button" disabled={!canApprove || busy || !!working || unsaved || !!approvalError ||
            draft.scan !== "review" || !data.invoices.some(row => row.id === draft.id) || (requiresAck && !linkReason.trim())}
            onClick={() => void onLinkExisting?.(draft.id, linkReason)}>Link exact existing WAK invoice</button>
        </>}
      </section> : <details open><summary>Cost confirmation</summary>
        {!canApprove && <p>An Owner must confirm costs or price updates.</p>}
        {sharedRole && draft.source === "mock" && <p>Simulated values cannot be approved as a cost.</p>}
        {!draft.cost && approvalError && <p className={styles.error}>{approvalError}</p>}
        <p>{difference === null ? "Line reconciliation is incomplete." : difference === 0n ? "Lines, fees, discount and GST match the total." : `Calculated total minus invoice total: AUD ${money(difference)}.`}</p>
        {notes.map(note => <p key={note} className={styles.error}>{note}</p>)}
        {requiresAck && !draft.cost && <label className={styles.check}><input type="checkbox" checked={ack} onChange={e => setAck(e.target.checked)} /> I checked the original and acknowledge the unresolved reconciliation.</label>}
        <p>Cost review works with unmatched lines. Payment is tracked separately.</p>
        {matches.map(match => <div key={match.id}><p>Possible duplicate · {match.number} · {match.date} · {match.currency} {match.total} · {match.category}</p>
          {match.legacy && !draft.cost && <button type="button" disabled={!canApproveDocument || busy || !!working || !!approvalError} onClick={() => void confirmCost(match.id)}>Link existing invoice</button>}
          {!match.legacy && <button type="button" disabled={busy || !!working} onClick={() => { const existing = list.find(i => i.id === match.id); if (existing) choose(existing); }}>View existing invoice</button>}</div>)}
        {!draft.cost && !!matches.length && !matches.some(i => i.hardMatch) && <label>Why this is a different invoice<input value={draft.distinctReason ?? ""} onChange={e => change({ distinctReason: e.target.value })} /></label>}
        {!draft.cost && <div className={styles.actions}>
          <button type="button" disabled={busy || !!working} onClick={() => void persist({ ...draft, audit: [...draft.audit, `${stamp()} · Review fields saved`] }, "Review draft saved.")}>Save review draft</button>
          <button type="button" disabled={!canApproveDocument || busy || !!working || duplicateBlocked || !!approvalError || draft.scan === "waiting" || draft.scan === "failed"}
            onClick={() => void confirmCost()}>Confirm cost</button>
        </div>}
        {draft.cost && <>
          <p role="status">Cost confirmed {draft.cost.date} · {draft.cost.legacyId ? "linked to existing invoice" : `AUD ${draft.cost.total}`}</p>
          <label>Payment status<select value={draft.payment ?? "unpaid"} disabled={busy} onChange={e => {
            const payment = e.target.value as "paid" | "unpaid";
            void persist({ ...draft, payment, audit: [...draft.audit, `${stamp()} · Payment marked ${payment}`] }, "Payment status saved separately.");
          }}><option value="unpaid">Unpaid</option><option value="paid">Paid</option></select></label>
        </>}
      </details>}
      {!!draft.audit.length && <details><summary>Review audit</summary>{draft.audit.map((entry, index) => <p key={index}>{entry}</p>)}</details>}
    </section>}
    <section className={styles.card}><h2>Price history</h2>
      {data.history.filter(h => h.store === store && h.supplier === supplier).map(h => <p key={h.lineId}>
        {products.find(p => p.id === h.productId)?.name} · {h.old?.amount ?? "Unknown"} → {h.next.amount} {h.next.currency} · {h.unit} / {h.pack} · {h.next.basis} GST basis · effective {h.next.effective} · {h.reviewer} · {h.at} · source {list.find(i => i.id === h.invoiceId)?.number}
      </p>)}
    </section>
    {!sharedRole && <details className={styles.card}><summary>Existing invoice fixture for duplicate testing</summary>
      <p>Enter a synthetic example from the old workflow. Review uses this as one existing cost.</p>
      <form onSubmit={e => {
        e.preventDefault();
        const input = new FormData(e.currentTarget);
        const read = (name: string) => String(input.get(name) ?? "").trim();
        const fixture = { id: crypto.randomUUID(), store, supplier, currency: "AUD", number: read("number"), date: read("date"), total: read("total"), gst: read("gst"), category: read("category") };
        if (!validDate(fixture.date) || !decimal(fixture.total) || decimal(fixture.gst) === null) return onStatus("Check the fixture date, total and GST.");
        if (duplicateCosts(data, { ...newInvoice(store, supplier), ...fixture }).length) return onStatus("Possible duplicate fixture.");
        void commit({ ...data, legacy: [...data.legacy, fixture] }, "Existing cost fixture saved.");
      }}>
        <div className={styles.grid}>{fields.filter(([name]) => ["number", "date", "total", "gst", "category"].includes(name)).map(([name, label, type]) =>
          <label key={name}>{label}<input required type={type ?? "text"} name={name} /></label>)}</div>
        <button type="submit" disabled={busy}>Save synthetic existing invoice</button>
      </form>
    </details>}
  </>;
}
