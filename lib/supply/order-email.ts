import type { Draft, selectedLines } from "./model";
import type { SupplierProfile } from "./delivery";

export type OrderEmailTemplate = {
  recipient?: string; contact?: string; subject?: string; body?: string;
  shop?: string; address?: string; sender?: string; phone?: string;
  customer?: string; signature?: string; instructions?: string;
};
export type OrderEmailSnapshot = { recipient: string; subject: string; body: string; includePrices: boolean };
type Lines = ReturnType<typeof selectedLines>;

export const emailTemplateFields = [
  ["recipient", "Email recipient"], ["contact", "Supplier contact for email"], ["subject", "Default subject"], ["body", "Default introduction"],
  ["shop", "Shop name"], ["address", "Delivery address"], ["sender", "Shop contact"], ["phone", "Shop telephone"],
  ["customer", "Supplier customer number"], ["signature", "Signature"], ["instructions", "Email ordering instructions"],
] as const;

export function emailFingerprint(draft: Draft, lines: Lines, profile?: SupplierProfile) {
  return JSON.stringify([draft.orderNumber, draft.requestedDelivery ?? "", draft.note, profile,
    lines.map(line => [line.id, line.name, line.code, line.pack, line.unit, line.step, line.qty, line.note, line.price])]);
}

export function makeOrderEmail(supplier: string, draft: Draft, lines: Lines, profile: SupplierProfile | undefined, includePrices: boolean) {
  const template = profile?.orderEmail;
  const tokens: Record<string, string> = { supplier, reference: draft.orderNumber, deliveryDate: draft.requestedDelivery ?? "", shop: template?.shop ?? "" };
  const replace = (input: string) => input.replace(/\{(supplier|reference|deliveryDate|shop)\}/g, (_, name: string) => tokens[name]);
  const heading = replace(template?.subject?.trim() || "Order {reference} — {supplier}").replace(/[\r\n]+/g, " ");
  const details = [
    `Supplier: ${supplier}`, `Order reference: ${draft.orderNumber}`,
    draft.requestedDelivery && `Requested delivery: ${draft.requestedDelivery}`, template?.shop && `Store: ${template.shop}`,
    template?.address && `Delivery address: ${template.address}`, template?.sender && `Contact: ${template.sender}`,
    template?.phone && `Phone: ${template.phone}`, template?.customer && `Customer number: ${template.customer}`,
  ].filter(Boolean).join("\n");
  const items = lines.map(line => {
    const price = line.price;
    const estimate = price?.currency && price.basis !== "unknown"
      ? `Reference only: ${price.currency} ${price.amount} per ${line.unit ?? "purchase unit"}, ${price.basis === "gross" ? "incl. GST" : "ex GST"}`
      : "Reference price unconfirmed";
    return `- ${[line.name, line.code && `SKU ${line.code}`, line.pack, `${line.qty} ${line.unit ?? "[unit unconfirmed]"}`,
      line.note && `Note: ${line.note}`, includePrices && estimate].filter(Boolean).join(" | ")}`;
  }).join("\n");
  const recipient = template?.recipient || profile?.email || "";
  return {
    recipient, subject: heading, includePrices,
    body: [`Hello ${template?.contact || profile?.contact || "team"},`, replace(template?.body?.trim() || "Could you please arrange the following order?"),
      details, items, draft.note && `Order note: ${draft.note}`, template?.instructions, template?.signature || "Thank you."].filter(Boolean).join("\n\n"),
  } satisfies OrderEmailSnapshot;
}

export function missingEmailDetails(email: OrderEmailSnapshot, draft: Draft, profile?: SupplierProfile) {
  const template = profile?.orderEmail;
  return [!email.recipient && "recipient email", !template?.address && "delivery address", (!template?.sender || !template.phone) && "shop contact or phone",
    !draft.requestedDelivery && "requested delivery date"].filter(Boolean);
}

export function orderReference(current: string, now: Date, uuid: () => string) {
  return current.trim() || `WAK-${now.toISOString().slice(0, 10).replaceAll("-", "")}-${uuid().slice(0, 8)}`;
}
