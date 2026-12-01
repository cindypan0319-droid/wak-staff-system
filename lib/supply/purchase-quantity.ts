const whole = new Set(["CS", "CSE", "CASE", "CASES", "CTN", "CTNS", "CARTON", "CARTONS", "BOX", "BOXES",
  "BTL", "BTLS", "BOTTLE", "BOTTLES", "CAN", "CANS", "TIN", "TINS", "SQ.TIN", "JAR", "JARS", "BKT", "BUCKET",
  "BAG", "BAGS", "PACK", "PACKS", "PK", "PKT", "PKG", "TUB", "TUBS", "DRUM", "ROLL", "ROLLS", "CONT",
  "REAM", "EA", "EACH", "PC", "PCS", "UNIT", "UNITS", "PAIL", "TRAY", "BUNDLE"]);
const decimalUnits = new Set(["KG", "KGS", "KILOGRAM", "KILOGRAMS", "G", "GRAM", "GRAMS", "L", "LITRE", "LITRES", "LT", "ML",
  "LB", "LBS", "M", "METRE", "METRES"]);
const unitKey = (unit?: string | null) => unit?.normalize("NFKC").trim().toUpperCase() ?? "";

export function wholePurchaseUnit(unit?: string | null) { return whole.has(unitKey(unit)); }
export function recognizedPurchaseUnit(unit?: string | null) { return wholePurchaseUnit(unit) || decimalUnits.has(unitKey(unit)); }
export function defaultPurchaseStep(unit?: string | null) { return decimalUnits.has(unitKey(unit)) ? "0.001" : "1"; }

export function stepForProduct(product: { unit?: string | null; step: string; stepExplicit?: boolean }) {
  const step = product.step?.trim() ?? "";
  if (!/^\d{1,10}(?:\.\d{1,3})?$/.test(step) || !Number(step)) return defaultPurchaseStep(product.unit);
  if (wholePurchaseUnit(product.unit)) return Number.isInteger(Number(step)) ? step : "1";
  // The old importer also gave unknown or missing units .001. That was a fallback, not a confirmed unit.
  if (!decimalUnits.has(unitKey(product.unit)) && !product.stepExplicit && Number(step) === 0.001) return "1";
  return step;
}
