import type { Attachment } from "./attachments";

export type Rotation = 0 | 90 | 180 | 270;
export type Photo = { id: string; name: string; digest: string; image: Attachment; thumb: Attachment; rotation: Rotation };
export type PhotoIndex = Record<string, Photo[]>;
export type ProductDetails = { alias: string; note: string; coverId?: string };
export const PHOTO_LIMIT = 12;
export const IMAGE_LIMIT = 12 * 1024 * 1024;
export const PHOTO_ACCEPT = "image/jpeg,image/png,.jpg,.jpeg,.png";
export const EMPTY_DETAILS: ProductDetails = { alias: "", note: "" };

export function imageType(bytes: Uint8Array) {
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte)) return "image/png";
  return null;
}

async function decode(image: Blob) {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(image);
      return { image: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
    } catch { /* Some mobile browsers can decode formats with the image element only. */ }
  }
  const url = URL.createObjectURL(image);
  try {
    const element = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("This image could not be opened. Choose an intact JPG or PNG."));
      img.src = url;
    });
    return { image: element, width: element.naturalWidth, height: element.naturalHeight, close: () => URL.revokeObjectURL(url) };
  } catch (error) { URL.revokeObjectURL(url); throw error; }
}

async function resize(source: Awaited<ReturnType<typeof decode>>, maxSide: number, type: "image/jpeg" | "image/png", quality: number) {
  const scale = Math.min(1, maxSide / Math.max(source.width, source.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(source.width * scale));
  canvas.height = Math.max(1, Math.round(source.height * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("This browser could not prepare the image.");
  if (type === "image/jpeg") { context.fillStyle = "#fff"; context.fillRect(0, 0, canvas.width, canvas.height); }
  context.drawImage(source.image, 0, 0, canvas.width, canvas.height);
  try {
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(new Error("This browser could not prepare the image."));
    }, type, quality));
  } finally { canvas.width = canvas.height = 1; }
}

export async function preparePhoto(file: File, kind: "product" | "invoice"): Promise<Photo> {
  if (!file.size || file.size > IMAGE_LIMIT) throw new Error(`${file.name}: choose a non-empty photo up to 12 MB.`);
  const raw = await file.arrayBuffer();
  const type = imageType(new Uint8Array(raw, 0, Math.min(raw.byteLength, 8)));
  if (!type) throw new Error(`${file.name}: only JPG and PNG photos are supported. Export HEIC or other formats as JPG or PNG first.`);
  const original = new Blob([raw], { type });
  const decoded = await decode(original);
  try {
    if (!decoded.width || !decoded.height || decoded.width * decoded.height > 60_000_000) {
      throw new Error(`${file.name}: image dimensions are too large. Select a photo below 60 megapixels.`);
    }
    const thumb = await resize(decoded, 480, "image/jpeg", .9);
    let image = original;
    if (kind === "product") {
      const compressed = await resize(decoded, 2200, type, .92);
      if (compressed.size < original.size) image = compressed;
    }
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", raw)), byte => byte.toString(16).padStart(2, "0")).join("");
    return { id: crypto.randomUUID(), name: file.name.slice(0, 200), digest, image, thumb, rotation: 0 };
  } finally { decoded.close(); }
}

export async function preparePhotos(files: File[], kind: "product" | "invoice", capacity: number) {
  if (files.length > capacity) throw new Error(`At most ${PHOTO_LIMIT} photos per ${kind}. Remove a photo before adding more.`);
  const photos = [];
  for (const file of files) photos.push(await preparePhoto(file, kind));
  return photos;
}
