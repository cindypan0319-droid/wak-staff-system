// Shared business-action contract, no server-only imports.
export type CashupAction = "get_daily_cashup_snapshot" | "save_morning_cashup" | "submit_daily_close" | "correct_daily_close";
type Obj = Record<string, unknown>;
function object(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function onlyKeys(value: Obj, keys: string[]) {
  return Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value,k));
}
function storeDate(store: unknown, date: unknown) {
  return store === "MOOROOLBARK" && typeof date === "string" && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date);
}
export function parseCashupRequest(value: unknown): {action:CashupAction,args:Obj} | null {
  if (!object(value) || !onlyKeys(value,["action","args"]) || !object(value.args)) return null;
  const {action,args}=value;
  if (action === "get_daily_cashup_snapshot" || action === "save_morning_cashup") {
    const keys = action === "save_morning_cashup" ? ["p_business_date","p_store_id","p_counts"] : ["p_business_date","p_store_id"];
    if (!onlyKeys(args,keys) || !storeDate(args.p_store_id,args.p_business_date)) return null;
    if (action === "save_morning_cashup" && !object(args.p_counts)) return null;
    return {action,args};
  }
  if (action === "submit_daily_close" || action === "correct_daily_close") {
    if (!onlyKeys(args,["p_payload"]) || !object(args.p_payload)) return null;
    if (!storeDate(args.p_payload.store_id,args.p_payload.business_date)) return null;
    return {action,args};
  }
  return null;
}
