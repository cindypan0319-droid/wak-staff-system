import type { Draft, selectedLines } from "./model";
import { supplierOrderingContact, type SupplierProfile } from "./delivery.ts";

export type OrderEmailTemplate = {
  recipient?: string; contact?: string; subject?: string; body?: string;
  shop?: string; address?: string; sender?: string; phone?: string;
  customer?: string; signature?: string; instructions?: string;
  fromEmail?: string; cc?: string; salutation?: string; thanks?: string; itemsPosition?: "after_details" | "before_details";
};
export type OrderEmailSnapshot = { recipient: string; subject: string; body: string; includePrices: boolean; fromEmail?: string; cc?: string; specialRequestChinese?: string };
type Lines = ReturnType<typeof selectedLines>;

export const emailTemplateFields = [
  ["recipient", "Email recipient"], ["contact", "Supplier contact for email"], ["subject", "Default subject"], ["body", "Default introduction"],
  ["shop", "Shop name"], ["address", "Delivery address"], ["sender", "Shop contact"], ["phone", "Shop telephone"],
  ["customer", "Supplier customer number"], ["signature", "Signature"], ["instructions", "Email ordering instructions"],
] as const;
export const templateAddressValid = (text: string) => /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(text.trim());
export const emailCopiesValid = (value: string) => value.split(/[,;]/).map(part => part.trim()).filter(Boolean).every(templateAddressValid);

export function emailFingerprint(draft: Draft, lines: Lines, profile?: SupplierProfile) {
  return JSON.stringify([draft.orderNumber, draft.requestedDelivery ?? "", draft.note, draft.specialRequest?.confirmedEnglish ?? "", draft.specialRequest?.position ?? "items", profile,
    lines.map(line => [line.id, line.name, line.code, line.pack, line.unit, line.step, line.qty, line.note, line.price])]);
}

export function orderEmailItems(lines: Lines, includePrices: boolean) {
  return lines.map(line => {
    const price = line.price;
    const estimate = price?.currency && price.basis !== "unknown"
      ? `Reference only: ${price.currency} ${price.amount} per ${line.unit ?? "purchase unit"}, ${price.basis === "gross" ? "incl. GST" : "ex GST"}`
      : "Reference price unconfirmed";
    return `- ${[line.name, line.code && `SKU ${line.code}`, line.pack, `${line.qty} ${line.unit ?? "[unit unconfirmed]"}`,
      line.note && `Note: ${line.note}`, includePrices && estimate].filter(Boolean).join(" | ")}`;
  }).join("\n");
}

export function insertEmailRequest(body: string, items: string, english: string, previous: string | undefined, position: "items" | "end") {
  if (previous) {
    const last = body.lastIndexOf("\n\n" + previous);
    if (last !== -1) body = body.slice(0, last) + body.slice(last + previous.length + 2);
  }
  if (position === "end") return [body.trimEnd(), english].filter(Boolean).join("\n\n");
  const at = items ? body.indexOf(items) : -1;
  if (at < 0) throw new Error("找不到原商品清单。请选「正文末尾」或重新生成邮件。");
  const end = at + items.length;
  return body.slice(0, end) + "\n\n" + english + body.slice(end);
}

export function makeOrderEmail(supplier: string, draft: Draft, lines: Lines, profile: SupplierProfile | undefined, includePrices: boolean) {
  const template = profile?.orderEmail;
  const tokens: Record<string, string> = { supplier, reference: draft.orderNumber, deliveryDate: draft.requestedDelivery ?? "", shop: template?.shop ?? "",
    address: template?.address ?? "", sender: template?.sender ?? "", phone: template?.phone ?? "" };
  const replace = (input: string) => input.replace(/\{(supplier|reference|deliveryDate|shop|address|sender|phone)\}/g, (_, name: string) => tokens[name]);
  const heading = replace(template?.subject?.trim() || "Order {reference} — {supplier}").replace(/[\r\n]+/g, " ");
  const details = [
    `Supplier: ${supplier}`, `Order reference: ${draft.orderNumber}`,
    draft.requestedDelivery && `Requested delivery: ${draft.requestedDelivery}`, template?.shop && `Store: ${template.shop}`,
    template?.address && `Delivery address: ${template.address}`, template?.sender && `Contact: ${template.sender}`,
    template?.phone && `Phone: ${template.phone}`, template?.customer && `Customer number: ${template.customer}`,
  ].filter(Boolean).join("\n");
  const items = orderEmailItems(lines, includePrices);
  const itemSection = [items, draft.specialRequest?.position !== "end" ? draft.specialRequest?.confirmedEnglish : undefined].filter(Boolean);
  const parts = template?.itemsPosition === "before_details" ? [...itemSection, details] : [details, ...itemSection];
  const recipient = template?.recipient || supplierOrderingContact(profile, "email") || "";
  return {
    recipient, subject: heading, includePrices, fromEmail: template?.fromEmail, cc: template?.cc,
    body: [replace(template?.salutation?.trim() || `Hello ${template?.contact || profile?.contact || "team"},`),
      replace(template?.body?.trim() || "Could you please arrange the following order?"), ...parts,
      draft.note && `Order note: ${draft.note}`, template?.instructions && replace(template.instructions),
      template?.thanks ? replace(template.thanks) : !template?.signature && "Thank you.", template?.signature && replace(template.signature),
      draft.specialRequest?.position === "end" && draft.specialRequest.confirmedEnglish].filter(Boolean).join("\n\n"),
  } satisfies OrderEmailSnapshot;
}

export function sampleOrderEmail(supplier: string, profile: SupplierProfile | undefined) {
  const example: Lines = [{ id: "example-item", name: "[EXAMPLE] Sample Teriyaki Sauce", supplier, code: "EXAMPLE-001", pack: "750 mL",
    unit: "BTL", qty: "2", step: "1", note: "Example note only", price: null, base: null, revision: null, gst: null, source: [], issues: [] }];
  const demoProfile = { url: "", note: "", ...profile, orderEmail: { shop: "Example WAK Store", address: "123 Example Street (sample)",
    sender: "Example contact", phone: "Example phone", ...profile?.orderEmail } };
  return makeOrderEmail(supplier, { orderNumber: "EXAMPLE-ONLY", requestedDelivery: "2026-12-04", note: "", lines: {} }, example, demoProfile, false);
}

export function missingEmailDetails(email: OrderEmailSnapshot, draft: Draft, profile?: SupplierProfile) {
  const template = profile?.orderEmail;
  return [!email.recipient && "recipient email", !template?.address && "delivery address", (!template?.sender || !template.phone) && "shop contact or phone",
    !draft.requestedDelivery && "requested delivery date"].filter(Boolean);
}

export function orderReference(current: string, now: Date, uuid: () => string) {
  return current.trim() || `WAK-${now.toISOString().slice(0, 10).replaceAll("-", "")}-${uuid().slice(0, 8)}`;
}
