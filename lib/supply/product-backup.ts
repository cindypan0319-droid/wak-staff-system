import type { Data } from "./model";
import { resolveAttachment, type Attachment } from "./attachments.ts";
import type { Price, Product } from "./catalog";
import { validCategoryId, type ProductCategory } from "./categories.ts";
import { stepForProduct } from "./purchase-quantity.ts";
import { findProductDuplicate, validateManualProduct } from "./manual-products.ts";
import { canonical, key } from "./model.ts";
import { EMPTY_DETAILS, IMAGE_LIMIT, PHOTO_LIMIT, preparePhoto, type Photo, type ProductDetails, type Rotation } from "./photos.ts";

const MAX_BACKUP = 250 * 1024 * 1024;
const MAX_MANIFEST = 2 * 1024 * 1024;
const MIME = "application/octet-stream";
const SIGNATURE = new TextEncoder().encode("WAK-PRODUCTS-1\n");

type PhotoEntry = Pick<Photo, "id" | "name" | "digest" | "rotation"> & { type: string; size: number };
type ManualEntry = { unit: string; pack: string | null; step: string; price: Price | null; inactive: boolean;
  referenceTerms?: Product["referenceTerms"]; category?: ProductCategory; stepExplicit?: boolean };
type RecordEntry = { id: string; supplier: string; name: string; code: string; details: ProductDetails; photos: PhotoEntry[]; manual?: ManualEntry };
type BackupRow = RecordEntry & { files: Blob[] };

function definition(product: Product, category?: ProductCategory): ManualEntry {
  return { unit: product.unit ?? "", pack: product.pack, step: product.step, price: product.price,
    inactive: !!product.inactive, referenceTerms: product.referenceTerms, category, stepExplicit: product.stepExplicit };
}

export async function createProductBackup(data: Data) {
  const payload: Attachment[] = [];
  const records: RecordEntry[] = data.catalog.products.flatMap(product => {
    const details = data.productDetails?.[product.id] ?? EMPTY_DETAILS;
    const photos = data.productPhotos?.[product.id] ?? [];
    if (!details.alias && !details.note && !photos.length && product.origin !== "manual") return [];
    payload.push(...photos.map(photo => photo.image));
    return [{ id: product.id, supplier: product.supplier, name: product.name, code: product.code, details,
      manual: product.origin === "manual" ? definition(product, data.productPreferences?.[product.id]?.category) : undefined,
      photos: photos.map(photo => ({
        id: photo.id, name: photo.name, digest: photo.digest, rotation: photo.rotation, type: photo.image.type, size: photo.image.size,
      })) }];
  });
  const manifest = new TextEncoder().encode(JSON.stringify(records));
  const total = SIGNATURE.length + 4 + manifest.length + payload.reduce((sum, blob) => sum + blob.size, 0);
  if (manifest.length > MAX_MANIFEST || total > MAX_BACKUP) throw new Error("Backup exceeds the 250 MB local export limit.");
  const size = new ArrayBuffer(4);
  new DataView(size).setUint32(0, manifest.length);
  return { file: new Blob([SIGNATURE, size, manifest, ...await Promise.all(payload.map(resolveAttachment))], { type: MIME }), count: records.length };
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isString = (value: unknown, limit: number): value is string => typeof value === "string" && value.length <= limit;
const validRotation = (value: unknown): value is Rotation => value === 0 || value === 90 || value === 180 || value === 270;

function fromManual(row: Pick<RecordEntry, "id" | "supplier" | "name" | "code">, manual: ManualEntry, supplier = row.supplier): Product {
  return validateManualProduct({
    ...row, supplier, unit: manual.unit, pack: manual.pack ?? "", step: stepForProduct(manual), stepExplicit: manual.stepExplicit,
    amount: manual.price?.amount ?? "", currency: manual.price?.currency ?? manual.referenceTerms?.currency ?? "",
    basis: manual.price?.basis ?? manual.referenceTerms?.basis ?? "unknown",
    effective: manual.price?.effective ?? "", inactive: manual.inactive,
  });
}

function parseManual(row: Pick<RecordEntry, "id" | "supplier" | "name" | "code">, value: unknown): ManualEntry | undefined {
  if (value === undefined) return undefined;
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(row.id) || !isObject(value) ||
      !isString(value.unit, 40) || (value.pack !== null && !isString(value.pack, 160)) ||
      !isString(value.step, 15) || typeof value.inactive !== "boolean") throw new Error("Invalid manual product definition in the backup.");
  const category = validCategoryId(value.category) ? value.category : undefined;
  if (value.category !== undefined && !category) throw new Error("Invalid manual product category in the backup.");
  let price: Price | null = null;
  if (value.price !== null) {
    const raw = value.price;
    if (!isObject(raw) || !isString(raw.amount, 15) || !raw.amount.trim() ||
      (raw.currency !== null && !isString(raw.currency, 3)) || (raw.effective !== null && !isString(raw.effective, 10)) ||
      (raw.basis !== "gross" && raw.basis !== "net" && raw.basis !== "unknown")) throw new Error("Invalid manual product price in the backup.");
    price = { amount: raw.amount, currency: raw.currency, effective: raw.effective, basis: raw.basis };
  }
  let referenceTerms: Product["referenceTerms"];
  if (value.referenceTerms !== undefined) {
    const terms = value.referenceTerms;
    if (!isObject(terms) || (terms.currency !== null && !isString(terms.currency, 3)) ||
      (terms.basis !== "gross" && terms.basis !== "net" && terms.basis !== "unknown")) throw new Error("Invalid currency or GST basis in the backup.");
    referenceTerms = { currency: terms.currency, basis: terms.basis };
  }
  return definition(fromManual(row, { unit: value.unit, pack: value.pack, step: value.step, inactive: value.inactive,
    stepExplicit: value.stepExplicit === true, category, price, referenceTerms }), category);
}

export async function readProductBackup(file: Blob): Promise<BackupRow[]> {
  const headerSize = SIGNATURE.length + 4;
  if (file.size < headerSize || file.size > MAX_BACKUP) throw new Error("Choose a WAK product backup up to 250 MB.");
  const prefix = new Uint8Array(await file.slice(0, headerSize).arrayBuffer());
  if (!SIGNATURE.every((byte, index) => prefix[index] === byte)) throw new Error("This file is not a WAK product backup.");
  const size = new DataView(prefix.buffer).getUint32(SIGNATURE.length);
  if (size > MAX_MANIFEST || headerSize + size > file.size) throw new Error("The backup manifest is incomplete or too large.");
  const body = await file.slice(headerSize, headerSize + size).text();
  let manifest: unknown;
  try { manifest = JSON.parse(body); } catch { throw new Error("The backup manifest could not be read."); }
  if (!Array.isArray(manifest) || manifest.length > 3000) throw new Error("Invalid product list in the backup.");
  const ids = new Set<string>();
  let offset = headerSize + size;
  const records = manifest.map((row: unknown): BackupRow => {
    if (!isObject(row) || !isString(row.id, 2000) || !row.id || ids.has(row.id) || !isString(row.supplier, 200) ||
      !isString(row.name, 500) || !isString(row.code, 200) || !isObject(row.details) ||
      !isString(row.details.alias, 100) || !isString(row.details.note, 2000) ||
      !Array.isArray(row.photos) || row.photos.length > PHOTO_LIMIT) throw new Error("Invalid product entry in the backup.");
    ids.add(row.id);
    const photoIds = new Set<string>();
    const files: Blob[] = [];
    const photos = row.photos.map((photo: unknown): PhotoEntry => {
      if (!isObject(photo) || !isString(photo.id, 100) || !photo.id || photoIds.has(photo.id) ||
        !isString(photo.name, 200) || !isString(photo.digest, 64) || !/^[a-f0-9]{64}$/.test(photo.digest) ||
        !validRotation(photo.rotation) || (photo.type !== "image/jpeg" && photo.type !== "image/png") ||
        typeof photo.size !== "number" || !Number.isInteger(photo.size) || photo.size < 1 ||
        photo.size > IMAGE_LIMIT || offset + photo.size > file.size) throw new Error("Invalid or incomplete photo in the backup.");
      photoIds.add(photo.id);
      files.push(file.slice(offset, offset + photo.size, photo.type));
      offset += photo.size;
      return { id: photo.id, name: photo.name, digest: photo.digest, rotation: photo.rotation, type: photo.type, size: photo.size };
    });
    const coverId = row.details.coverId;
    if (coverId !== undefined && (typeof coverId !== "string" || !photoIds.has(coverId))) throw new Error("A backup cover photo is missing.");
    const identity = { id: row.id, supplier: row.supplier, name: row.name, code: row.code };
    return { ...identity, manual: parseManual(identity, row.manual), photos, files,
      details: { alias: row.details.alias, note: row.details.note, coverId } };
  });
  if (offset !== file.size) throw new Error("Backup contains unexpected data after the photos.");
  return records;
}

export function previewProductBackup(data: Data, rows: BackupRow[]) {
  const products = new Map(data.catalog.products.map(product => [product.id, product]));
  const skuKey = (id: Pick<Product, "supplier" | "code">) => key(canonical(id.supplier), canonical(id.code));
  const incomingSkuCounts = new Map<string, number>();
  for (const row of rows) if (row.manual && canonical(row.code)) {
    const sku = skuKey(row);
    incomingSkuCounts.set(sku, (incomingSkuCounts.get(sku) ?? 0) + 1);
  }
  const possibleMatches = [
    ...data.catalog.products,
    ...rows.flatMap(row => row.manual && !products.has(row.id) ? [fromManual(row, row.manual)] : []),
  ];
  return rows.map(row => {
    const product = products.get(row.id);
    if (row.manual) {
      if (product && (product.origin !== "manual" || canonical(product.supplier) !== canonical(row.supplier))) return { row, state: "blocked" as const };
      const incoming = fromManual(row, row.manual);
      const duplicate = findProductDuplicate(possibleMatches, incoming, product);
      if (duplicate?.type === "code" || (incomingSkuCounts.get(skuKey(incoming)) ?? 0) > 1) return { row, state: "blocked" as const };
      if (duplicate?.type === "possible") return { row, state: "possible" as const };
      if (!product) return { row, state: "new" as const };
    } else if (!product || product.supplier !== row.supplier) return { row, state: "missing" as const };
    const current = data.productDetails?.[row.id] ?? EMPTY_DETAILS;
    const photos = data.productPhotos?.[row.id] ?? [];
    const exists = !!(row.manual || current.alias || current.note || photos.length);
    const sameDefinition = !row.manual || (!!product && product.name === row.name && product.code === row.code &&
      JSON.stringify(definition(product, data.productPreferences?.[row.id]?.category)) === JSON.stringify(row.manual));
    const unchanged = current.alias === row.details.alias && current.note === row.details.note &&
      current.coverId === row.details.coverId && photos.length === row.photos.length &&
      photos.every((photo, index) => photo.id === row.photos[index].id && photo.digest === row.photos[index].digest &&
        photo.rotation === row.photos[index].rotation);
    return { row, state: unchanged && sameDefinition ? "same" as const : exists ? "conflict" as const : "new" as const };
  });
}

export async function restoreProductBackup(data: Data, rows: BackupRow[], replace: ReadonlySet<string>) {
  const productDetails = { ...data.productDetails }, productPhotos = { ...data.productPhotos };
  const productPreferences = { ...data.productPreferences }, products = [...data.catalog.products];
  let restored = 0;
  for (const { row, state } of previewProductBackup(data, rows)) {
    if (state !== "new" && !((state === "conflict" || state === "possible") && replace.has(row.id))) continue;
    const photos: Photo[] = [];
    for (const [index, metadata] of row.photos.entries()) {
      // Validate and regenerate the thumbnail while keeping the backup image bytes intact.
      const decoded = await preparePhoto(new File([row.files[index]], metadata.name, { type: metadata.type }), "invoice");
      if (decoded.image.type !== metadata.type) throw new Error("A backup photo does not match its declared file type.");
      photos.push({ ...decoded, id: metadata.id, digest: metadata.digest, rotation: metadata.rotation });
    }
    productDetails[row.id] = row.details;
    productPhotos[row.id] = photos;
    if (row.manual) {
      const index = products.findIndex(product => product.id === row.id);
      const supplier = products.find(product => canonical(product.supplier) === canonical(row.supplier))?.supplier ?? row.supplier;
      const product = fromManual(row, row.manual, supplier);
      if (index < 0) products.push(product);
      if (!productPreferences[row.id]?.category && row.manual.category)
        productPreferences[row.id] = { ...productPreferences[row.id], category: row.manual.category };
    }
    restored++;
  }
  return { data: { ...data, catalog: { ...data.catalog, products }, productDetails, productPhotos, productPreferences }, restored };
}
