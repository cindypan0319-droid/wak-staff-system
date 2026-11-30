import { canonical, emptyDraft, invoiceNumber, key, type Data, type Draft } from "./model.ts";

export const STORE = "MOOROOLBARK";
const draftHasData = (draft: Draft) => !!(draft.note || draft.orderNumber || draft.requestedDelivery || Object.values(draft.lines).some(line => line.qty || line.note));
const parseKey = (value: string): [string, string] => JSON.parse(value);

export function storeInventory(data: Data) {
  const result = new Map<string, { drafts: number; orders: number; invoices: number; prices: number }>();
  function add(store: string, type: "drafts" | "orders" | "invoices" | "prices") {
    const stats = result.get(store) ?? { drafts: 0, orders: 0, invoices: 0, prices: 0 };
    stats[type]++;
    result.set(store, stats);
  }
  for (const [id, draft] of Object.entries(data.draft)) if (draftHasData(draft)) add(parseKey(id)[0], "drafts");
  for (const order of data.orders) add(order.store, "orders");
  for (const invoice of [...data.invoices, ...data.legacy]) add(invoice.store, "invoices");
  for (const id of Object.keys(data.prices)) add(parseKey(id)[0], "prices");
  for (const record of data.history) if (!result.has(record.store)) add(record.store, "prices");
  return [...result.entries()].sort(([a], [b]) => a.localeCompare(b));
}

export function conflictingDrafts(data: Data, source: string) {
  return Object.entries(data.draft).flatMap(([id, draft]) => {
    const [store, supplier] = parseKey(id);
    const current = data.draft[key(STORE, supplier)];
    return store === source && draftHasData(draft) && current && draftHasData(current) &&
      JSON.stringify(draft) !== JSON.stringify(current) ? [supplier] : [];
  });
}

export function transferStore(data: Data, source: string, choices: Record<string, "current" | "old">, at: string, makeId: () => string): Data {
  if (source === STORE || !storeInventory(data).some(([code]) => code === source)) throw new Error("Choose an existing old store code.");
  for (const supplier of conflictingDrafts(data, source)) {
    if (!choices[supplier]) throw new Error("Choose the active draft for every conflict.");
  }
  // Linked duplicate records represent one cost. Check preferred identities before putting two ledgers together.
  const invoices = [...data.legacy.map(i => ({ ...i, digest: "" })),
    ...data.invoices.flatMap(i => i.cost && !i.cost.legacyId ? [{ ...i.cost, id: i.id, supplier: i.supplier, store: i.store, digest: i.digest }] : [])];
  for (const row of invoices.filter(i => i.store === source)) {
    const duplicate = invoices.some(other => other.store === STORE && (
      (!!row.digest && row.digest === other.digest) ||
      (canonical(row.supplier) === canonical(other.supplier) && !!invoiceNumber(row.number) &&
        invoiceNumber(row.number) === invoiceNumber(other.number))
    ));
    if (duplicate) throw new Error("An approved invoice may already exist in MOOROOLBARK. Both copies are preserved. Review the duplicate before moving this code.");
  }
  const targetDigests = new Set(data.invoices.filter(row => row.store === STORE).flatMap(row => [
    row.digest, ...(row.imageDigests ?? []),
  ]).filter(Boolean));
  if (data.invoices.some(row => row.store === source && [row.digest, ...(row.imageDigests ?? [])].some(hash => targetDigests.has(hash)))) {
    throw new Error("The same invoice file exists under both codes. Both originals are preserved. Review it before moving this code.");
  }
  const next = {
    ...data, draft: { ...data.draft }, prices: { ...data.prices }, archivedDrafts: [...data.archivedDrafts ?? []], archivedPrices: [...data.archivedPrices ?? []],
    storeTransfers: [...data.storeTransfers ?? [], { source, at }],
  };
  for (const [id, draft] of Object.entries(data.draft)) {
    const [store, supplier] = parseKey(id);
    if (store !== source) continue;
    if (draftHasData(draft)) {
      const target = key(STORE, supplier);
      const current = next.draft[target];
      if (!current || !draftHasData(current)) next.draft[target] = draft;
      else if (JSON.stringify(draft) !== JSON.stringify(current)) {
        const useOld = choices[supplier] === "old";
        next.archivedDrafts.push({ id: makeId(), supplier, source: useOld ? STORE : source, draft: useOld ? current : draft });
        if (useOld) next.draft[target] = draft;
      }
    }
    delete next.draft[id];
  }
  for (const [id, price] of Object.entries(data.prices)) {
    const [store, productId] = parseKey(id);
    if (store !== source) continue;
    const target = key(STORE, productId);
    const current = next.prices[target];
    if (!current) next.prices[target] = price;
    else if (JSON.stringify(current) !== JSON.stringify(price)) next.archivedPrices.push({ source, productId, price });
    delete next.prices[id];
  }
  const move = <T extends { store: string }>(records: T[]) => records.map(r => r.store === source ? { ...r, store: STORE } : r);
  return { ...next, orders: move(data.orders), invoices: move(data.invoices), legacy: move(data.legacy), history: move(data.history),
    receipts: move(data.receipts ?? []), counts: move(data.counts ?? []), adjustments: move(data.adjustments ?? []),
  };
}

export function restoreDraft(data: Data, id: string, makeId: () => string): Data {
  const record = data.archivedDrafts?.find(row => row.id === id);
  if (!record) throw new Error("Saved draft copy not found.");
  const target = key(STORE, record.supplier);
  const existing = data.draft[target] ?? emptyDraft();
  const archivedDrafts = (data.archivedDrafts ?? []).filter(row => row.id !== id);
  if (draftHasData(existing)) archivedDrafts.push({ id: makeId(), supplier: record.supplier, source: STORE, draft: existing });
  return { ...data, archivedDrafts, draft: { ...data.draft, [target]: record.draft } };
}
