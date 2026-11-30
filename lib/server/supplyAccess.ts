import type { NextApiRequest, NextApiResponse } from "next";
import { authorizeStoreRequest, serverSupabaseAdmin } from "./storeAccess";
import { emptyData } from "../supply/model";
import type { WorkspaceManifest } from "../supply/workspace-wire";
import type { WorkspaceRole } from "../supply/store-validation";

export const SUPPLY_BUCKET = "wak-supply-private-v1";
export type InvoiceLink = { documentId: string; invoiceId: string; linkedAt: string; status: "linked" | "missing" | "changed" };
export type SupplySnapshot = { store: string; role: WorkspaceRole; version: number; manifest: WorkspaceManifest; links: InvoiceLink[];
  schema: "wak-supply-prod-v1" };

export async function supplyAccess(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (process.env.WAK_SUPPLY_ENABLED !== "1") { res.status(404).end(); return; }
  if (req.headers["sec-fetch-site"] === "cross-site") { res.status(403).end(); return; }
  const access = await authorizeStoreRequest(req);
  if (!access.allowed) { res.status(access.status).json({ code: access.reason }); return; }
  if (access.role !== "OWNER" && access.role !== "MANAGER") { res.status(403).end(); return; }
  const { data, error } = await serverSupabaseAdmin.rpc("wak_supply_read", { p_actor: access.actorId });
  if (error?.code === "42501") { res.status(403).end(); return; }
  if (error || data?.schema !== "wak-supply-prod-v1" || data?.store !== "MOOROOLBARK" ||
      data?.role !== access.role || !Number.isSafeInteger(data?.version) || !Array.isArray(data?.links)) {
    res.status(503).json({ code: "SUPPLIER_SCHEMA_NOT_READY" }); return;
  }
  const snapshot = data as SupplySnapshot;
  return { actor: access.actorId, snapshot: {
    ...snapshot,
    manifest: snapshot.manifest ?? { state: { ...emptyData(), invoices: [], invoicePhotos: {}, productPhotos: {} }, assets: [] },
  } };
}
