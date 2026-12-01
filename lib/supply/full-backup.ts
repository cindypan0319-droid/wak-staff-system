import type { Data } from "./model";
import { resolveAttachment, type Attachment } from "./attachments.ts";
import { assertWorkspaceManifest, packWorkspace, unpackWorkspace, type WorkspaceManifest } from "./workspace-wire.ts";

const signature = new TextEncoder().encode("WAK-SUPPLY-1\n");
const maxManifest = 2 * 1024 * 1024;
const maxBackup = 256 * 1024 * 1024 + maxManifest + 64;
export async function createSupplyBackup(data: Data) {
  const files: Blob[] = [];
  const byBlob = new WeakMap<Attachment, WorkspaceManifest["assets"][number]>();
  const manifest = await packWorkspace(data, async (blob, name) => {
    const existing = byBlob.get(blob);
    if (existing) return existing;
    const asset = { id: crypto.randomUUID(), name: name.slice(0, 240), type: blob.type, size: blob.size };
    files.push(await resolveAttachment(blob));
    byBlob.set(blob, asset);
    return asset;
  });
  assertWorkspaceManifest(manifest);
  const bytes = new TextEncoder().encode(JSON.stringify(manifest));
  if (bytes.length > maxManifest) throw new Error("Backup index exceeds the 2 MB limit.");
  const size = new ArrayBuffer(4);
  new DataView(size).setUint32(0, bytes.length);
  return new Blob([signature, size, bytes, ...files], { type: "application/octet-stream" });
}

export async function readSupplyBackup(file: Blob) {
  const headerSize = signature.length + 4;
  if (file.size < headerSize || file.size > maxBackup) throw new Error("Choose a WAK full backup within the size limit.");
  const header = new Uint8Array(await file.slice(0, headerSize).arrayBuffer());
  if (!signature.every((byte, index) => byte === header[index])) throw new Error("Choose a WAK full backup, not a product-only backup.");
  const length = new DataView(header.buffer).getUint32(signature.length);
  if (!length || length > maxManifest || headerSize + length > file.size) throw new Error("Incomplete backup manifest.");
  const manifest: unknown = JSON.parse(await file.slice(headerSize, headerSize + length).text());
  assertWorkspaceManifest(manifest);
  let offset = headerSize + length;
  const files = new Map<string, Blob>();
  for (const asset of manifest.assets) {
    files.set(asset.id, file.slice(offset, offset + asset.size, asset.type));
    offset += asset.size;
  }
  if (offset !== file.size) throw new Error("The backup is incomplete or contains unexpected bytes.");
  return { manifest, data: await unpackWorkspace(manifest, async asset => files.get(asset.id)!), files: manifest.assets.length,
    bytes: manifest.assets.reduce((sum, asset) => sum + asset.size, 0), acceptedFormat: "WAK-SUPPLY-1" };
}
