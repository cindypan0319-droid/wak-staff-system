import type { Product } from "./catalog";

export const categories = {
  sauces: "Sauces & Dressings",
  seafood: "Fish & Seafood",
  seasonings: "Powders & Seasonings",
  potatoes: "Chips & Potato Products",
  dairy: "Dairy & Eggs",
  meat: "Meat & Poultry",
  dry: "Grains & Dry Goods",
  produce: "Vegetables & Pickles",
  drinks: "Drinks",
  sweets: "Sweets & Desserts",
  supplies: "Packaging & Cleaning",
  uncategorized: "Uncategorized",
} as const;
export type ProductCategory = keyof typeof categories;
export const purchaseCategoryLabels: Record<ProductCategory, string> = {
  sauces: "酱汁与沙拉酱", seafood: "鱼与海鲜", seasonings: "粉类与调味料", potatoes: "薯条与薯类",
  dairy: "奶制品与蛋类", meat: "肉类与禽类", dry: "谷物与干货", produce: "蔬菜与腌制品",
  drinks: "饮品", sweets: "甜品", supplies: "包装与清洁", uncategorized: "待分类",
};
export type ProductPreference = { category?: ProductCategory; favorite?: boolean };
export const categoryOrder = Object.keys(categories) as ProductCategory[];
type Classifiable = Pick<Product, "name" | "pack" | "unit" | "description">;

const normalize = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function suggestCategory(product: Classifiable): ProductCategory {
  const name = normalize(product.name);
  const label = [name, normalize(product.description ?? "")].filter(Boolean).join(" ");
  const pack = normalize(product.pack ?? "");
  // Containers and cleaning goods can mention foods they hold or equipment they clean.
  const supplies = /\b(?:sauce cups?|soup cups?|foam (?:dinner packs?|pack|burger clams?|clams?)|(?:small|large) foam clams?|(?:snack|takeaway|lunch) box|checkout bags?|bottle bags?|chip bags?|garbage bags?|kebab bags?|souvlaki .{0,20}bags?|food wrap|cling wrap|alumini?um foil|grease paper|dome lid|round (?:lid|lids|tub)|plastic sporks?|cake tray|bleach satchel)\b/;
  if (supplies.test(label) || /\b(?:disinfectant|saniti[sz]er|detergent|hand soap|(?:floor|stainless|oven|grill) cleaner|oven grill cleaner|scouring sponge|scourer|wiper roll|cleaning wipe|hand towel roll|lunch napkin|(?:poly|ldpe) gloves)\b/.test(label)) return "supplies";
  if (/\b(?:base|lid)\s+\d+\s*ml\s+\d+\s*comp\b/.test(label)) return "supplies";
  if (/\b(?:fish|oyster|seafood|prawn cocktail) sauce\b/.test(label) && !/\bsauce (?:mix|powder)\b/.test(label)) return "sauces";
  if (/\b(?:fish|flathead|calamari|squid|prawns?|salmon|tuna|barramundi|mussels?|scallops?|oysters?|seafood)\b/.test(label)) return "seafood";
  if (/\b(?:mayonnaise|mayo|dressing|gravy|(?:american|dijon) mustard|chilli sauce|sweet chili sauce|satay sauce|tomato sauce|soy sauce|barbecue sauce|bbq sauce|ketchup|sauce)\b/.test(label) &&
      !/\b(?:sauce mix|sauce powder|gravy mix|gravy powder)\b/.test(label)) return "sauces";
  if (/\b(?:powders?|seasoning|chilli flakes|chili flakes|spices?|chicken salt|beef booster|stock cubes?|gravy mix|sauce mix)\b/.test(label)) return "seasonings";
  if (/\b(?:chips|french fries|potatoes|potato|hash browns?)\b/.test(label) && !/\b(?:choc(?:olate)? chips|tortilla chips|corn chips)\b/.test(label)) return "potatoes";
  // The Tek Food sheet lists this abbreviated product under its Chips heading.
  if (/\bharvest choice\s+13\s*mm\s+3x5\s*kg\b/.test(label)) return "potatoes";
  if (/\b(?:ice cream|baklava|turkish delight)\b/.test(label)) return "sweets";
  if (/\b(?:pepsi|gatorade|gatsport|sunkist|(?:mountain|mtn|mt) dew|cream soda|sarsaparilla|lemonade|lipton icet|lptn icet|lptn green tea|cool ridge|springwater|solo lemon|sv (?:apple juice|orange juice|banana berry nectar)|min wat|sch (?:trad raspberry|lem lime bitt|agrum))\b/.test(label)) return "drinks";
  // Container dimensions and beverage case abbreviations distinguish drink descriptions from recipes.
  if (/\b\d+(?:\s+\d+)?\s*(?:ml|l)\s+x\s+\d+\s+(?:pet|gls)\b/.test(label) &&
      /\b(?:solo|lemonade|cola|min wat|soda|sunkist|gat|gatorade)\b/.test(label)) return "drinks";
  if (/\b(?:dairy|eggs?|cheese|yoghurt|yogurt|sour cream|sour lite cream|butter|milk)\b/.test(label)) return "dairy";
  if (/\b(?:chicken|beef|pork|lamb|turkey|bacon|hotdogs?|hot dogs?|doner|mince|sausages?)\b/.test(label)) return "meat";
  if (/\b(?:beetroot|jalapenos?|gherkins?|pickles?|olives?|crushed garlic|garlic crushed|cucumbers?|cabbage|capsicums?)\b/.test(label)) return "produce";
  if (/\b(?:bulgur|rice|flour|pasta|oats|(?:olive|vegetable|canola|sunflower) oil|bread crumbs|breadcrumbs)\b/.test(label) ||
    (/\bsugar\b/.test(label) && !/\b(?:no sugar|zero sugar|sugar free|reduced sugar)\b/.test(label))) return "dry";
  if (/\b(?:sauce cups?|napkins?|sporks?|foil|cling wrap)\s+(?:per|in)\b/.test(pack)) return "supplies";
  return "uncategorized";
}

export function effectiveCategory(product: Classifiable, preference?: ProductPreference) {
  return preference?.category ?? suggestCategory(product);
}

export function groupCategories<T>(values: T[], categoryFor: (value: T) => ProductCategory) {
  const groups = new Map<ProductCategory, T[]>();
  for (const value of values) {
    const category = categoryFor(value);
    const rows = groups.get(category) ?? [];
    rows.push(value);
    groups.set(category, rows);
  }
  return categoryOrder.flatMap(category => {
    const items = groups.get(category);
    return items ? [{ category, items }] : [];
  });
}
