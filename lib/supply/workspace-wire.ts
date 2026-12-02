import type { Data, Invoice } from "./model";
import { validCategoryId } from "./categories.ts";
import type { Photo } from "./photos";
import type { Attachment, DeferredAttachment, InvoiceAttachment } from "./attachments";

type WirePhoto = Omit<Photo, "image" | "thumb"> & { image: string; thumb: string };
export type WorkspaceWire = Omit<Data, "invoices" | "invoicePhotos" | "productPhotos"> & {
  invoices: (Omit<Invoice, "file"> & { file?: string })[];
  invoicePhotos?: Record<string, WirePhoto[]>;
  productPhotos?: Record<string, WirePhoto[]>;
};
export type Asset = { id: string; name: string; type: string; size: number };
export type WorkspaceManifest = { state: WorkspaceWire; assets: Asset[] };
export const MAX_ASSETS = 600;
export const MAX_ASSET_BYTES = 12 * 1024 * 1024;
export const FILE_PART_BYTES = 2 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
export const assetTypes = ["image/png", "image/jpeg", "application/pdf"];
export const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
export const shortText = (value: unknown, limit = 2000): value is string => typeof value === "string" && value.length <= limit;

export function assertDraftExtras(draft: Record<string, unknown>) {
  if (draft.specialRequest !== undefined && (!object(draft.specialRequest) || !shortText(draft.specialRequest.chinese, 1500) ||
    !shortText(draft.specialRequest.english, 1500) ||
    (draft.specialRequest.confirmedEnglish !== undefined && !shortText(draft.specialRequest.confirmedEnglish, 1500)) ||
    (draft.specialRequest.confirmedChinese !== undefined && !shortText(draft.specialRequest.confirmedChinese, 1500)) ||
    (draft.specialRequest.position !== undefined && !["items", "end"].includes(String(draft.specialRequest.position))))) throw new Error("Invalid draft special request.");
  if (draft.orderEmail !== undefined && (!object(draft.orderEmail) || !shortText(draft.orderEmail.key, 200000) ||
    !object(draft.orderEmail.value) || !shortText(draft.orderEmail.value.subject, 500) || !shortText(draft.orderEmail.value.body, 60000) ||
    !shortText(draft.orderEmail.value.recipient, 300) || typeof draft.orderEmail.value.includePrices !== "boolean" ||
    (draft.orderEmail.value.cc !== undefined && !shortText(draft.orderEmail.value.cc, 300)) ||
    (draft.orderEmail.value.fromEmail !== undefined && !shortText(draft.orderEmail.value.fromEmail, 300)))) throw new Error("Invalid draft email.");
}

export async function packWorkspace(data: Data, put: (blob: Attachment, name: string) => Promise<Asset>): Promise<WorkspaceManifest> {
  const assets = new Map<string, Asset>();
  const append = async (blob: Attachment, name: string) => {
    const asset = await put(blob, name);
    assets.set(asset.id, asset);
    return asset.id;
  };
  async function photos(index: Data["productPhotos"]) {
    const result: Record<string, WirePhoto[]> = Object.create(null);
    for (const [key, rows] of Object.entries(index ?? {})) {
      result[key] = [];
      for (const { image, thumb, ...metadata } of rows) {
        result[key].push({ ...metadata, image: await append(image, metadata.name), thumb: await append(thumb, metadata.name) });
      }
    }
    return result;
  }
  const { invoices, invoicePhotos, productPhotos, ...rest } = data;
  const rows: WorkspaceWire["invoices"] = [];
  for (const { file, ...invoice } of invoices) rows.push({ ...invoice, file: file ? await append(file, file.name) : undefined });
  return { state: { ...rest, invoices: rows, invoicePhotos: await photos(invoicePhotos), productPhotos: await photos(productPhotos) }, assets: [...assets.values()] };
}

export function assertWorkspaceManifest(value: unknown): asserts value is WorkspaceManifest {
  if (!object(value) || !object(value.state) || !Array.isArray(value.assets) || value.assets.length > MAX_ASSETS) throw new Error("Invalid procurement backup manifest.");
  const { state, assets } = value;
  const registry = new Map<string, Asset>();
  let total = 0;
  for (const asset of assets) {
    if (!object(asset) || !shortText(asset.id, 36) || !uuidPattern.test(asset.id) || registry.has(asset.id) ||
      !shortText(asset.name, 240) || !shortText(asset.type, 40) || !assetTypes.includes(asset.type) ||
      typeof asset.size !== "number" || !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > MAX_ASSET_BYTES) {
      throw new Error("Invalid file metadata in procurement data.");
    }
    total += asset.size;
    registry.set(asset.id, { id: asset.id, name: asset.name, type: asset.type, size: asset.size });
  }
  if (total > MAX_TOTAL_BYTES) throw new Error("Too much file data for this test workspace (256 MB maximum).");
  const used = new Set();
  const checkAsset = (id: unknown, imageOnly: boolean) => {
    const asset = typeof id === "string" ? registry.get(id) : undefined;
    if (!asset || (imageOnly && !asset.type.startsWith("image/"))) throw new Error("A procurement attachment is missing or has an invalid format.");
    used.add(id);
  };
  if (!Number.isSafeInteger(state.version) || Number(state.version) < 0 || !object(state.catalog) ||
      !Array.isArray(state.catalog.products) || !Array.isArray(state.catalog.sheets) ||
      !["draft", "methods", "prices", "aliases"].every(key => object(state[key])) ||
      !["orders", "invoices", "history", "legacy"].every(key => Array.isArray(state[key]) && state[key].length <= 5000)) {
    throw new Error("Required procurement data is missing.");
  }
  if (!Array.isArray(state.invoices)) throw new Error("Invalid invoice list.");
  if (state.productCategories !== undefined) {
    const ids = new Set<string>();
    if (!Array.isArray(state.productCategories) || state.productCategories.length > 300 ||
      !state.productCategories.every(row => {
        if (!object(row) || !validCategoryId(row.id) || row.id === "uncategorized" || ids.has(row.id) ||
          !shortText(row.name, 70) || !row.name.trim() || !shortText(row.label, 70) || !row.label.trim() ||
          !Number.isSafeInteger(row.position) || Number(row.position) < 0 || Number(row.position) > 10000 ||
          (row.archived !== undefined && typeof row.archived !== "boolean")) return false;
        ids.add(row.id);
        return true;
      })) throw new Error("Invalid product categories.");
  }
  if (state.productPreferences !== undefined && (!object(state.productPreferences) ||
    !Object.values(state.productPreferences).every(row => object(row) &&
      (row.category === undefined || validCategoryId(row.category)) &&
      (row.favorite === undefined || typeof row.favorite === "boolean")))) throw new Error("Invalid product preferences.");
  if (state.referencePriceHistory !== undefined && (!Array.isArray(state.referencePriceHistory) || state.referencePriceHistory.length > 5000))
    throw new Error("Invalid reference price history.");
  for (const draft of Object.values(state.draft as Record<string, unknown>)) {
    if (!object(draft)) throw new Error("Invalid draft.");
    assertDraftExtras(draft);
  }
  for (const invoice of state.invoices) {
    if (!object(invoice) || !shortText(invoice.id, 200) || !Array.isArray(invoice.lines) || !Array.isArray(invoice.audit)) throw new Error("Invalid invoice entry.");
    if (invoice.file !== undefined) checkAsset(invoice.file, false);
  }
  for (const index of [state.invoicePhotos, state.productPhotos]) {
    if (index === undefined) continue;
    if (!object(index)) throw new Error("Invalid image index.");
    for (const photos of Object.values(index)) {
      if (!Array.isArray(photos) || photos.length > 12) throw new Error("Invalid image group.");
      for (const photo of photos) {
        if (!object(photo) || !shortText(photo.id, 200) || !shortText(photo.name, 240) || !shortText(photo.digest, 100) ||
          ![0, 90, 180, 270].includes(Number(photo.rotation))) throw new Error("Invalid image entry.");
        checkAsset(photo.image, true);
        checkAsset(photo.thumb, true);
      }
    }
  }
  if (registry.size !== used.size) throw new Error("The file manifest contains unreferenced files.");
}

export async function unpackWorkspace(manifest: WorkspaceManifest, read: (asset: Asset) => Promise<Blob>, remember?: (asset: Asset, blob: Blob) => void): Promise<Data> {
  assertWorkspaceManifest(manifest);
  const files = new Map<string, Blob>();
  const queue = manifest.assets.map(asset => asset);
  await Promise.all(Array.from({ length: Math.min(queue.length, 4) }, async () => {
    for (let asset = queue.shift(); asset; asset = queue.shift()) files.set(asset.id, await read(asset));
  }));
  return materializeWorkspace(manifest.state, id => files.get(id)!, asset => {
    const file = new File([files.get(asset.id)!], asset.name, { type: asset.type });
    remember?.(asset, file);
    return file;
  }, new Map(manifest.assets.map(asset => [asset.id, asset])));
}

export function unpackSharedWorkspace(manifest: WorkspaceManifest, reference: (asset: Asset) => DeferredAttachment): Data {
  assertWorkspaceManifest(manifest);
  const assets = new Map(manifest.assets.map(asset => [asset.id, asset]));
  const references = new Map(manifest.assets.map(asset => [asset.id, reference(asset)]));
  // No network access here. This only makes records and attachment metadata available to the UI.
  return materializeWorkspace(manifest.state, id => references.get(id)!, asset => references.get(asset.id)!, assets);
}

function materializeWorkspace(state: WorkspaceWire, get: (id: string) => Attachment,
  original: (asset: Asset) => InvoiceAttachment, assets: Map<string, Asset>): Data {
  const photos = (index: WorkspaceWire["invoicePhotos"]) => Object.fromEntries(Object.entries(index ?? {}).map(([id, rows]) =>
    [id, rows.map(row => ({ ...row, image: get(row.image), thumb: get(row.thumb) }))]));
  return { ...state, invoices: state.invoices.map(({ file, ...invoice }) => ({ ...invoice, file: file ? original(assets.get(file)!) : undefined })),
    productPhotos: photos(state.productPhotos), invoicePhotos: photos(state.invoicePhotos) };
}
