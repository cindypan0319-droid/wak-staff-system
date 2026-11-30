import { useEffect, useRef, useState } from "react";
import type { Price, Product } from "../../lib/supply/catalog";
import { decimal, decimalText, emptyDraft, estimate, key, lineSubtotal, money, priceFor, quantity, selectedLines, snapshot, validDate, type Data, type Draft } from "../../lib/supply/model";
import { minimumOrderBlocks, orderRuleMessages, profileSummary } from "../../lib/supply/delivery";
import { load } from "../../lib/supply/local-store";
import { emailFingerprint, makeOrderEmail, missingEmailDetails, orderReference, type OrderEmailSnapshot } from "../../lib/supply/order-email";
import { categories, categoryOrder, effectiveCategory, groupCategories, type ProductCategory, type ProductPreference } from "../../lib/supply/categories";
import { compareProducts, purchaseFrequency, type ProductSort } from "../../lib/supply/frequency";
import { uniqueOrders } from "../../lib/supply/stock";
import { SupplierRules } from "./SupplierRules";
import { ProductDetailsEditor } from "./ProductDetails";
import { PhotoImage, PhotoViewer } from "./PhotoGallery";
import type { Photo } from "../../lib/supply/photos";
import styles from "../../styles/Supply.module.css";
import { CatalogueProductEditor } from "./CatalogueProductEditor";

export type Commit = (next: Data, message: string) => Promise<boolean>;
export function SupplyOrder({ data, store, supplier, draft, dirty, busy, commit, onEdit, onSaved, onStatus, shared, readVersion }: {
  data: Data; store: string; supplier: string; draft: Draft; dirty: boolean; busy: boolean;
  commit: Commit; onEdit: (value: Draft) => void; onSaved: () => void; onStatus: (message: string) => void;
  shared?: boolean; readVersion?: () => Promise<number>;
}) {
  const [query, setQuery] = useState("");
  const [only, setOnly] = useState(false);
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [categoryFilter, setCategoryFilter] = useState<ProductCategory | "all">("all");
  const [sort, setSort] = useState<ProductSort>("frequent");
  const [period, setPeriod] = useState(90);
  const [editor, setEditor] = useState<{ id: string; photosFirst: boolean }>();
  const [catalogueEditId, setCatalogueEditId] = useState<string>();
  const [showInactive, setShowInactive] = useState(false);
  const [viewer, setViewer] = useState<Photo>();
  const scope = key(store, supplier);
  const methodKey = key(supplier);
  const [copied, setCopied] = useState("");
  const [includePrices, setIncludePrices] = useState(false);
  const [email, setEmail] = useState<{ key: string; value: OrderEmailSnapshot }>();
  const [emailCopy, setEmailCopy] = useState<{ field: "subject" | "body"; fingerprint: string }>();
  const [localTime, setLocalTime] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setLocalTime(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const selected = selectedLines(data, store, supplier, draft);
  const totals = estimate(selected);
  const preferences = data.productPreferences;
  const categoryFor = (p: Product) => effectiveCategory(p, preferences?.[p.id]);
  const allSupplierProducts = data.catalog.products.filter(p => p.supplier === supplier);
  const supplierProducts = allSupplierProducts.filter(p => !p.inactive);
  const inactiveProducts = allSupplierProducts.filter(p => p.inactive).sort((a, b) => a.name.localeCompare(b.name));
  const editingProduct = allSupplierProducts.find(product => product.id === editor?.id);
  const catalogueProduct = allSupplierProducts.find(product => product.id === catalogueEditId);
  const availableCategories = new Set(supplierProducts.map(categoryFor));
  const activeCategory = categoryFilter === "all" || availableCategories.has(categoryFilter) ? categoryFilter : "all";
  const stats = purchaseFrequency(uniqueOrders(data, store, supplier), localTime, period);
  const picked = new Set(selected.map(line => line.id));
  const products = supplierProducts.filter(p => (!only || picked.has(p.id)) &&
    (!favoritesOnly || preferences?.[p.id]?.favorite) &&
    (activeCategory === "all" || categoryFor(p) === activeCategory) &&
    [p.name, p.description, p.code, p.unit, p.pack, data.productDetails?.[p.id]?.alias, data.productDetails?.[p.id]?.note]
      .join(" ").normalize("NFKC").toLowerCase().includes(query.normalize("NFKC").trim().toLowerCase()));
  const frequent = products.filter(p => !!stats.get(p.id)?.count90)
    .sort((a, b) => compareProducts(a, b, stats, "frequent")).slice(0, 6);
  const productGroups = groupCategories(products.sort((a, b) => compareProducts(a, b, stats, sort, preferences)), categoryFor);
  const selectedGroups = groupCategories(selected.slice().sort((a, b) => compareProducts(a, b, stats, "name")), categoryFor);
  const invalid = selected.some(p => !quantity(p.qty, p.step));
  const hasInactive = selected.some(p => p.inactive);
  const savedMethod = data.methods[methodKey];
  const requestedDate = draft.requestedDelivery ?? "";
  const hints = orderRuleMessages(savedMethod, selected, requestedDate, localTime);
  const blocks = minimumOrderBlocks(savedMethod, selected, requestedDate, localTime);
  const cannotOrder = !selected.length || invalid || hasInactive || !!blocks.length || (!!requestedDate && !validDate(requestedDate));
  const fingerprint = emailFingerprint(draft, selected, savedMethod);
  const currentFingerprint = useRef(fingerprint);
  useEffect(() => { currentFingerprint.current = fingerprint; }, [fingerprint]);
  const emailStale = !!email && (email.key !== fingerprint || email.value.includePrices !== includePrices);
  const activeEmail = email && !cannotOrder && !emailStale ? email.value : undefined;
  const emailMissing = activeEmail ? missingEmailDetails(activeEmail, draft, savedMethod) : [];
  async function verifyOrdering() {
    const current = readVersion ? data : await load();
    if ((readVersion ? await readVersion() : current.version) !== data.version) throw new Error("A different tab or device updated this workspace. Copy unsaved edits and reload before ordering.");
    if (currentFingerprint.current !== fingerprint) throw new Error("The draft changed. Review it before continuing.");
    const blockers = minimumOrderBlocks(current.methods[methodKey], selectedLines(current, store, supplier, draft), requestedDate, new Date());
    if (blockers.length) throw new Error(blockers.join(" "));
    if (cannotOrder) throw new Error("Check selected products, quantities and the requested date before ordering.");
    return current;
  }
  function editLine(id: string, qty: string, note: string) {
    onEdit({ ...draft, lines: { ...draft.lines, [id]: { qty, note } } });
  }
  async function saveDraft() {
    if (invalid) { onStatus("Correct the highlighted quantities before saving."); return; }
    if (requestedDate && !validDate(requestedDate)) { onStatus("Enter a valid requested delivery date."); return; }
    if (await commit({ ...data, draft: { ...data.draft, [scope]: draft } }, "Draft saved.")) onSaved();
  }
  async function order() {
    try {
      await verifyOrdering();
      if (emailStale) throw new Error("Regenerate the order email before marking this order as placed.");
      if (email && (!activeEmail?.subject.trim() || !activeEmail.body.trim())) throw new Error("Complete the email subject and body before marking this order as placed.");
      const placedAt = new Date();
      const record = { ...snapshot(data, store, supplier, draft, crypto.randomUUID(), placedAt.toISOString()), email: activeEmail };
      if (await commit({ ...data, orders: [record, ...data.orders], draft: { ...data.draft, [scope]: emptyDraft() } }, "Order snapshot saved.")) {
        setLocalTime(placedAt);
        setEmail(undefined);
        setEmailCopy(undefined);
        setCopied("");
        onSaved();
      }
    } catch (error) { onStatus((error as Error).message); }
  }
  async function copy() {
    try { await verifyOrdering(); } catch (error) { onStatus((error as Error).message); return; }
    try { await navigator.clipboard.writeText(orderListText()); onStatus("Order list copied."); }
    catch { setCopied(fingerprint); onStatus("Clipboard unavailable. Copy the list below manually."); }
  }
  const orderListText = () => {
    const heading = [`${supplier} — ${store}`, requestedDate && `Requested delivery date: ${requestedDate}`].filter(Boolean).join("\n");
    const blocks = selectedGroups.map(({ category, items }) => [
      categories[category], ...items.map(p => [`${p.qty} ${p.unit ?? "[unit unconfirmed]"}`, p.code, p.name, p.pack, p.note].filter(Boolean).join(" · ")),
    ].join("\n"));
    return [heading, ...blocks, draft.note].filter(Boolean).join("\n\n");
  };
  async function generateEmail() {
    try {
      await verifyOrdering();
      const reference = orderReference(draft.orderNumber, new Date(), () => crypto.randomUUID());
      const updated = { ...draft, orderNumber: reference };
      if (reference !== draft.orderNumber) onEdit(updated);
      setEmail({ key: emailFingerprint(updated, selected, savedMethod), value: makeOrderEmail(supplier, updated, selected, savedMethod, includePrices) });
      setEmailCopy(undefined);
      onStatus("Email preview ready. Nothing has been sent or marked ordered.");
    } catch (error) { onStatus((error as Error).message); }
  }
  async function copyEmail(field: "subject" | "body") {
    if (!activeEmail?.[field].trim()) return;
    try { await verifyOrdering(); } catch (error) { onStatus((error as Error).message); return; }
    try {
      await navigator.clipboard.writeText(activeEmail[field]);
      onStatus(field === "subject" ? "Email subject copied." : "Email body copied.");
    } catch {
      setEmailCopy({ field, fingerprint });
      onStatus(`Clipboard unavailable. Copy the email ${field} manually.`);
    }
  }
  function savePreference(id: string, patch: ProductPreference) {
    void commit({ ...data, productPreferences: { ...preferences, [id]: { ...preferences?.[id], ...patch } } }, "Product preference saved in this browser.");
  }
  function renderProduct(p: Product, compact = false) {
    const line = draft.lines[p.id] ?? { qty: "", note: "" };
    const price = priceFor(data, store, p);
    const qty = quantity(line.qty, p.step);
    const step = decimal(p.step, 3)!;
    const stat = stats.get(p.id);
    const preference = preferences?.[p.id];
    const details = data.productDetails?.[p.id];
    const photos = data.productPhotos?.[p.id] ?? [];
    const cover = photos.find(photo => photo.id === details?.coverId) ?? photos[0];
    const productLabel = p.code || p.name;
    const starLabel = `${preference?.favorite ? "Unstar" : "Star"} ${p.code} ${p.name}`;
    return <article key={p.id} className={styles.product} aria-label={p.name}>
      <div className={styles.productInfo}>
        <div className={styles.productMedia}>
          {cover ? <button className={styles.photoButton} type="button" aria-label={`View product photo ${productLabel}`} onClick={() => setViewer(cover)}>
            <PhotoImage photo={cover} />
          </button> : <button className={styles.photoButton} type="button" aria-label={`Add photos ${productLabel}`}
            onClick={() => setEditor({ id: p.id, photosFirst: true })}>添加照片<br />Add photos</button>}
        </div>
        <div>
        {details?.alias && <p><strong className={styles.productAlias}>{details.alias}</strong></p>}
        <div className={styles.productTitle}><button className={styles.star} type="button" aria-label={starLabel}
          aria-pressed={!!preference?.favorite} title={starLabel} onClick={() => savePreference(p.id, { favorite: !preference?.favorite })}>
          {preference?.favorite ? "★" : "☆"}
        </button><strong>{p.name}</strong></div>
        <p>{[p.code, p.unit ?? "Unit unconfirmed", p.pack].filter(Boolean).join(" · ")}</p>
        <small>{price ? `${price.amount} ${price.currency ?? "(currency unconfirmed)"} · ${price.basis} GST basis` : "Price unknown"}</small>
        <p><small>{categories[categoryFor(p)]}{preference?.category ? " · Manual" : " · Suggested"}</small></p>
        <p><small>Last ordered: {stat?.lastDate ?? "No orders yet"} · {stat?.count ?? 0} in {period} days{compact && period !== 90 ? ` · ${stat?.count90 ?? 0} in 90 days` : ""}</small></p>
        {details?.note && (details.note.length <= 100 && !details.note.includes("\n") ? <p className={styles.productNote}>{details.note}</p> :
          <details><summary>{details.note.replace(/\s+/g, " ").slice(0, 95)}…</summary><p className={styles.productNote}>{details.note}</p></details>)}
        </div>
      </div>
      <div className={styles.stepper}>
        <button type="button" aria-label={`Decrease ${productLabel}`} onClick={() => editLine(p.id, decimalText(qty && qty >= step ? qty - step : 0n, 3), line.note)}>−</button>
        <input aria-label={`Quantity ${productLabel}`} inputMode="decimal" value={line.qty} aria-invalid={qty === null} onChange={e => editLine(p.id, e.target.value, line.note)} placeholder="0" />
        <button type="button" aria-label={`Increase ${productLabel}`} onClick={() => editLine(p.id, decimalText((qty ?? 0n) + step, 3), line.note)}>+</button>
      </div>
      {qty === null && <small className={styles.error}>Use non-negative multiples of {p.step}.</small>}
      <div className={`${styles.full} ${styles.actions}`}>
        {cover && <button type="button" aria-label={`Add photos ${productLabel}`} onClick={() => setEditor({ id: p.id, photosFirst: true })}>添加照片 / Add photos</button>}
        <button type="button" aria-label={`Edit product details ${productLabel}`} onClick={() => setEditor({ id: p.id, photosFirst: false })}>编辑商品资料 / Edit product details</button>
        <button type="button" onClick={() => setCatalogueEditId(p.id)}>编辑采购商品 / Edit catalogue product</button>
      </div>
      {(!!line.qty || !!line.note) && <input className={styles.full} aria-label={`Note ${productLabel}`} placeholder="Item note" value={line.note} onChange={e => editLine(p.id, line.qty, e.target.value)} />}
      {!compact && <>
        <details className={styles.full}><summary>Change category</summary>
          <label>Product category<select aria-label={`Category ${p.code} ${p.name}`} value={preference?.category ?? ""} onChange={e => {
            const category = categoryOrder.find(option => option === e.target.value);
            savePreference(p.id, { category });
          }}>
            <option value="">Use automatic suggestion</option>
            {categoryOrder.map(option => <option key={option} value={option}>{categories[option]}</option>)}
          </select></label>
        </details>
        {p.origin !== "manual" && <details className={styles.full}><summary>Verify purchase details</summary>
          <CatalogueDetails product={p} baseline={price} busy={busy} onStatus={onStatus} onSave={(product, verified) => {
            const priceId = key(store, p.id);
            // A catalogue verification must never replace an invoice-reviewed price.
            if (data.history.some(h => h.store === store && h.productId === p.id)) {
              onStatus("This product has a reviewed price. Use invoice price review for changes.");
              return;
            }
            void commit({
              ...data, catalog: { ...data.catalog, products: data.catalog.products.map(row => row.id === p.id ? product : row) },
              prices: verified ? { ...data.prices, [priceId]: verified } : data.prices,
            }, "Verified purchase details saved.");
          }} />
        </details>}
      </>}
    </article>;
  }
  return <>
    <SupplierRules saved={savedMethod} products={allSupplierProducts} busy={busy} shared={shared} onSave={profile =>
      commit({ ...data, methods: { ...data.methods, [methodKey]: profile } }, "Supplier profile saved in this browser.")} />
    <section className={styles.card}>
      <h2>{supplier} supply list</h2>
      <div className={styles.grid}>
        <label>Search<input aria-label="Search products" value={query} placeholder="Name, 中文别名, code or note" onChange={e => setQuery(e.target.value)} /></label>
        <label>Category<select aria-label="Filter by category" value={activeCategory} onChange={e => setCategoryFilter(e.target.value as typeof categoryFilter)}>
          <option value="all">All categories</option>
          {categoryOrder.filter(category => availableCategories.has(category)).map(category =>
            <option key={category} value={category}>{categories[category]}</option>)}
        </select></label>
        <label>Sort products<select aria-label="Sort products" value={sort} onChange={e => setSort(e.target.value as ProductSort)}>
          <option value="frequent">Most ordered (90 days)</option><option value="recent">Recently ordered</option><option value="name">Name</option>
        </select></label>
        <label>Order count period<select aria-label="Order count period" value={period} onChange={e => setPeriod(Number(e.target.value))}>
          {[30, 90, 180].map(days => <option value={days} key={days}>Last {days} days</option>)}
        </select></label>
      </div>
      <div className={styles.actions}>
        <label className={styles.check}><input type="checkbox" checked={only} onChange={e => setOnly(e.target.checked)} /> Selected only</label>
        <label className={styles.check}><input type="checkbox" checked={favoritesOnly} onChange={e => setFavoritesOnly(e.target.checked)} /> Starred only</label>
      </div>
      <fieldset disabled={busy}>
        <section className={styles.catalogueGroup} aria-label="Frequently ordered">
          <h3>Frequently ordered / 常购商品</h3>
          {frequent.length > 0 ? frequent.map(p => renderProduct(p, true)) : <p>No matching order history in the last 90 days.</p>}
        </section>
        <section className={styles.catalogueGroup} aria-label="All products">
          <h3>All products by category</h3>
          {productGroups.map(({ category, items }) => <details open key={category}>
            <summary>{categories[category]} · {items.length}</summary>
            {items.map(p => renderProduct(p))}
          </details>)}
          {!products.length && <p>No matching products.</p>}
        </section>
        {inactiveProducts.length > 0 && <>
          <label className={styles.check}><input type="checkbox" checked={showInactive} onChange={e => setShowInactive(e.target.checked)} /> Show inactive products</label>
          {showInactive && <section aria-label="Inactive products" className={styles.catalogueGroup}>
            {inactiveProducts.map(p => <div className={styles.line} key={p.id}>
              <strong>{p.name}</strong><p>{[p.code, p.unit, p.pack].filter(Boolean).join(" · ")}</p>
              <button type="button" onClick={() => setCatalogueEditId(p.id)}>Edit or reactivate {p.name}</button>
            </div>)}
          </section>}
        </>}
      </fieldset>
    </section>
    <section className={styles.card} aria-label="Order draft">
      <h2>Order draft · {selected.length} selected</h2>
      <p>{dirty ? "Unsaved changes" : data.draft[scope] ? "Saved draft" : "No saved draft"}</p>
      {!selected.length && <p>No products selected.</p>}
      <fieldset disabled={busy}>
        {selectedGroups.map(({ category, items }) => <section className={styles.catalogueGroup} aria-label={categories[category]} key={category}>
          <h3>{categories[category]}</h3>
          {items.map(line => {
          const amount = lineSubtotal(line);
          const productLabel = line.code || line.name;
          return <div className={styles.line} key={line.id}>
            <strong>{line.name}</strong><p>{line.code} · {line.pack ?? "Pack unconfirmed"} · {line.unit ?? "Unit unconfirmed"}</p>
            {line.inactive && <p className={styles.error}>Inactive product. Remove or reactivate it before ordering.</p>}
            <div className={styles.grid}>
              <label>Quantity<input aria-label={`Draft quantity ${productLabel}`} inputMode="decimal" defaultValue={line.qty}
                key={line.qty} onBlur={e => { if (e.target.value !== line.qty) editLine(line.id, e.target.value, line.note); }}
                aria-invalid={quantity(line.qty, line.step) === null} /></label>
              <label>Item note<input aria-label={`Draft note ${productLabel}`} value={line.note} onChange={e => editLine(line.id, line.qty, e.target.value)} /></label>
            </div>
            <div className={styles.actions}>
              <p>Unit price: {line.price ? `${line.price.amount} ${line.price.currency ?? "(currency unconfirmed)"} · ${line.price.basis} GST basis` : "Unknown"} · Subtotal: {amount === null ? "Unavailable" : money(amount)}</p>
              <button type="button" aria-label={`Remove ${productLabel} from draft`} onClick={() => {
                const remaining = { ...draft.lines };
                delete remaining[line.id];
                onEdit({ ...draft, lines: remaining });
              }}>Remove</button>
            </div>
          </div>;
          })}
        </section>)}
      </fieldset>
      {[...totals.totals].map(([name, value]) => <p key={name}><strong>Estimated total</strong> · {name} · {money(value)}</p>)}
      {totals.incomplete && <p>Estimate is incomplete. Check missing prices, units, currency and GST basis.</p>}
      <fieldset disabled={busy} className={styles.grid}>
        <label>Requested delivery date<input type="date" value={requestedDate} onChange={e => onEdit({ ...draft, requestedDelivery: e.target.value })} /></label>
        <label>Order note<textarea aria-label="Order note" value={draft.note} onChange={e => onEdit({ ...draft, note: e.target.value })} /></label>
        <label>Order number (optional)<input value={draft.orderNumber} onChange={e => onEdit({ ...draft, orderNumber: e.target.value })} /></label>
      </fieldset>
      {!!hints.length && <ul>{hints.map(message => <li key={message}>{message}</li>)}</ul>}
      {!!blocks.length && <div role="status" className={styles.error}><strong>Ordering blocked · 下单条件未满足</strong>
        <ul>{blocks.map(message => <li key={message}>{message}</li>)}</ul><p>You can still save and edit this draft.</p></div>}
      <p>Requested dates and saved rules are guidance. Confirm delivery with the supplier.</p>
      <div className={styles.actions}>
        <button type="button" disabled={busy || !dirty} onClick={() => void saveDraft()}>Save draft</button>
        <button type="button" disabled={busy || cannotOrder} onClick={() => void copy()}>Copy list</button>
        {savedMethod?.url && <button type="button" disabled={busy || cannotOrder} onClick={() => void verifyOrdering().then(current => {
          const url = new URL(current.methods[methodKey].url);
          if (!["https:", "http:"].includes(url.protocol)) throw new Error("Check the saved supplier website.");
          window.open(url, "_blank", "noopener,noreferrer");
        }).catch(error => onStatus(error.message))}>Open supplier website ↗</button>}
        <button type="button" disabled={busy || cannotOrder || emailStale} onClick={() => void order()}>Mark as ordered</button>
      </div>
      {copied === fingerprint && !cannotOrder && <textarea readOnly value={orderListText()} aria-label="Order list to copy manually" />}
      <div className={styles.line}>
        <div className={styles.actions}>
          <button type="button" disabled={busy || cannotOrder} onClick={() => void generateEmail()}>{emailStale ? "Regenerate order email" : "生成订购邮件 / Generate order email"}</button>
          <label className={styles.check}><input type="checkbox" checked={includePrices} onChange={event => setIncludePrices(event.target.checked)} /> Include reference prices (not a supplier quote)</label>
        </div>
        {emailStale && <p role="status">Order email is out of date. Regenerate it after checking the current draft and supplier rules.</p>}
        {activeEmail && <fieldset disabled={busy}>
          <p>This is a preview, not a sent email. After placing the order yourself, mark it as ordered to save the snapshot below.</p>
          {!!emailMissing.length && <p>Not provided: {emailMissing.join(", ")}. Verify these before sending.</p>}
          <label>Order email recipient<input type="email" value={activeEmail.recipient} onChange={e => setEmail({ key: fingerprint, value: { ...activeEmail, recipient: e.target.value } })} /></label>
          <label>Order email subject<input value={activeEmail.subject} onChange={e => setEmail({ key: fingerprint, value: { ...activeEmail, subject: e.target.value } })} /></label>
          <button type="button" disabled={!activeEmail.subject.trim()} onClick={() => void copyEmail("subject")}>复制主题 / Copy subject</button>
          <label>Order email body<textarea aria-label="Order email body" rows={12} value={activeEmail.body} onChange={e => setEmail({ key: fingerprint, value: { ...activeEmail, body: e.target.value } })} /></label>
          <button type="button" disabled={!activeEmail.body.trim()} onClick={() => void copyEmail("body")}>复制正文 / Copy body</button>
          {emailCopy?.fingerprint === fingerprint && <p>Use the editable {emailCopy.field} box above to copy manually.</p>}
        </fieldset>}
      </div>
    </section>
    <section className={styles.card}><h2>Order snapshots</h2>
      {data.orders.filter(x => x.store === store && x.supplier === supplier).map(record => <details key={record.id}>
        <summary>{new Date(record.at).toLocaleString("en-AU")} · {record.number || "No order number"} · {record.lines.length} lines</summary>
        <p>Requested delivery: {record.requestedDelivery ?? "Not recorded"}</p>
        {record.supplierRules && <p>Rules at order time: {profileSummary(record.supplierRules)}</p>}
        {record.email && <details><summary>Order email snapshot</summary>
          <p>{record.email.recipient}</p><p>{record.email.subject}</p><p className={styles.source}>{record.email.body}</p>
        </details>}
        <p>{record.note}</p>{record.lines.map(p => <p key={p.id}>{p.qty} {p.unit} · {p.name} · {p.pack ?? "Pack unconfirmed"} · {p.price?.amount ?? "Price unknown"} · {p.note}{p.categoryAtOrder ? ` · ${categories[p.categoryAtOrder]}` : ""}</p>)}
      </details>)}
      {!data.orders.some(x => x.store === store && x.supplier === supplier) && <p>No orders marked yet.</p>}
    </section>
    {viewer && <PhotoViewer photo={viewer} onClose={() => setViewer(undefined)} />}
    {catalogueProduct && <CatalogueProductEditor key={catalogueProduct.id} data={data} store={store} supplier={supplier} product={catalogueProduct}
      busy={busy} commit={commit} onClose={() => setCatalogueEditId(undefined)} />}
    {editingProduct && <ProductDetailsEditor key={editingProduct.id} product={editingProduct}
      busy={busy} initial={data.productDetails?.[editingProduct.id]} initialPhotos={data.productPhotos?.[editingProduct.id]}
      showPhotosFirst={!!editor?.photosFirst} onClose={() => setEditor(undefined)}
      onSave={(details, photos) => commit({
        ...data, productDetails: { ...data.productDetails, [editingProduct.id]: details },
        productPhotos: { ...data.productPhotos, [editingProduct.id]: photos },
      }, "商品资料已保存 / Product details saved in this browser.")} />}
  </>;
}

function CatalogueDetails({ product, baseline, busy, onStatus, onSave }: {
  product: Product; baseline: Price | null; busy: boolean;
  onStatus: (message: string) => void; onSave: (product: Product, price: Price | null) => void;
}) {
  return <form onSubmit={e => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const read = (name: string) => String(form.get(name) ?? "").trim();
    const unit = read("unit"), pack = read("pack"), step = read("step");
    const basis = read("basis") as Price["basis"];
    const amount = read("price"), currency = read("currency").toUpperCase();
    const effective = read("effective");
    if (!unit || !pack || !decimal(step, 3) || (amount && decimal(amount, 4) === null) ||
        (currency && !/^[A-Z]{3}$/.test(currency)) || (effective && !validDate(effective))) return onStatus("Check the unit, pack, step, price, currency and effective date.");
    onSave({ ...product, unit, pack, step, issues: product.issues.filter(issue => issue !== "Purchase unit needs confirmation") },
      amount ? { amount, basis, currency: currency || null, effective: effective || null } : null);
  }}>
    <fieldset className={styles.grid} disabled={busy}>
      <label>Purchase unit<input required name="unit" defaultValue={product.unit ?? ""} /></label>
      <label>Pack size<input required name="pack" defaultValue={product.pack ?? ""} /></label>
      <label>Quantity increment<input required name="step" inputMode="decimal" defaultValue={product.step} /></label>
      <label>Reference unit price<input name="price" inputMode="decimal" defaultValue={baseline?.amount ?? ""} /></label>
      <label>Confirmed currency<input name="currency" defaultValue={baseline?.currency ?? ""} placeholder="e.g. AUD" /></label>
      <label>Effective date<input name="effective" type="date" defaultValue={baseline?.effective ?? ""} /></label>
      <label>Price GST basis<select name="basis" defaultValue={baseline?.basis ?? "unknown"}>
        <option value="unknown">Unknown</option><option value="net">Ex GST</option><option value="gross">Incl GST</option>
      </select></label>
    </fieldset>
    <button disabled={busy} type="submit">Save verified details</button>
  </form>;
}
