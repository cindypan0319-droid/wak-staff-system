import { useRef, useState, type FormEvent } from "react";
import {
  archiveProductCategory, deactivateProducts, moveCategoryPosition, moveProductsToCategory, productsInCategory, saveProductCategory, setProductInactive,
} from "../../lib/supply/catalogue-controls";
import { catalogueCategories, categoryLabel, effectiveCategory, suggestCategory, type ProductCategory } from "../../lib/supply/categories";
import { canonical, decimal, key, type Data } from "../../lib/supply/model";
import { supplierNames } from "../../lib/supply/manual-products";
import { CatalogueProductEditor } from "./CatalogueProductEditor";
import { LocalDialog, PhotoImage, PhotoViewer } from "./PhotoGallery";
import type { Photo } from "../../lib/supply/photos";
import styles from "../../styles/Supply.module.css";

export function CatalogueManagement({ mode, data, store, busy, commit, shared, role }: {
  mode: "products" | "categories"; data: Data; store: string; busy: boolean;
  commit: (next: Data, message: string, onFailure?: (reason: string) => void) => Promise<boolean>;
  shared: boolean; role?: "OWNER" | "MANAGER";
}) {
  const [supplier, setSupplier] = useState("");
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState("");
  const [photo, setPhoto] = useState<Photo>();
  const [changing, setChanging] = useState<false | "new" | ProductCategory>(false);
  const [archiving, setArchiving] = useState<ProductCategory>();
  const [destination, setDestination] = useState<ProductCategory | "">("");
  const [batchDestination, setBatchDestination] = useState<ProductCategory | "">("");
  const [selected, setSelected] = useState<string[]>([]);
  const [notice, setNotice] = useState("");
  const [batchOpen, setBatchOpen] = useState(false);
  const [deactivationIds, setDeactivationIds] = useState<string[]>([]);
  const [reviewIds, setReviewIds] = useState<string[]>();
  const [batchError, setBatchError] = useState("");
  const savingBatch = useRef(false);
  const choices = catalogueCategories(data.productCategories);
  const archived = catalogueCategories(data.productCategories, true).filter(row => row.archived);
  const orderable = choices.filter(row => row.id !== "uncategorized");
  const category = changing && changing !== "new" ? choices.find(row => row.id === changing) : undefined;
  const products = data.catalog.products.filter(product => (!supplier || product.supplier === supplier) &&
    canonical([product.name, product.code, product.pack, data.productDetails?.[product.id]?.alias, data.productDetails?.[product.id]?.note]
      .filter(Boolean).join(" ")).includes(canonical(search)));
  const inactive = products.filter(product => product.inactive);
  const active = products.filter(product => !product.inactive);
  const allVisibleSelected = active.length > 0 && active.every(product => deactivationIds.includes(product.id));
  const reviewProducts = reviewIds?.flatMap(id => {
    const row = data.catalog.products.find(product => product.id === id);
    return row ? [row] : [];
  }) ?? [];
  const hasDraftLines = reviewProducts.some(product =>
    !!decimal(data.draft[key(store, product.supplier)]?.lines[product.id]?.qty ?? "", 3));
  const invalidReview = !!reviewIds && (reviewProducts.length !== reviewIds.length || reviewProducts.some(product => product.inactive));
  const edit = data.catalog.products.find(product => product.id === editing);
  async function update(next: () => Data, message: string, done?: () => void) {
    setNotice("");
    try {
      if (await commit(next(), message)) done?.();
    } catch (cause) { setNotice(cause instanceof Error ? cause.message : "保存失败，请刷新后重试。"); }
  }
  async function saveDeactivation() {
    if (!reviewIds || invalidReview || savingBatch.current || busy) return;
    savingBatch.current = true;
    setBatchError("");
    try {
      const ok = await commit(deactivateProducts(data, reviewIds), `已停用 ${reviewIds.length} 项商品。`, reason => {
        const conflict = /another device saved first|another device already saved|a different device saved a newer version/i.test(reason);
        setBatchError(conflict ? "采购目录已由其他设备更新，本次没有保存。勾选仍在此页，请核对后在新标签打开采购清单再试。"
          : `保存未完成，勾选已保留。原因：${reason}`);
      });
      if (ok) {
        setReviewIds(undefined);
        setDeactivationIds([]);
      }
    } catch (cause) {
      setBatchError(cause instanceof Error ? cause.message : "保存未完成，勾选已保留。");
    } finally {
      savingBatch.current = false;
    }
  }
  function changeCategory(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void update(() => saveProductCategory(data, category?.id ?? null, String(fields.get("name") ?? ""), String(fields.get("label") ?? "")),
      "分类已保存。", () => setChanging(false));
  }
  const optionList = (omit?: ProductCategory) => choices.filter(row => row.id !== omit).map(row =>
    <option key={row.id} value={row.id}>{row.label}</option>);
  const filter = <div className={styles.grid}>
    <label>按供应商查看<select aria-label="管理页供应商" value={supplier} onChange={e => setSupplier(e.target.value)}>
      <option value="">所有供应商</option>
      {supplierNames(data.catalog.products).map(name => <option key={name}>{name}</option>)}
    </select></label>
    <label>搜索商品<input aria-label="管理页搜索" type="search" value={search} onChange={e => setSearch(e.target.value)} /></label>
  </div>;
  return <>
    <section className={styles.card}>
      <h2>{mode === "products" ? "商品管理" : "管理分类"}</h2>
      {notice && <p role="alert" className={styles.error}>{notice}</p>}
      {mode === "products" ? <>
        {filter}
        <div className={styles.actions}><button type="button" disabled={busy} aria-expanded={batchOpen}
          onClick={() => setBatchOpen(open => !open)}>{batchOpen ? "收起批量停用" : "批量停用"}</button></div>
        {batchOpen && <section className={styles.line} aria-label="批量停用商品">
          <p>勾选不再采购的商品。可按供应商或名称筛选；切换筛选不会清除勾选。</p>
          <p role="status">已选 {deactivationIds.length} 项</p>
          <div className={styles.actions}>
            <button className={styles.primary} type="button" disabled={busy || !deactivationIds.length} onClick={() => {
              setBatchError("");
              setReviewIds(deactivationIds.slice());
            }}>核对停用名单</button>
            {(supplier || search.trim()) && <button type="button" disabled={busy || !active.length}
              onClick={() => {
                const visible = new Set(active.map(product => product.id));
                setDeactivationIds(ids => allVisibleSelected ? ids.filter(id => !visible.has(id)) : [...new Set([...ids, ...visible])]);
              }}>{allVisibleSelected ? "取消选择筛选结果" : "选择全部筛选结果"}</button>}
            {!!deactivationIds.length && <button type="button" disabled={busy} onClick={() => setDeactivationIds([])}>清除选择</button>}
          </div>
          {!active.length && <p>没有符合筛选条件的在用商品。</p>}
          {active.map(product => {
            const alias = data.productDetails?.[product.id]?.alias;
            return <div className={styles.line} key={product.id}>
              <label className={styles.check}><input type="checkbox" checked={deactivationIds.includes(product.id)} disabled={busy}
                aria-label={`选择停用：${product.name}${product.code ? ` · ${product.code}` : ""}`}
                onChange={e => {
                  const checked = e.target.checked;
                  setDeactivationIds(ids => checked ? [...new Set([...ids, product.id])] : ids.filter(id => id !== product.id));
                }} /> <strong>{alias || product.name}</strong></label>
              <small>{[product.supplier, product.code, alias ? product.name : "", product.pack].filter(Boolean).join(" · ")}</small>
            </div>;
          })}
        </section>}
        <h3>已停用商品</h3>
        <p>停用只影响日常采购。历史订单、发票、备注和照片不受影响。</p>
        {!inactive.length && <p>没有符合条件的已停用商品。</p>}
        {inactive.map(product => {
          const details = data.productDetails?.[product.id];
          const photos = data.productPhotos?.[product.id] ?? [];
          const cover = photos.find(item => item.id === details?.coverId) ?? photos[0];
          return <div className={styles.line} key={product.id}>
            {cover && <button type="button" className={styles.compactPhoto} aria-label={`查看照片：${product.name}`} onClick={() => setPhoto(cover)}>
              <PhotoImage photo={cover} /></button>}
            <strong>{details?.alias || product.name}</strong>
            <p>{[product.supplier, product.code, details?.alias ? product.name : "", product.pack].filter(Boolean).join(" · ")}</p>
            {details?.note && <p>{details.note}</p>}
            <div className={styles.actions}>
              <button type="button" disabled={busy} onClick={() => setEditing(product.id)}>编辑商品</button>
              <button type="button" disabled={busy} onClick={() => void update(() => setProductInactive(data, product.id, false), "商品已重新启用。")}>重新启用</button>
            </div>
          </div>;
        })}
      </> : <>
        <p>分类适用于所有供应商。修改人工分类不会改写订单快照。</p>
        <button type="button" disabled={busy} onClick={() => setChanging("new")}>＋ 新增分类</button>
        {changing && <form key={changing} onSubmit={changeCategory}>
          <div className={styles.grid}>
            <label>分类原名<input name="name" defaultValue={category?.name} required maxLength={70} /></label>
            <label>中文显示名（可选）<input name="label" defaultValue={category?.label} maxLength={70} /></label>
          </div>
          <div className={styles.actions}><button type="submit" disabled={busy}>保存分类</button>
            <button type="button" onClick={() => setChanging(false)}>取消</button></div>
        </form>}
        {choices.map(row => {
          const members = productsInCategory(data, row.id).length;
          const position = orderable.findIndex(item => item.id === row.id);
          return <div className={styles.line} key={row.id}>
            <strong>{row.label}</strong>{row.label !== row.name && <small> · {row.name}</small>}<small> · {members} 项</small>
            {row.id !== "uncategorized" && <div className={styles.actions}>
              <button type="button" disabled={busy} onClick={() => setChanging(row.id)}>重命名</button>
              <button type="button" disabled={busy || position <= 0} aria-label={`上移：${row.label}`}
                onClick={() => void update(() => moveCategoryPosition(data, row.id, -1), "分类顺序已保存。")}>上移</button>
              <button type="button" disabled={busy || position === orderable.length - 1} aria-label={`下移：${row.label}`}
                onClick={() => void update(() => moveCategoryPosition(data, row.id, 1), "分类顺序已保存。")}>下移</button>
              <button type="button" disabled={busy} onClick={() => { setArchiving(row.id); setDestination(""); }}>归档</button>
            </div>}
            {archiving === row.id && <div className={styles.card} aria-label="归档分类">
              {members > 0 ? <label>先迁移 {members} 项商品<select aria-label="归档迁移到" value={destination}
                onChange={e => setDestination(e.target.value as ProductCategory | "")}>
                <option value="">选择目标分类</option>{optionList(row.id)}
              </select></label> : <p>此分类没有商品。</p>}
              <p>历史快照保留原分类。归档不会删除任何商品。</p>
              <div className={styles.actions}><button type="button" disabled={busy || (members > 0 && !destination)}
                onClick={() => void update(() => archiveProductCategory(data, row.id, destination), "分类已归档。", () => setArchiving(undefined))}>
                确认归档</button>
                <button type="button" onClick={() => setArchiving(undefined)}>取消</button></div>
            </div>}
          </div>;
        })}
        {archived.length > 0 && <details><summary>已归档分类 · {archived.length}</summary>
          {archived.map(row => <p key={row.id}>{row.label} · {row.name}</p>)}
        </details>}
      </>}
    </section>
    {mode === "categories" && <section className={styles.card}>
      <h2>批量移动商品</h2>
      {filter}
      <div className={styles.grid}>
        <label>移动到<select aria-label="批量目标分类" value={batchDestination}
          onChange={e => setBatchDestination(e.target.value as ProductCategory | "")}>
          <option value="">选择目标分类</option>{optionList()}
        </select></label>
        <div className={styles.actions}>
          <button type="button" disabled={busy || !selected.length || !batchDestination} onClick={() => void update(
            () => moveProductsToCategory(data, selected, batchDestination as ProductCategory), `已移动 ${selected.length} 项商品。`, () => setSelected([]))}>
            移动已选 · {selected.length} 项</button>
          {selected.length > 0 && <button type="button" onClick={() => setSelected([])}>清除选择</button>}
        </div>
      </div>
      <p>切换筛选不会清除已选商品。分类建议不自动覆盖人工分类。</p>
      {!products.length && <p>没有匹配商品。</p>}
      {products.map(product => {
        const pref = data.productPreferences?.[product.id];
        const effective = effectiveCategory(product, pref, data.productCategories);
        const guess = suggestCategory(product);
        return <div className={styles.line} key={product.id}>
          <label className={styles.check}><input type="checkbox" aria-label={`选择商品：${product.name}`} checked={selected.includes(product.id)}
            onChange={e => setSelected(s => e.target.checked ? [...s, product.id] : s.filter(id => id !== product.id))} /> {product.name}</label>
          <small>{[product.supplier, product.code, product.pack, categoryLabel(effective, data.productCategories), product.inactive ? "已停用" : ""].filter(Boolean).join(" · ")}</small>
          {(effective === "supplies" || (!pref?.category && guess === "uncategorized")) && <p>
            {guess === "packaging" || guess === "cleaning" ? `建议：${categoryLabel(guess, data.productCategories)}` : "待人工判断分类"}
          </p>}
        </div>;
      })}
    </section>}
    {edit && <CatalogueProductEditor key={edit.id} {...{ data, store, busy, commit, role, shared }}
      supplier={edit.supplier} product={edit} onClose={() => setEditing("")} />}
    {photo && <PhotoViewer photo={photo} onClose={() => setPhoto(undefined)} />}
    {reviewIds && <LocalDialog title="核对停用名单" closeLabel="取消" closeDisabled={busy}
      onClose={() => { if (!savingBatch.current) setReviewIds(undefined); }}>
      <p>将停用以下 {reviewIds.length} 项商品。历史订单、发票、照片和备注保留。</p>
      {hasDraftLines && <p className={styles.ruleWarning}>部分商品仍在采购草稿中。已填数量会保留；移除该商品或重新启用后才能下单。</p>}
      <ul>{reviewProducts.map(product => <li key={product.id}>
        {product.name} · {[product.supplier, product.code, product.pack].filter(Boolean).join(" · ")}
        {product.inactive && " · 已停用"}
      </li>)}</ul>
      {invalidReview && <p role="alert">名单中有商品已停用或找不到。请取消后重新勾选。</p>}
      {batchError && <p role="alert" className={styles.error}>{batchError}</p>}
      <button className={styles.primary} type="button" disabled={busy || invalidReview}
        onClick={() => void saveDeactivation()}>{busy ? "正在保存…" : `确认停用 ${reviewIds.length} 项`}</button>
    </LocalDialog>}
  </>;
}
