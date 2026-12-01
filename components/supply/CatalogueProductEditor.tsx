import { useState } from "react";
import { purchaseCategoryLabels, categoryOrder, type ProductCategory } from "../../lib/supply/categories";
import { canonical, key, priceFor, type Data } from "../../lib/supply/model";
import type { Product } from "../../lib/supply/catalog";
import { findProductDuplicate, supplierNames, validateManualProduct, type ProductInput } from "../../lib/supply/manual-products";
import { ProductDetailsEditor } from "./ProductDetails";
import type { Commit } from "./SupplyOrder";
import styles from "../../styles/Supply.module.css";

export function CatalogueProductEditor({ data, store, supplier, product, busy, commit, onClose, onSaved, role, shared, photosFirst }: {
  data: Data; store: string; supplier: string; product?: Product; busy: boolean; commit: Commit;
  onClose: () => void; onSaved?: (supplier: string) => void; role?: "OWNER" | "MANAGER"; shared?: boolean; photosFirst?: boolean;
}) {
  const suppliers = supplierNames(data.catalog.products);
  const currentPrice = product ? priceFor(data, store, product) : null;
  const audited = !!product && data.history.some(record => record.productId === product.id && record.store === store);
  const restrictedPrice = !!product && role === "MANAGER";
  const lockExistingPrice = audited || restrictedPrice || (!!product && !!shared);
  const [initialInput] = useState<ProductInput>(() => ({
    id: product?.id ?? crypto.randomUUID(), supplier: product?.supplier ?? supplier,
    code: product?.code ?? "", name: product?.name ?? "", pack: product?.pack ?? "", unit: product?.unit ?? "",
    step: product?.step ?? "1", amount: currentPrice?.amount ?? "", currency: currentPrice?.currency ?? product?.referenceTerms?.currency ?? "",
    basis: currentPrice?.basis ?? product?.referenceTerms?.basis ?? "unknown", effective: currentPrice?.effective ?? "", inactive: !!product?.inactive,
  }));
  const [input, setInput] = useState(initialInput);
  const [newSupplier, setNewSupplier] = useState(!product && !suppliers.length);
  const [newName, setNewName] = useState("");
  const [category, setCategory] = useState<ProductCategory | "">(product ? data.productPreferences?.[product.id]?.category ?? "" : "");
  const [dirty, setDirty] = useState(false);
  const [ack, setAck] = useState(false);
  const supplierValue = newSupplier ? suppliers.find(name => canonical(name) === canonical(newName)) ?? newName : input.supplier;
  const duplicate = input.name.trim() && supplierValue.trim()
    ? findProductDuplicate(data.catalog.products, { ...input, supplier: supplierValue }, product) : null;
  function change(patch: Partial<ProductInput>) {
    setInput({ ...input, ...patch }); setDirty(true); setAck(false);
  }
  const fields = <fieldset disabled={busy}>
    <div className={styles.grid}>
      {product ? <p>供应商：<strong>{product.supplier}</strong></p> : <>
        <label>商品供应商 / Product supplier<select aria-label="Product supplier" value={newSupplier ? "__new__" : input.supplier}
          onChange={event => { setNewSupplier(event.target.value === "__new__"); change({ supplier: event.target.value }); }}>
          <option value="">Choose supplier</option>
          {suppliers.map(name => <option key={name}>{name}</option>)}
          <option value="__new__">＋ New supplier / 新建供应商</option>
        </select></label>
        {newSupplier && <label>New supplier name<input maxLength={100} value={newName} onChange={event => {
          setNewName(event.target.value); setDirty(true); setAck(false);
        }} /></label>}
      </>}
      <label>原商品名称<input maxLength={200} value={input.name} onChange={event => change({ name: event.target.value })} /></label>
      <label>商品编码（可选）<input maxLength={80} value={input.code} onChange={event => change({ code: event.target.value })} /></label>
      <label>分类<select aria-label="分类" value={category} onChange={event => {
        setCategory(event.target.value as ProductCategory | ""); setDirty(true);
      }}><option value="">自动分类</option>
        {categoryOrder.map(value => <option value={value} key={value}>{purchaseCategoryLabels[value]}</option>)}
      </select></label>
      <label>规格<input maxLength={160} value={input.pack} onChange={event => change({ pack: event.target.value })} /></label>
      <label>购买单位<input maxLength={40} value={input.unit} disabled={!!shared && !!currentPrice} placeholder="例如 BAG、CTN 或 KG" onChange={event => change({ unit: event.target.value })} /></label>
      <label>购买数量步长<input inputMode="decimal" value={input.step} onChange={event => change({ step: event.target.value })} /></label>
      <label>参考单价<input inputMode="decimal" disabled={lockExistingPrice} placeholder="留空为未知" value={input.amount} onChange={event => change({ amount: event.target.value })} /></label>
      <label>币种<input maxLength={3} disabled={lockExistingPrice} placeholder="例如 AUD" value={input.currency} onChange={event => change({ currency: event.target.value })} /></label>
      <label>GST 口径<select aria-label="GST 口径" value={input.basis} disabled={lockExistingPrice} onChange={event => change({ basis: event.target.value as ProductInput["basis"] })}>
        <option value="unknown">待确认</option><option value="net">未含 GST</option><option value="gross">含 GST</option>
      </select></label>
      <label>价格生效日期（可选）<input type="date" disabled={lockExistingPrice} value={input.effective} onChange={event => change({ effective: event.target.value })} /></label>
    </div>
    {restrictedPrice ? <p>现有商品的参考价格仅店主可修改。</p> : shared && product ? <p>现有参考价及其单位请通过「编辑价格」审核并保留历史。</p> :
      audited && <p>当前价格来自已审核发票，请在发票审核中调整。</p>}
    {product && <label className={styles.check}><input type="checkbox" checked={input.inactive} onChange={event => change({ inactive: event.target.checked })} /> 停用商品</label>}
    {duplicate?.type === "code" && <p role="alert">This supplier already has SKU {duplicate.product.code}: {duplicate.product.name}.</p>}
    {duplicate?.type === "possible" && <>
      <p>Possible duplicate: {duplicate.product.name} · {duplicate.product.pack || "Pack unconfirmed"}.</p>
      <label className={styles.check}><input type="checkbox" checked={ack} onChange={event => setAck(event.target.checked)} /> Save as a separate product</label>
    </>}
  </fieldset>;
  return <ProductDetailsEditor product={product} title={product ? "编辑商品" : "添加商品"}
    initial={product ? data.productDetails?.[product.id] : undefined} initialPhotos={product ? data.productPhotos?.[product.id] : undefined}
    busy={busy} extraFields={product ? <details><summary>采购资料与分类</summary>{fields}</details> : fields}
    extraDirty={dirty} onClose={onClose} showPhotosFirst={!!photosFirst} shared={shared}
    onSave={async (details, photos) => {
      if (duplicate?.type === "code") throw new Error("Choose a different SKU. The existing product has been kept.");
      if (duplicate?.type === "possible" && !ack) throw new Error("Review the possible duplicate and confirm if you want to save a separate product.");
      const priceEdited = (["amount", "currency", "basis", "effective"] as const).some(field => input[field] !== initialInput[field]);
      const keepPrice = !!product && (lockExistingPrice || !priceEdited);
      // Editing photos, aliases, notes or category must not alter or re-validate old catalogue fields.
      const updated = product && JSON.stringify(initialInput) === JSON.stringify(input) ? product :
        validateManualProduct({ ...input, supplier: supplierValue }, product, keepPrice);
      const products = product ? data.catalog.products.map(row => row.id === updated.id ? updated : row) : [...data.catalog.products, updated];
      const prices = { ...data.prices };
      if (!keepPrice) delete prices[key(store, updated.id)];
      const ok = await commit({
        ...data, catalog: { ...data.catalog, products }, prices,
        productDetails: { ...data.productDetails, [updated.id]: details },
        productPhotos: { ...data.productPhotos, [updated.id]: photos },
        productPreferences: { ...data.productPreferences, [updated.id]: { ...data.productPreferences?.[updated.id], category: category || undefined } },
      }, product ? "商品资料已保存。" : "商品已添加。");
      if (ok) onSaved?.(updated.supplier);
      return ok;
    }} />;
}
