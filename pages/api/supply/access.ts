import type { NextApiRequest, NextApiResponse } from "next";
import { supplyAccess } from "../../../lib/server/supplyAccess";
import { serverSupabaseAdmin } from "../../../lib/server/storeAccess";
import { assertWorkspaceManifest, object, shortText } from "../../../lib/supply/workspace-wire";
import { prepareWorkspaceWrite, WorkspaceConflict, accountingState } from "../../../lib/supply/store-validation";
import { invoiceOrderReviewError } from "../../../lib/supply/invoice-orders";
import { reconciliation, reconciliationNotes } from "../../../lib/supply/model";
import { prepareDraftPatch } from "../../../lib/supply/draft-patch";
import { PRICE_BATCH_LIMIT, ReferencePriceError, updateReferencePrices, type ReferencePriceInput } from "../../../lib/supply/reference-prices";

export const config = { api: { bodyParser: { sizeLimit: "2mb" } } };
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    const context = await supplyAccess(req, res);
    if (!context) return;
    const { actor, snapshot } = context;
    if (req.method === "GET") return res.status(200).json(req.query.brief === "1" ? { version: snapshot.version } : snapshot);
    if (!object(req.body)) return res.status(400).end();
    if (req.method === "PATCH") {
      const stale = "其他设备已保存较新的草稿。你的修改仍在此页，未覆盖共享资料。";
      if (req.body.version !== snapshot.version) return res.status(409).json({ error: stale });
      let patch;
      try { patch = prepareDraftPatch(accountingState(snapshot.manifest.state), snapshot.store, req.body.drafts); }
      catch (error) {
        return res.status(422).json({ error: error instanceof Error ? error.message : "无法核对草稿内容。" });
      }
      const candidate = { ...snapshot.manifest, state: { ...snapshot.manifest.state, draft: patch.draft } };
      if (new TextEncoder().encode(JSON.stringify(candidate)).length > 1800000)
        return res.status(422).json({ error: "采购资料接近容量上限，草稿没有覆盖原有资料。" });
      const result = await serverSupabaseAdmin.rpc("wak_supply_save", { p_actor: actor, p_expected: snapshot.version,
        p_manifest: candidate, p_import: false, p_owner_required: snapshot.role === "OWNER" });
      if (result.error?.code === "40001") return res.status(409).json({ error: stale });
      if (result.error?.code === "42501") return res.status(403).end();
      if (result.error) return res.status(422).json({ error: "草稿保存失败。原有资料未改。" });
      if (result.data?.version !== snapshot.version + 1) return res.status(503).json({ error: "暂时无法确认保存结果，请保留当前修改。" });
      return res.status(200).json({ version: result.data.version, drafts: patch.edits });
    }
    if (req.method === "POST") {
      if (snapshot.role !== "OWNER") return res.status(403).end();
      if (req.body.operation === "reference-prices") {
        if (req.body.version !== snapshot.version) return res.status(409).json({ error: "其他设备已更新。请刷新后重新核对价格。" });
        const { rows, source, confirmed } = req.body;
        if (confirmed !== true || !Array.isArray(rows) || rows.length < 1 || rows.length > PRICE_BATCH_LIMIT ||
          !object(source) || (source.kind !== "manual" && source.kind !== "list") || !shortText(source.label, 180) ||
          !rows.every((row): row is ReferencePriceInput => object(row) && shortText(row.productId, 2000) &&
            shortText(row.amount, 15) && shortText(row.unit, 40) && shortText(row.currency, 3) &&
            (row.basis === "net" || row.basis === "gross") && shortText(row.effective, 10))) {
          return res.status(400).json({ error: "价格审核资料不完整，请重新核对。" });
        }
        const changes = updateReferencePrices(accountingState(snapshot.manifest.state), snapshot.store, rows, { kind: source.kind, label: source.label }, actor, new Date());
        const candidate = { ...snapshot.manifest, state: { ...snapshot.manifest.state, ...changes } };
        if (new TextEncoder().encode(JSON.stringify(candidate)).length > 1800000)
          return res.status(422).json({ error: "采购资料接近容量上限，未修改价格或历史。" });
        const saved = await serverSupabaseAdmin.rpc("wak_supply_save", { p_actor: actor, p_expected: snapshot.version, p_manifest: candidate,
          p_import: false, p_owner_required: true });
        if (saved.error?.code === "40001") return res.status(409).json({ error: "其他设备已更新。请刷新后重新核对价格。" });
        if (saved.error?.code === "42501") return res.status(403).end();
        if (saved.error) return res.status(422).json({ error: "价格保存失败；已有价格与历史未修改。" });
        return res.status(200).json(saved.data);
      }
      if (req.body.version !== snapshot.version) return res.status(409).json({ error: "Reload to see the current invoice review." });
      if (!shortText(req.body.documentId, 200) || req.body.confirmed !== true) return res.status(400).end();
      const state = accountingState(snapshot.manifest.state);
      const invoice = state.invoices.find(row => row.id === req.body.documentId);
      if (!invoice || invoice.recognition?.provider === "mock" || invoiceOrderReviewError(state, invoice) || ((reconciliation(invoice) !== 0n || reconciliationNotes(invoice).length) &&
        (typeof req.body.reason !== "string" || !req.body.reason.trim() || req.body.reason.length > 500))) {
        return res.status(422).json({ error: "Save the review, resolve the differences and explain any unresolved reconciliation before linking." });
      }
      const result = await serverSupabaseAdmin.rpc("wak_supply_link_invoice",
        { p_actor: actor, p_expected: snapshot.version, p_document: invoice.id,
          p_reason: typeof req.body.reason === "string" && req.body.reason.length <= 500 ? req.body.reason : "" });
      if (result.error?.code === "42501") return res.status(403).end();
      if (["23505", "40001"].includes(result.error?.code ?? "")) return res.status(409).json({ error: "Already linked or changed on another device. Reload first." });
      if (result.error) return res.status(422).json({ error: "No unique, exact existing invoice matched in this store. Review the date, category, number, amount and GST in Supplier Invoices; no cost was posted." });
      return res.status(200).json(result.data);
    }
    if (req.method !== "PUT") return res.status(405).end();
    if (typeof req.body.importing !== "boolean") return res.status(400).end();
    if (req.body.importing && snapshot.role !== "OWNER") return res.status(403).end();
    const candidate: unknown = req.body.manifest;
    try { assertWorkspaceManifest(candidate); } catch { return res.status(400).json({ error: "Invalid procurement file manifest." }); }
    if (candidate.state.legacy.length || candidate.state.invoices.some(row => row.cost || row.source === "mock")) {
      return res.status(422).json({ error: "Legacy costs and simulated invoices are not saved through Supplier Ordering." });
    }
    prepareWorkspaceWrite(snapshot.manifest, candidate, snapshot.role, actor, req.body.importing, new Date().toISOString(), snapshot.store);
    const result = await serverSupabaseAdmin.rpc("wak_supply_save", { p_actor: actor, p_expected: snapshot.version,
      p_manifest: candidate, p_import: req.body.importing, p_owner_required: snapshot.role === "OWNER" });
    if (result.error?.code === "42501") return res.status(403).end();
    if (result.error?.code === "40001") return res.status(409).json({ error: "Another device already saved. Copy your edits before reloading." });
    if (result.error) return res.status(422).json({ error: "The database rejected the procurement save. Earlier records are unchanged." });
    return res.status(200).json(result.data);
  } catch (error) {
    if (error instanceof ReferencePriceError) return res.status(422).json({ error: error.message });
    if (error instanceof WorkspaceConflict) return res.status(409).json({ error: error.message });
    return res.status(503).json({ error: "Procurement could not save or verify this request. No existing costs were changed." });
  }
}
