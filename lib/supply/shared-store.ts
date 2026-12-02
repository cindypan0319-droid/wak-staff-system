import { supabase } from "../supabaseClient";
import type { InvoiceLink, SupplySnapshot } from "../server/supplyAccess";
import type { Data, Draft } from "./model";
import type { ReferencePriceInput, ReferencePriceSource } from "./reference-prices";
import { isDeferredAttachment, type DeferredAttachment } from "./attachments";
import { assertWorkspaceManifest, FILE_PART_BYTES, object, packWorkspace, unpackSharedWorkspace, type Asset } from "./workspace-wire";

export class SupplyRequestError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

export function sharedSupplyStore(userId: string) {
  const puts = new WeakMap<Blob, Asset>();
  const cache = new Map<string, Blob>();
  const pending = new Map<string, Promise<Blob>>();
  let references = new Map<string, DeferredAttachment>();
  const queue: (() => void)[] = [];
  let running = 0;
  async function headers() {
    const { data, error } = await supabase.auth.getSession();
    if (error || data.session?.user.id !== userId) throw new SupplyRequestError(401, "Sign in to the WAK account again.");
    return { Authorization: `Bearer ${data.session.access_token}` };
  }
  async function request<Result extends { version: number } = SupplySnapshot>(method: "GET" | "PUT" | "POST" | "PATCH", body?: object, brief = false): Promise<Result> {
    const response = await fetch(`/api/supply/access${brief ? "?brief=1" : ""}`, { method, cache: "no-store",
      headers: { ...await headers(), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const result = await response.json().catch(() => null);
    if (!response.ok) throw new SupplyRequestError(response.status, result?.error || ({
      401: "Sign in to the WAK account again.", 403: "Your WAK role or network does not permit this operation.",
      404: "Supplier Ordering is not enabled.", 503: "The WAK procurement database is not ready.",
    } as Record<number,string>)[response.status] || "The procurement request could not be completed.");
    if (!result || !Number.isSafeInteger(result.version) || (!brief && method !== "PATCH" && result.schema !== "wak-supply-prod-v1")) {
      throw new Error("Unexpected procurement response.");
    }
    return result as Result;
  }
  const url = (id: string, part: number | "finish", asset?: Asset) => "/api/supply/file?" + new URLSearchParams({
    id, part: String(part), ...(asset ? { type: asset.type, size: String(asset.size) } : {}),
  });
  function download(asset: Asset): Promise<Blob> {
    const blob = cache.get(asset.id);
    if (blob) return Promise.resolve(blob);
    const previous = pending.get(asset.id);
    if (previous) return previous;
    const task = new Promise<Blob>((resolve, reject) => {
      const start = async () => {
        running++;
        try {
          const parts: ArrayBuffer[] = [], auth = await headers();
          for (let part = 0; part * FILE_PART_BYTES < asset.size; part++) {
            const response = await fetch(url(asset.id, part), { cache: "no-store", headers: auth });
            if (!response.ok) throw new Error("无法打开此私有附件，请重试。");
            parts.push(await response.arrayBuffer());
          }
          const file = new Blob(parts, { type: asset.type });
          if (file.size !== asset.size) throw new Error("私有附件下载不完整，请重试。");
          if (references.has(asset.id)) cache.set(asset.id, file);
          resolve(file);
        } catch (error) { reject(error); }
        finally { running--; queue.shift()?.(); }
      };
      if (running < 4) void start();
      else queue.push(() => void start());
    }).finally(() => pending.delete(asset.id));
    pending.set(asset.id, task);
    return task;
  }
  function hydrate(snapshot: SupplySnapshot) {
    const retained = new Map<string, DeferredAttachment>();
    const data = unpackSharedWorkspace(snapshot.manifest, asset => {
      const existing = references.get(asset.id);
      let reference = existing;
      if (!existing || existing.size !== asset.size || existing.type !== asset.type || existing.name !== asset.name) {
        if (existing) cache.delete(asset.id);
        reference = { ...asset, load: () => download(asset) };
      }
      retained.set(asset.id, reference!);
      return reference!;
    });
    references = retained;
    for (const id of cache.keys()) if (!retained.has(id)) cache.delete(id);
    return { data, role: snapshot.role, store: snapshot.store, links: snapshot.links as InvoiceLink[] };
  }
  async function upload(asset: Asset, blob: Blob) {
    const parts = Math.ceil(asset.size / FILE_PART_BYTES);
    for (let part = 0; part < parts; part++) {
      const response = await fetch(url(asset.id, part, asset), { method: "POST", headers: await headers(),
        body: blob.slice(part * FILE_PART_BYTES, (part + 1) * FILE_PART_BYTES) });
      if (!response.ok) throw new Error("A private attachment could not be uploaded. Existing records were not modified.");
    }
    if (parts > 1) {
      const response = await fetch(url(asset.id, "finish", asset), { method: "POST", headers: await headers() });
      if (!response.ok) throw new Error("Could not finish a private attachment. Existing records were not modified.");
    }
  }
  return {
    read: async () => hydrate(await request("GET")),
    version: async () => (await request("GET", undefined, true)).version,
    link: async (documentId: string, version: number, reason: string) =>
      hydrate(await request("POST", { documentId, version, reason, confirmed: true })),
    reviewPrices: async (rows: ReferencePriceInput[], source: ReferencePriceSource, version: number) =>
      hydrate(await request("POST", { operation: "reference-prices", rows, source, version, confirmed: true })),
    async saveDrafts(drafts: Record<string, Draft>, version: number) {
      const saved = await request<{ version: number; drafts: Record<string, Draft> }>("PATCH", { drafts, version });
      if (saved.version !== version + 1 || !object(saved.drafts) ||
          Object.keys(saved.drafts).length !== Object.keys(drafts).length || Object.keys(drafts).some(scope => !object(saved.drafts[scope])))
        throw new Error("暂时无法确认草稿保存结果，请保留当前修改。");
      return saved;
    },
    async save(data: Data, importing = false) {
      const planned = new WeakMap<Blob, Asset>();
      const files = new Map<Asset, Blob>();
      const manifest = await packWorkspace(data, async (blob, name) => {
        if (isDeferredAttachment(blob)) return { id: blob.id, name: blob.name, type: blob.type, size: blob.size };
        const existing = puts.get(blob) ?? planned.get(blob);
        if (existing) return existing;
        const asset = { id: crypto.randomUUID(), name: name.slice(0, 240), type: blob.type, size: blob.size };
        planned.set(blob, asset); files.set(asset, blob);
        return asset;
      });
      assertWorkspaceManifest(manifest);
      if (new TextEncoder().encode(JSON.stringify(manifest)).length > 1800000) throw new Error("This store exceeds the initial procurement data limit.");
      if (files.size || importing) {
        // Guard uploads before sending bytes; ordinary saves are checked by the API and again under the DB lock.
        const current = await request("GET", undefined, !importing);
        if (current.version !== data.version || (importing && (current.version !== 0 || current.role !== "OWNER"))) {
          throw new Error("Another device saved first, or this store is not eligible for initial import.");
        }
      }
      for (const [asset, blob] of files) {
        await upload(asset, blob);
        puts.set(blob, asset); cache.set(asset.id, blob);
      }
      return hydrate(await request("PUT", { manifest, importing }));
    },
  };
}
export type SharedSupplyStore = ReturnType<typeof sharedSupplyStore>;
