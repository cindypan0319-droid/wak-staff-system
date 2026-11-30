import { key, quantity, selectedLines, validDate, type Data, type Draft } from "./model.ts";

export function draftSaveIssue(data: Data, store: string, supplier: string, draft: Draft) {
  if (selectedLines(data, store, supplier, draft).some(line => quantity(line.qty, line.step) === null)) return "请检查商品数量是否符合购买步长。";
  if (draft.requestedDelivery && !validDate(draft.requestedDelivery)) return "请填写有效的希望送货日期。";
  return null;
}

/** Save all edited suppliers in one version-checked write. Never start a partial save. */
export function draftsBeforeLeaving(data: Data, store: string, edits: Readonly<Record<string, Draft>>): Data {
  for (const [scope, draft] of Object.entries(edits)) {
    const [draftStore, supplier] = JSON.parse(scope) as [string, string];
    if (draftStore !== store || !supplier || scope !== key(store, supplier)) throw new Error("草稿门店不符，请留在本页检查。");
    const issue = draftSaveIssue(data, store, supplier, draft);
    if (issue) throw new Error(`${supplier}：${issue}`);
  }
  return { ...data, draft: { ...data.draft, ...edits } };
}
