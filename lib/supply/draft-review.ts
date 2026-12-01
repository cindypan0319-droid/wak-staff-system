import { key, quantity, selectedLines, type Data, type Draft } from "./model.ts";
import { requestedDeliveryIssue } from "./delivery.ts";

export function draftSaveIssue(data: Data, store: string, supplier: string, draft: Draft, now = new Date()) {
  const before = data.draft[key(store, supplier)];
  if (selectedLines(data, store, supplier, draft).some(line => quantity(line.qty, line.step) === null &&
    before?.lines[line.id]?.qty !== line.qty)) return "请检查商品数量是否符合购买步长。";
  return requestedDeliveryIssue(data.methods[key(supplier)], draft.requestedDelivery, now);
}

/** Save all edited suppliers in one version-checked write. Never start a partial save. */
export function draftsBeforeLeaving(data: Data, store: string, edits: Readonly<Record<string, Draft>>, now = new Date()): Data {
  for (const [scope, draft] of Object.entries(edits)) {
    const [draftStore, supplier] = JSON.parse(scope) as [string, string];
    if (draftStore !== store || !supplier || scope !== key(store, supplier)) throw new Error("草稿门店不符，请留在本页检查。");
    const issue = draftSaveIssue(data, store, supplier, draft, now);
    if (issue) throw new Error(`${supplier}：${issue}`);
  }
  return { ...data, draft: { ...data.draft, ...edits } };
}
