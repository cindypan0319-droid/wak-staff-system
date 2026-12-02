import { draftsBeforeLeaving } from "./draft-review.ts";
import { key, type Data, type Draft } from "./model.ts";
import { assertDraftExtras, object, shortText } from "./workspace-wire.ts";

/** An isolated save accepts only draft fields and only for this store's catalogue. */
export function prepareDraftPatch(data: Data, store: string, input: unknown, now = new Date()) {
  if (!object(input) || !Object.keys(input).length || Object.keys(input).length > 100)
    throw new Error("草稿内容不完整，请检查后重试。");
  const catalogue = new Map<string, Set<string>>();
  for (const product of data.catalog.products) {
    const ids = catalogue.get(key(store, product.supplier)) ?? new Set<string>();
    ids.add(product.id);
    catalogue.set(key(store, product.supplier), ids);
  }
  const edits: Record<string, Draft> = Object.create(null);
  for (const [scope, draft] of Object.entries(input)) {
    const products = catalogue.get(scope);
    if (!products || !object(draft) || !shortText(draft.note, 20000) || !shortText(draft.orderNumber, 400) ||
        (draft.requestedDelivery !== undefined && !shortText(draft.requestedDelivery, 10)) ||
        !object(draft.lines) || Object.keys(draft.lines).length > 5000)
      throw new Error("草稿供应商或内容无法验证，请检查后重试。");
    const lines: Draft["lines"] = Object.create(null);
    for (const [id, line] of Object.entries(draft.lines)) {
      if ((!products.has(id) && !Object.hasOwn(data.draft[scope]?.lines ?? {}, id)) ||
          !object(line) || !shortText(line.qty, 80) || !shortText(line.note, 20000))
        throw new Error("草稿商品或数量无法验证，请刷新后核对。");
      lines[id] = { qty: line.qty, note: line.note };
    }
    assertDraftExtras(draft);
    edits[scope] = {
      note: draft.note, orderNumber: draft.orderNumber, requestedDelivery: draft.requestedDelivery,
      lines, specialRequest: draft.specialRequest as Draft["specialRequest"], orderEmail: draft.orderEmail as Draft["orderEmail"],
    };
  }
  return { edits, draft: draftsBeforeLeaving(data, store, edits, now).draft };
}

/** Acknowledge only the versions of drafts actually sent; never erase edits made during the request. */
export function remainingDraftEdits(current: Record<string, Draft>, sent: Readonly<Record<string, Draft>>) {
  return Object.fromEntries(Object.entries(current).filter(([scope, draft]) => draft !== sent[scope]));
}
