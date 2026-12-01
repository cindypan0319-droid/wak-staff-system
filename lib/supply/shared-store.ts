import { supabase } from "../supabaseClient";
import type { InvoiceLink, SupplySnapshot } from "../server/supplyAccess";
import type { Data } from "./model";
import type { ReferencePriceInput, ReferencePriceSource } from "./reference-prices";
import { assertWorkspaceManifest, FILE_PART_BYTES, packWorkspace, unpackWorkspace, type Asset } from "./workspace-wire";

export function sharedSupplyStore(userId: string) {
  const puts = new WeakMap<Blob, Asset>();
  let cache = new Map<string, Blob>();
  async function headers() {
    const { data, error } = await supabase.auth.getSession();
    if (error || data.session?.user.id !== userId) throw new Error("Sign in to the WAK account again.");
    return { Authorization: `Bearer ${data.session.access_token}` };
  }
  async function request(method: "GET" | "PUT" | "POST", body?: object, brief = false) {
    const response = await fetch(`/api/supply/access${brief ? "?brief=1" : ""}`, { method, cache: "no-store",
      headers: { ...await headers(), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const result = await response.json().catch(() => null);
    if (!response.ok) throw new Error(result?.error || ({
      401: "Sign in to the WAK account again.", 403: "Your WAK role or network does not permit this operation.",
      404: "Supplier Ordering is not enabled.", 503: "The WAK procurement database is not ready.",
    } as Record<number,string>)[response.status] || "The procurement request could not be completed.");
    if (!result || !Number.isSafeInteger(result.version) || (!brief && result.schema !== "wak-supply-prod-v1")) {
      throw new Error("Unexpected procurement response.");
    }
    return result as SupplySnapshot;
  }
  const url = (id: string, part: number | "finish", asset?: Asset) => "/api/supply/file?" + new URLSearchParams({
    id, part: String(part), ...(asset ? { type: asset.type, size: String(asset.size) } : {}),
  });
  async function hydrate(snapshot: SupplySnapshot) {
    const retained = new Map<string, Blob>();
    const data = await unpackWorkspace(snapshot.manifest, async asset => {
      let blob = cache.get(asset.id);
      if (!blob) {
        const parts: ArrayBuffer[] = [];
        for (let part = 0; part * FILE_PART_BYTES < asset.size; part++) {
          const response = await fetch(url(asset.id, part), { cache: "no-store", headers: await headers() });
          if (!response.ok) throw new Error("A private attachment could not be opened.");
          parts.push(await response.arrayBuffer());
        }
        blob = new Blob(parts, { type: asset.type });
        if (blob.size !== asset.size) throw new Error("A private attachment was incomplete.");
        puts.set(blob, asset);
      }
      retained.set(asset.id, blob);
      return blob;
    }, (asset, blob) => puts.set(blob, asset));
    cache = retained;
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
    async save(data: Data, importing = false) {
      const current = await request("GET");
      if (current.version !== data.version || (importing && (current.version !== 0 || current.role !== "OWNER"))) {
        throw new Error("Another device saved first, or this store is not eligible for initial import.");
      }
      const planned = new WeakMap<Blob, Asset>();
      const files = new Map<Asset, Blob>();
      const manifest = await packWorkspace(data, async (blob, name) => {
        const existing = puts.get(blob) ?? planned.get(blob);
        if (existing) return existing;
        const asset = { id: crypto.randomUUID(), name: name.slice(0, 240), type: blob.type, size: blob.size };
        planned.set(blob, asset); files.set(asset, blob);
        return asset;
      });
      assertWorkspaceManifest(manifest);
      if (new TextEncoder().encode(JSON.stringify(manifest)).length > 1800000) throw new Error("This store exceeds the initial procurement data limit.");
      for (const [asset, blob] of files) {
        await upload(asset, blob);
        puts.set(blob, asset); cache.set(asset.id, blob);
      }
      return hydrate(await request("PUT", { manifest, importing }));
    },
  };
}
export type SharedSupplyStore = ReturnType<typeof sharedSupplyStore>;
