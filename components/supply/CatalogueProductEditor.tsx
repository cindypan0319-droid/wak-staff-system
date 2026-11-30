import { useState } from "react";
import { categories, categoryOrder, type ProductCategory } from "../../lib/supply/categories";
import { canonical, key, priceFor, type Data } from "../../lib/supply/model";
import type { Product } from "../../lib/supply/catalog";
import { findProductDuplicate, supplierNames, validateManualProduct, type ProductInput } from "../../lib/supply/manual-products";
import { ProductDetailsEditor } from "./ProductDetails";
import type { Commit } from "./SupplyOrder";
import styles from "../../styles/Supply.module.css";

export function CatalogueProductEditor({ data, store, supplier, product, busy, commit, onClose, onSaved }: {
  data: Data; store: string; supplier: string; product?: Product; busy: boolean; commit: Commit;
  onClose: () => void; onSaved?: (supplier: string) => void;
}) {
  const suppliers = supplierNames(data.catalog.products);
  const currentPrice = product ? priceFor(data, store, product) : null;
  const audited = !!product && data.history.some(record => record.productId === product.id && record.store === store);
  const [input, setInput] = useState<ProductInput>(() => ({
    id: product?.id ?? crypto.randomUUID(), supplier: product?.supplier ?? supplier,
    code: product?.code ?? "", name: product?.name ?? "", pack: product?.pack ?? "", unit: product?.unit ?? "",
    step: product?.step ?? "1", amount: currentPrice?.amount ?? "", currency: currentPrice?.currency ?? product?.referenceTerms?.currency ?? "",
    basis: currentPrice?.basis ?? product?.referenceTerms?.basis ?? "unknown", effective: currentPrice?.effective ?? "", inactive: !!product?.inactive,
  }));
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
      {product ? <p>供应商 / Supplier <strong>{product.supplier}</strong></p> : <>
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
      <label>Product name<input maxLength={200} value={input.name} onChange={event => change({ name: event.target.value })} /></label>
      <label>Product SKU (optional)<input maxLength={80} value={input.code} onChange={event => change({ code: event.target.value })} /></label>
      <label>Product category<select aria-label="Product catalogue category" value={category} onChange={event => {
        setCategory(event.target.value as ProductCategory | ""); setDirty(true);
      }}><option value="">Automatic suggestion</option>
        {categoryOrder.map(value => <option value={value} key={value}>{categories[value]}</option>)}
      </select></label>
      <label>Pack / specification<input maxLength={160} value={input.pack} onChange={event => change({ pack: event.target.value })} /></label>
      <label>Purchase unit<input maxLength={40} value={input.unit} placeholder="e.g. BAG, CTN or KG" onChange={event => change({ unit: event.target.value })} /></label>
      <label>Quantity increment<input inputMode="decimal" value={input.step} onChange={event => change({ step: event.target.value })} /></label>
      <label>Reference price<input inputMode="decimal" disabled={audited} placeholder="Unknown if blank" value={input.amount} onChange={event => change({ amount: event.target.value })} /></label>
      <label>Reference currency<input maxLength={3} disabled={audited} placeholder="e.g. AUD" value={input.currency} onChange={event => change({ currency: event.target.value })} /></label>
      <label>Reference GST basis<select aria-label="Reference GST basis" value={input.basis} disabled={audited} onChange={event => change({ basis: event.target.value as ProductInput["basis"] })}>
        <option value="unknown">Unknown</option><option value="net">Ex GST</option><option value="gross">Incl GST</option>
      </select></label>
      <label>Price effective date (optional)<input type="date" disabled={audited} value={input.effective} onChange={event => change({ effective: event.target.value })} /></label>
    </div>
    {audited && <p>The current price comes from an approved invoice. Use invoice review for price changes.</p>}
    {product && <label className={styles.check}><input type="checkbox" checked={input.inactive} onChange={event => change({ inactive: event.target.checked })} /> Make product inactive</label>}
    {duplicate?.type === "code" && <p role="alert">This supplier already has SKU {duplicate.product.code}: {duplicate.product.name}.</p>}
    {duplicate?.type === "possible" && <>
      <p>Possible duplicate: {duplicate.product.name} · {duplicate.product.pack || "Pack unconfirmed"}.</p>
      <label className={styles.check}><input type="checkbox" checked={ack} onChange={event => setAck(event.target.checked)} /> Save as a separate product</label>
    </>}
  </fieldset>;
  return <ProductDetailsEditor product={product} title={product ? "编辑采购商品 / Edit catalogue product" : "＋添加商品 / Add product"}
    initial={product ? data.productDetails?.[product.id] : undefined} initialPhotos={product ? data.productPhotos?.[product.id] : undefined}
    busy={busy} extraFields={fields} extraDirty={dirty} onClose={onClose} showPhotosFirst={false}
    onSave={async (details, photos) => {
      if (duplicate?.type === "code") throw new Error("Choose a different SKU. The existing product has been kept.");
      if (duplicate?.type === "possible" && !ack) throw new Error("Review the possible duplicate and confirm if you want to save a separate product.");
      const preserveOldZero = !!currentPrice && /^0+(\.0+)?$/.test(currentPrice.amount) &&
        input.amount === currentPrice.amount && input.currency === (currentPrice.currency ?? "") && input.basis === currentPrice.basis;
      const keepPrice = audited || preserveOldZero;
      const updated = validateManualProduct({ ...input, supplier: supplierValue }, product, keepPrice);
      const products = product ? data.catalog.products.map(row => row.id === updated.id ? updated : row) : [...data.catalog.products, updated];
      const prices = { ...data.prices };
      if (!keepPrice) delete prices[key(store, updated.id)];
      const ok = await commit({
        ...data, catalog: { ...data.catalog, products }, prices,
        productDetails: { ...data.productDetails, [updated.id]: details },
        productPhotos: { ...data.productPhotos, [updated.id]: photos },
        productPreferences: { ...data.productPreferences, [updated.id]: { ...data.productPreferences?.[updated.id], category: category || undefined } },
      }, product ? "Product updated in this browser." : "Product added to the supplier catalogue.");
      if (ok) onSaved?.(updated.supplier);
      return ok;
    }} />;
}
