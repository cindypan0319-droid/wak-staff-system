import type { Asset } from "./workspace-wire";

// Shared records carry immutable private file references instead of downloading their bytes on page load.
export type DeferredAttachment = Readonly<Asset & { load: () => Promise<Blob> }>;
export type Attachment = Blob | DeferredAttachment;
export type InvoiceAttachment = File | DeferredAttachment;

export function isDeferredAttachment(value: Attachment): value is DeferredAttachment {
  return "load" in value;
}

export async function resolveAttachment(value: Attachment): Promise<Blob> {
  return isDeferredAttachment(value) ? value.load() : value;
}

export async function resolveInvoiceFile(value: InvoiceAttachment): Promise<File> {
  return isDeferredAttachment(value)
    ? new File([await value.load()], value.name, { type: value.type })
    : value;
}
