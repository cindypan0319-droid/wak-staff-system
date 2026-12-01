import type { Data } from "./model";
import { canonical } from "./model.ts";
import { catalogueCategories, effectiveCategory, type ProductCategory, type ProductCategoryDefinition } from "./categories.ts";

export function setProductInactive(data: Data, productId: string, inactive: boolean) {
  const product = data.catalog.products.find(row => row.id === productId);
  if (!product) throw new Error("找不到该商品，请刷新后重试。");
  return { ...data, catalog: { ...data.catalog, products: data.catalog.products.map(row =>
    row.id === productId ? { ...row, inactive } : row) } };
}

export function deactivateProducts(data: Data, productIds: readonly string[]) {
  const ids = new Set(productIds);
  const available = data.catalog.products.filter(row => ids.has(row.id) && !row.inactive);
  if (!ids.size || ids.size !== productIds.length || available.length !== ids.size)
    throw new Error("名单中有找不到、重复或已停用的商品。请核对后再保存；本次未停用任何商品。");
  return { ...data, catalog: { ...data.catalog, products: data.catalog.products.map(row =>
    ids.has(row.id) ? { ...row, inactive: true } : row) } };
}

export function productsInCategory(data: Data, id: ProductCategory) {
  return data.catalog.products.filter(product => effectiveCategory(product, data.productPreferences?.[product.id], data.productCategories) === id);
}

export function moveProductsToCategory(data: Data, ids: string[], destination: ProductCategory) {
  if (!catalogueCategories(data.productCategories).some(row => row.id === destination)) throw new Error("目标分类已归档或不存在。");
  const eligible = new Set(data.catalog.products.map(product => product.id));
  if (!ids.length || ids.some(id => !eligible.has(id))) throw new Error("请重新选择要移动的商品。");
  const productPreferences = { ...data.productPreferences };
  for (const id of ids) productPreferences[id] = { ...productPreferences[id], category: destination };
  return { ...data, productPreferences };
}

export function saveProductCategory(data: Data, id: ProductCategory | null, name: string, label: string) {
  name = name.trim(); label = label.trim() || name;
  if (!name || name.length > 70 || label.length > 70) throw new Error("请输入分类名称（最多 70 个字符）。");
  const all = catalogueCategories(data.productCategories, true);
  if (all.some(row => row.id !== id && (canonical(row.name) === canonical(name) || canonical(row.label) === canonical(label)))) {
    throw new Error("已存在同名分类。");
  }
  const original = all.find(row => row.id === id);
  if (id && (!original || original.archived || id === "uncategorized")) throw new Error("该分类不能重命名。");
  const next: ProductCategoryDefinition = { id: id ?? `custom-${crypto.randomUUID()}`, name, label,
    position: original?.position ?? Math.max(...all.map(row => row.position)) + 1 };
  return { ...data, productCategories: [...(data.productCategories ?? []).filter(row => row.id !== next.id), next] };
}

export function moveCategoryPosition(data: Data, id: ProductCategory, offset: -1 | 1) {
  const rows = catalogueCategories(data.productCategories).filter(row => row.id !== "uncategorized");
  const ix = rows.findIndex(row => row.id === id), target = ix + offset;
  if (ix < 0 || target < 0 || target >= rows.length) return data;
  [rows[ix], rows[target]] = [rows[target], rows[ix]];
  const archived = catalogueCategories(data.productCategories, true).filter(row => row.archived);
  return { ...data, productCategories: [...rows.map((row, n) => ({ ...row, position: n })), ...archived] };
}

export function archiveProductCategory(data: Data, id: ProductCategory, destination: ProductCategory | "") {
  const row = catalogueCategories(data.productCategories).find(cat => cat.id === id);
  if (!row || id === "uncategorized") throw new Error("该分类不能归档。");
  const products = productsInCategory(data, id);
  if (products.length && (!destination || destination === id)) throw new Error("请先选择商品迁移到哪个分类。");
  const next = products.length ? moveProductsToCategory(data, products.map(product => product.id), destination as ProductCategory) : data;
  return { ...next, productCategories: [...(next.productCategories ?? []).filter(cat => cat.id !== id), { ...row, archived: true }] };
}
