// Shared selectors for the local procurement browser smoke tests.
export const catalogue = page => page.getByRole("region", { name: "商品清单", exact: true });
export const product = (page, sku) => catalogue(page).locator(`article[data-product-code=${JSON.stringify(sku)}]`);
export const draftItem = (page, sku) => page.locator(`article[data-draft-code=${JSON.stringify(sku)}]`);
const tabNames = {
  Import: "导入 Excel", "Supply List": "采购清单", "Purchase History": "采购记录", Invoices: "发票",
  "Stock & Reorder": "库存与补货", "Cost Preview": "成本预览", "Product Backup": "商品备份", "Full Backup": "完整备份",
  "Catalogue Products": "商品管理", "Catalogue Categories": "管理分类",
};
const moreTabs = new Set(["Import", "Stock & Reorder", "Cost Preview", "Product Backup", "Full Backup", "Catalogue Products", "Catalogue Categories"]);
const actionNames = {
  "Save draft": "保存草稿", "Copy list": "复制清单", "Mark as ordered": "已发送，标记下单",
  "生成订购邮件 / Generate order email": "生成订购邮件", "Regenerate order email": "重新生成邮件",
  "复制主题 / Copy subject": "复制主题", "复制正文 / Copy body": "复制正文",
  "Open supplier website ↗": "打开供应商网站 ↗", "Save supplier profile": "保存供应商",
  "保存商品资料 / Save product details": "保存商品", "Discard product edits": "放弃修改", "＋添加商品 / Add product": "＋添加商品",
};
export const action = (page, name) => page.getByRole("button", { name: actionNames[name] ?? name, exact: typeof name === "string" });
export async function openDetails(page, text) {
  const summary = page.locator("summary").filter({ hasText: text }).first();
  if (!(await summary.evaluate(node => node.parentElement.open))) await summary.click();
}
export async function go(page, name) {
  if (moreTabs.has(name)) await openDetails(page, /^更多$/);
  await action(page, tabNames[name]).click();
}
export async function editProduct(page, sku, purchaseFields = false) {
  await product(page, sku).getByLabel(/^商品操作：/).click();
  await action(product(page, sku), "编辑商品").click();
  if (purchaseFields) await openDetails(page.getByRole("dialog", { name: "编辑商品" }), /^采购资料与分类$/);
}
export async function editSupplier(page) {
  await openDetails(page, /^供应商详情$/);
  await action(page, "编辑供应商").click();
}
export const deliveryButton = page => page.getByRole("button", { name: /^(选择希望送货日期|希望送货日期：)/ });
export async function chooseDelivery(page, date) {
  await deliveryButton(page).click();
  const calendar = page.getByRole("dialog", { name: "选择希望送货日期" });
  const target = calendar.getByRole("button", { name: new RegExp("^" + date) });
  for (let tries = 0; tries < 3 && !(await target.count()); tries++)
    await calendar.getByRole("button", { name: "下个月" }).click();
  await target.click();
}
export async function note(page, sku, draft = false) {
  const region = draft ? draftItem(page, sku) : product(page, sku);
  const field = region.locator('input[aria-label^="' + (draft ? "草稿备注：" : "本次订单备注：") + '"]');
  if (!(await field.isVisible())) {
    if (!draft) await region.getByLabel(/^商品操作：/).click();
    await region.getByRole("button", { name: draft ? /^(编辑)?备注$/ : /^(编辑|添加)本次备注$/ }).click();
  }
  return field;
}
const labels = {
  Supplier: "供应商", "Search products": "搜索商品", "Order note": "整单备注",
  "Order number (optional)": "订单号（可选）", "Order email subject": "邮件主题", "Order email body": "邮件正文", "Order email recipient": "收件人",
  "中文别名 / Chinese alias": "中文别名", "长期商品备注 / Long-term product note": "长期商品备注", "选择商品照片 / Choose product photos files": "选择商品照片 files",
  "Product name": "原商品名称", "Product SKU (optional)": "商品编码（可选）", "Pack / specification": "规格",
  "Product catalogue category": "分类", "Quantity increment": "每次加减数量",
  "Reference currency": "币种", "Reference GST basis": "GST 口径", "Reference price": "参考单价",
};
export function field(page, name) {
  if (Object.hasOwn(labels, name)) return page.getByLabel(labels[name], { exact: true });
  if (name.startsWith("Quantity ")) return product(page, name.slice(9)).getByRole("textbox", { name: /^数量：/ });
  if (name.startsWith("Draft quantity ")) return draftItem(page, name.slice(15)).getByRole("textbox", { name: /^草稿数量：/ });
  return page.getByLabel(name, { exact: true });
}
