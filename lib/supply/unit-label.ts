const units: Readonly<Record<string, string>> = {
  BTL: "瓶", JAR: "罐", BKT: "桶", CTN: "箱", BAG: "袋", BOX: "盒", PK: "包",
  PACK: "包", EA: "件", TUB: "盒", TIN: "罐", CAN: "罐", ROLL: "卷", KG: "公斤", L: "升",
  CS: "箱", CASE: "箱", CARTON: "箱", PKT: "包",
};

/** Display translation only. Do not infer a pack quantity or convert the unit. */
export function purchaseUnitLabel(unit: string | null | undefined) {
  if (!unit) return "单位待确认";
  const label = units[unit.trim().toUpperCase()];
  return label ? `${unit}（${label}）` : unit;
}
