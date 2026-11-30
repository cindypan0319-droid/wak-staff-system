import { emptyData, type Data } from "./model";
import type { Photo, PhotoIndex } from "./photos";

const PRODUCT_PHOTOS = "product-photos";
const INVOICE_PHOTOS = "invoice-photos";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("wak-supply-local-demo", 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("state")) db.createObjectStore("state");
      db.createObjectStore(PRODUCT_PHOTOS);
      db.createObjectStore(INVOICE_PHOTOS);
    };
    request.onblocked = () => reject(new Error("Close older WAK preview tabs, then reload to enable photo storage."));
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
  });
}

export async function load(): Promise<Data> {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(["state", PRODUCT_PHOTOS, INVOICE_PHOTOS]);
      const request = tx.objectStore("state").get("current");
      const products = tx.objectStore(PRODUCT_PHOTOS).getAll();
      const invoices = tx.objectStore(INVOICE_PHOTOS).getAll();
      const index = (values: { ownerId: string; photos: Photo[] }[]): PhotoIndex =>
        Object.fromEntries(values.map(row => [row.ownerId, row.photos]));
      tx.oncomplete = () => resolve({
        ...(request.result ?? emptyData()), productPhotos: index(products.result), invoicePhotos: index(invoices.result),
      });
      tx.onabort = () => reject(tx.error ?? new Error("Browser storage could not be opened."));
    });
  } finally { db.close(); }
}

export async function save(data: Data, previous: Data): Promise<Data> {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(["state", PRODUCT_PHOTOS, INVOICE_PHOTOS], "readwrite");
      const store = transaction.objectStore("state");
      const request = store.get("current");
      const updated = { ...data, version: data.version + 1 };
      let conflict = false, quota = false;
      transaction.oncomplete = () => resolve(updated);
      transaction.onabort = () => reject(new Error(conflict
        ? "Another tab saved a newer version. Copy unsaved edits before reloading."
        : quota || transaction.error?.name === "QuotaExceededError"
          ? "Browser storage is full. Previous saved data is unchanged."
          : "Browser storage could not save the changes. Previous saved data is unchanged."));
      request.onsuccess = () => {
        if ((request.result?.version ?? 0) !== data.version) {
          conflict = true;
          transaction.abort();
          return;
        }
        try {
          const { productPhotos, invoicePhotos, ...state } = updated;
          store.put(state, "current");
          writePhotos(transaction.objectStore(PRODUCT_PHOTOS), productPhotos, previous.productPhotos);
          writePhotos(transaction.objectStore(INVOICE_PHOTOS), invoicePhotos, previous.invoicePhotos);
        }
        catch (error) {
          quota = error instanceof DOMException && error.name === "QuotaExceededError";
          try { transaction.abort(); } catch { /* An already-aborted transaction will report through onabort. */ }
        }
      };
    });
  } finally { db.close(); }
}

function writePhotos(store: IDBObjectStore, after: PhotoIndex | undefined, before: PhotoIndex | undefined) {
  if (after === before) return;
  for (const id of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
    const photos = after?.[id];
    if (photos === before?.[id]) continue;
    if (photos?.length) store.put({ ownerId: id, photos }, id);
    else store.delete(id);
  }
}
