import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Product } from "../../lib/supply/catalog";
import { decimal, decimalText, emptyDraft, estimate, key, lineSubtotal, money, priceFor, quantity, selectedLines, snapshot, type Data, type Draft } from "../../lib/supply/model";
import { deliveryCutoffAt, minimumOrderBlocks, orderRuleMessages, requestedDeliveryIssue, supplierOrderingContact } from "../../lib/supply/delivery";
import { load } from "../../lib/supply/local-store";
import { emailCopiesValid, emailFingerprint, insertEmailRequest, makeOrderEmail, missingEmailDetails, orderEmailItems, orderReference, templateAddressValid,
  type OrderEmailSnapshot } from "../../lib/supply/order-email";
import { catalogueCategories, effectiveCategory, groupCategories, type ProductCategory, type ProductPreference } from "../../lib/supply/categories";
import { compareProducts, purchaseFrequency, type ProductSort } from "../../lib/supply/frequency";
import { uniqueOrders } from "../../lib/supply/stock";
import { SupplierRules } from "./SupplierRules";
import { LocalDialog, PhotoImage, PhotoViewer } from "./PhotoGallery";
import type { Photo } from "../../lib/supply/photos";
import styles from "../../styles/Supply.module.css";
import { CatalogueProductEditor } from "./CatalogueProductEditor";
import { DeliveryCalendar } from "./DeliveryCalendar";
import { ReferencePriceEditor } from "./ReferencePriceEditor";
import type { ReferencePriceInput, ReferencePriceSource } from "../../lib/supply/reference-prices";
import { purchaseUnitLabel } from "../../lib/supply/unit-label";
import { stepForProduct } from "../../lib/supply/purchase-quantity";

export type Commit = (next: Data, message: string) => Promise<boolean>;
export function SupplyOrder({ data, store, supplier, draft, dirty, busy, commit, onEdit, onSaveDraft, onSaved, onStatus, shared, readVersion, role, onAdd, status,
  draftSaving, draftFailure, onReviewPrices }: {
  data: Data; store: string; supplier: string; draft: Draft; dirty: boolean; busy: boolean;
  commit: Commit; onEdit: (value: Draft | ((current: Draft) => Draft)) => void; onSaveDraft: () => void; onSaved: () => void; onStatus: (message: string) => void;
  shared?: boolean; readVersion?: () => Promise<number>;
  role?: "OWNER" | "MANAGER"; onAdd: () => void; status: string;
  draftSaving: boolean; draftFailure: string; onReviewPrices: (rows: ReferencePriceInput[], source: ReferencePriceSource, version: number) => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [only, setOnly] = useState(false);
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [categoryFilter, setCategoryFilter] = useState<ProductCategory | "all">("all");
  const [sort, setSort] = useState<ProductSort>("frequent");
  const [period, setPeriod] = useState(90);
  const [editor, setEditor] = useState<{ id: string; photosFirst?: boolean }>();
  const [priceEdit, setPriceEdit] = useState<{ productId?: string }>();
  const [translationNotice, setTranslationNotice] = useState("");
  const [specialPosition, setSpecialPosition] = useState<"items" | "end">(draft.specialRequest?.position ?? "items");
  const [detailsId, setDetailsId] = useState("");
  const [noteId, setNoteId] = useState("");
  const [draftQtyEdit, setDraftQtyEdit] = useState<{ id: string; text: string }>();
  const [narrow, setNarrow] = useState(false);
  const [draftOpen, setDraftOpen] = useState(false);
  const [viewer, setViewer] = useState<Photo>();
  const scope = key(store, supplier);
  const methodKey = key(supplier);
  const [copied, setCopied] = useState("");
  const [includePrices, setIncludePrices] = useState(!!draft.orderEmail?.value.includePrices);
  const email = draft.orderEmail;
  const [emailCopy, setEmailCopy] = useState<{ field: "subject" | "body"; fingerprint: string }>();
  const [localTime, setLocalTime] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setLocalTime(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    const narrowScreen = window.matchMedia("(max-width: 54rem)");
    const updateWidth = () => setNarrow(narrowScreen.matches);
    updateWidth();
    narrowScreen.addEventListener("change", updateWidth);
    return () => narrowScreen.removeEventListener("change", updateWidth);
  }, []);
  const { catalog, prices, orders, productCategories, productDetails, productPreferences: preferences } = data;
  const lines = draft.lines;
  const selected = useMemo(() => selectedLines({ catalog, prices }, store, supplier, { lines }), [catalog, prices, store, supplier, lines]);
  const totals = useMemo(() => estimate(selected), [selected]);
  const allSupplierProducts = useMemo(() => catalog.products.filter(p => p.supplier === supplier), [catalog, supplier]);
  const supplierProducts = useMemo(() => allSupplierProducts.filter(p => !p.inactive), [allSupplierProducts]);
  const productCategoriesById = useMemo(() => new Map(allSupplierProducts.map(p =>
    [p.id, effectiveCategory(p, preferences?.[p.id], productCategories)])), [allSupplierProducts, preferences, productCategories]);
  const categoryFor = useCallback((p: Product) => productCategoriesById.get(p.id) ?? "uncategorized", [productCategoriesById]);
  const categoriesWithArchive = useMemo(() => catalogueCategories(productCategories, true), [productCategories]);
  const labelFor = (id: ProductCategory, english = false) => {
    const row = categoriesWithArchive.find(category => category.id === id);
    return (english ? row?.name : row?.label) ?? (english ? "Uncategorized" : "待分类");
  };
  const editingProduct = allSupplierProducts.find(product => product.id === editor?.id);
  const priceProduct = allSupplierProducts.find(product => product.id === priceEdit?.productId);
  const canReviewPrices = !shared || role === "OWNER";
  const viewedProduct = allSupplierProducts.find(product => product.id === detailsId);
  const availableCategories = useMemo(() => new Set(supplierProducts.map(categoryFor)), [supplierProducts, categoryFor]);
  const activeCategory = categoryFilter === "all" || availableCategories.has(categoryFilter) ? categoryFilter : "all";
  const matchingOrders = useMemo(() => uniqueOrders({ orders }, store, supplier), [orders, store, supplier]);
  const stats = useMemo(() => purchaseFrequency(matchingOrders, localTime, period), [matchingOrders, localTime, period]);
  const searchRows = useMemo(() => supplierProducts.map(product => ({
    product, text: [product.name, product.description, product.code, product.unit, product.pack,
      productDetails?.[product.id]?.alias, productDetails?.[product.id]?.note].join(" ").normalize("NFKC").toLowerCase(),
  })), [supplierProducts, productDetails]);
  const onlyPicked = only ? selected : undefined;
  const { products, frequent, productGroups } = useMemo(() => {
    const picked = onlyPicked ? new Set(onlyPicked.map(line => line.id)) : undefined;
    const search = query.normalize("NFKC").trim().toLowerCase();
    const products = searchRows.filter(({ product, text }) => (!picked || picked.has(product.id)) &&
      (!favoritesOnly || preferences?.[product.id]?.favorite) &&
      (activeCategory === "all" || categoryFor(product) === activeCategory) && text.includes(search)).map(row => row.product);
    const frequent = sort === "frequent" ? products.filter(p => !!stats.get(p.id)?.count90)
      .sort((a, b) => compareProducts(a, b, stats, "frequent")).slice(0, 6) : [];
    const frequentIds = new Set(frequent.map(product => product.id));
    const productGroups = groupCategories(products.filter(product => !frequentIds.has(product.id))
      .sort((a, b) => compareProducts(a, b, stats, sort, preferences)), categoryFor, productCategories);
    return { products, frequent, productGroups };
  }, [onlyPicked, query, searchRows, favoritesOnly, preferences, activeCategory, categoryFor, sort, stats, productCategories]);
  const selectedGroups = useMemo(() => groupCategories(selected.slice().sort((a, b) => compareProducts(a, b, stats, "name")),
    categoryFor, productCategories), [selected, stats, categoryFor, productCategories]);
  const invalid = selected.some(p => !quantity(p.qty, p.step));
  const hasInactive = selected.some(p => p.inactive);
  const savedMethod = data.methods[methodKey];
  const requestedDate = draft.requestedDelivery ?? "";
  const hints = orderRuleMessages(savedMethod, selected, requestedDate, localTime);
  const blocks = minimumOrderBlocks(savedMethod, selected, requestedDate, localTime, "zh");
  const deliveryProblem = requestedDeliveryIssue(savedMethod, requestedDate, localTime);
  const unitMissing = selected.some(p => !p.unit || p.issues.includes("Purchase unit needs confirmation"));
  const cannotOrder = !selected.length || invalid || hasInactive || unitMissing || !!blocks.length || !!deliveryProblem;
  const cutoff = deliveryCutoffAt(savedMethod, requestedDate);
  const cutoffRemaining = cutoff ? cutoff.getTime() - localTime.getTime() : null;
  const cutoffNotice = cutoffRemaining === null ? null : cutoffRemaining <= 0 ? "所选送货日期已过截单时间，请联系供应商确认。" :
    cutoffRemaining <= 2 * 60 * 60 * 1000 ? "距离所选送货日期的截单时间不足 2 小时。" : null;
  const fingerprint = emailFingerprint(draft, selected, savedMethod);
  const currentFingerprint = useRef(fingerprint);
  useEffect(() => { currentFingerprint.current = fingerprint; }, [fingerprint]);
  const emailStale = !!email && (email.key !== fingerprint || email.value.includePrices !== includePrices);
  const activeEmail = email && !cannotOrder && !emailStale ? email.value : undefined;
  const emailMissing = activeEmail ? missingEmailDetails(activeEmail, draft, savedMethod) : [];
  const writing = busy || draftSaving;
  const special = draft.specialRequest ?? { chinese: "", english: "" };
  const specialNeedsReview = !!special.confirmedEnglish && (special.chinese.trim() !== (special.confirmedChinese ?? "") ||
    special.english.trim() !== special.confirmedEnglish);
  async function verifyOrdering() {
    const current = readVersion ? data : await load();
    if ((readVersion ? await readVersion() : current.version) !== data.version) throw new Error("A different tab or device updated this workspace. Copy unsaved edits and reload before ordering.");
    if (currentFingerprint.current !== fingerprint) throw new Error("The draft changed. Review it before continuing.");
    const deliveryIssue = requestedDeliveryIssue(current.methods[methodKey], requestedDate, new Date());
    if (deliveryIssue) throw new Error(deliveryIssue);
    const blockers = minimumOrderBlocks(current.methods[methodKey], selectedLines(current, store, supplier, draft), requestedDate, new Date(), "zh");
    if (blockers.length) throw new Error(blockers.join(" "));
    if (cannotOrder) throw new Error("下单前请核对已选商品、购买单位、数量和送货日期。");
    return current;
  }
  function editLine(id: string, qty: string, note: string) {
    onEdit(current => ({ ...current, lines: { ...current.lines, [id]: { qty, note } } }));
  }
  function bumpLine(id: string, increment: string, step: bigint, direction: 1 | -1) {
    onEdit(current => {
      const line = current.lines[id] ?? { qty: "", note: "" };
      const qty = quantity(line.qty, increment);
      if (qty === null) return current;
      const next = direction === 1 ? qty + step : qty >= step ? qty - step : 0n;
      return { ...current, lines: { ...current.lines, [id]: { ...line, qty: decimalText(next, 3) } } };
    });
  }
  async function order() {
    try {
      await verifyOrdering();
      if (emailStale) throw new Error("Regenerate the order email before marking this order as placed.");
      if (!activeEmail?.subject.trim() || !activeEmail.body.trim() || specialNeedsReview) throw new Error("请先核对邮件主题、正文和英文特殊要求。");
      const placedAt = new Date();
      const record = { ...snapshot(data, store, supplier, draft, crypto.randomUUID(), placedAt.toISOString()),
        email: { ...activeEmail, specialRequestChinese: special.chinese.trim() || undefined } };
      if (await commit({ ...data, orders: [record, ...data.orders], draft: { ...data.draft, [scope]: emptyDraft() } }, "已标记下单，采购快照已保存。")) {
        setLocalTime(placedAt);
        setEmailCopy(undefined);
        setCopied("");
        onSaved();
      }
    } catch (error) { onStatus((error as Error).message); }
  }
  async function copy() {
    try { await verifyOrdering(); } catch (error) { onStatus((error as Error).message); return; }
    try { await navigator.clipboard.writeText(orderListText()); onStatus("采购清单已复制。"); }
    catch { setCopied(fingerprint); onStatus("无法访问剪贴板，请从下方手动复制。"); }
  }
  const orderListText = () => {
    const heading = [`${supplier} — ${store}`, requestedDate && `Requested delivery date: ${requestedDate}`].filter(Boolean).join("\n");
    const blocks = selectedGroups.map(({ category, items }) => [
      labelFor(category, true), ...items.map(p => [`${p.qty} ${p.unit ?? "[unit unconfirmed]"}`, p.code, p.name, p.pack, p.note].filter(Boolean).join(" · ")),
    ].join("\n"));
    return [heading, ...blocks, draft.note].filter(Boolean).join("\n\n");
  };
  async function generateEmail() {
    try {
      await verifyOrdering();
      const reference = orderReference(draft.orderNumber, new Date(), () => crypto.randomUUID());
      const updated = { ...draft, orderNumber: reference };
      onEdit({ ...updated, orderEmail: { key: emailFingerprint(updated, selected, savedMethod), value: makeOrderEmail(supplier, updated, selected, savedMethod, includePrices) } });
      setEmailCopy(undefined);
      onStatus("邮件预览已生成，尚未发送或下单。");
    } catch (error) { onStatus((error as Error).message); }
  }
  async function copyEmail(field: "subject" | "body") {
    if (!activeEmail?.[field].trim() || specialNeedsReview) return;
    try { await verifyOrdering(); } catch (error) { onStatus((error as Error).message); return; }
    try {
      await navigator.clipboard.writeText(activeEmail[field]);
      onStatus(field === "subject" ? "邮件主题已复制。" : "邮件正文已复制。");
    } catch {
      setEmailCopy({ field, fingerprint });
      onStatus(`无法访问剪贴板，请手动复制${field === "subject" ? "主题" : "正文"}。`);
    }
  }
  function updateSpecial(fields: Partial<NonNullable<Draft["specialRequest"]>>) {
    setTranslationNotice("");
    onEdit({ ...draft, specialRequest: { ...special, ...fields } });
  }
  function editEmail(value: OrderEmailSnapshot) {
    onEdit({ ...draft, orderEmail: { key: fingerprint, value } });
  }
  function confirmSpecial() {
    if (!activeEmail || !special.english.trim()) return;
    setTranslationNotice("");
    try {
      const english = special.english.trim();
      const body = insertEmailRequest(activeEmail.body, orderEmailItems(selected, includePrices), english, special.confirmedEnglish, specialPosition);
      const updated = { ...draft, specialRequest: { ...special, confirmedEnglish: english, confirmedChinese: special.chinese.trim(), position: specialPosition } };
      onEdit({ ...updated, orderEmail: { key: emailFingerprint(updated, selected, savedMethod), value: { ...activeEmail, body } } });
      setTranslationNotice("已把核对过的英文插入本次邮件，中文原文仍保留。");
    } catch (error) { setTranslationNotice((error as Error).message); }
  }
  function removeSpecial() {
    if (!activeEmail || !special.confirmedEnglish) return;
    const english = special.confirmedEnglish;
    const updated = { ...draft, specialRequest: { ...special, confirmedEnglish: undefined, confirmedChinese: undefined } };
    onEdit({ ...updated, orderEmail: { key: emailFingerprint(updated, selected, savedMethod),
      value: { ...activeEmail, body: activeEmail.body.replace("\n\n" + english, "") } } });
    setTranslationNotice("已从本次邮件撤下英文，中文原文仍保留。");
  }
  async function openMail() {
    if (!activeEmail || specialNeedsReview) return;
    try {
      await verifyOrdering();
      if (!templateAddressValid(activeEmail.recipient) || (activeEmail.cc && !emailCopiesValid(activeEmail.cc)))
        throw new Error("请先核对收件和抄送邮箱。");
      const cc = activeEmail.cc?.split(/[,;]/).map(value => value.trim()).filter(Boolean).join(",");
      const recipient = encodeURIComponent(activeEmail.recipient.trim()).replaceAll("%40", "@");
      window.location.href = `mailto:${recipient}?subject=${encodeURIComponent(activeEmail.subject)}&body=${encodeURIComponent(activeEmail.body)}${cc ? "&cc=" + encodeURIComponent(cc) : ""}`;
    } catch (error) { onStatus((error as Error).message); }
  }
  function savePreference(id: string, patch: ProductPreference) {
    void commit({ ...data, productPreferences: { ...preferences, [id]: { ...preferences?.[id], ...patch } } }, "商品收藏已更新。");
  }
  function renderProduct(p: Product) {
    const line = draft.lines[p.id] ?? { qty: "", note: "" };
    const price = priceFor(data, store, p);
    const increment = stepForProduct(p);
    const qty = quantity(line.qty, increment);
    const step = decimal(increment, 3) || 1000n;
    const favorite = !!preferences?.[p.id]?.favorite;
    const info = data.productDetails?.[p.id];
    const photos = data.productPhotos?.[p.id] ?? [];
    const cover = photos.find(photo => photo.id === info?.coverId) ?? photos[0];
    const label = info?.alias || p.name;
    const unit = purchaseUnitLabel(p.unit && !p.issues.includes("Purchase unit needs confirmation") ? p.unit : null);
    return <article key={p.id} className={styles.compactProduct} aria-label={label} data-product-code={p.code}>
      {cover ? <button type="button" className={styles.compactPhoto} aria-label={`查看照片：${label}`} onClick={() => setViewer(cover)}>
        <PhotoImage photo={cover} />
      </button> : <button type="button" className={styles.compactPhoto} aria-label={`添加照片：${label}`}
        onClick={() => setEditor({ id: p.id, photosFirst: true })}><span aria-hidden="true">＋</span></button>}
      <div className={styles.compactInfo}>
        <strong>{label}</strong>
        {info?.alias && <small>{p.name}</small>}
        {p.pack && <small>规格：{p.pack}</small>}
        <p>购买：{unit}<span className={styles.unitPrice}>{shortPrice(price)}</span></p>
        {info?.note && <small className={styles.noteSummary}>{info.note}</small>}
      </div>
      <div className={styles.productControls}>
        <div className={styles.productTools}>
          <button className={styles.compactTool} type="button" aria-label={`${favorite ? "取消收藏" : "收藏"}：${label}`}
            aria-pressed={favorite} disabled={writing} onClick={() => savePreference(p.id, { favorite: !favorite })}>{favorite ? "★" : "☆"}</button>
          <details className={styles.productMenu}>
            <summary aria-label={`商品操作：${label}`}>⋯</summary>
            <div onClick={event => { const menu = event.currentTarget.closest("details"); if (menu) menu.open = false; }}>
              <button type="button" onClick={() => setDetailsId(p.id)}>商品详情</button>
              <button type="button" onClick={() => setEditor({ id: p.id })}>编辑商品</button>
              {canReviewPrices && <button type="button" onClick={() => setPriceEdit({ productId: p.id })}>编辑价格</button>}
              <button type="button" onClick={() => setNoteId(noteId === p.id ? "" : p.id)}>{line.note ? "编辑本次备注" : "添加本次备注"}</button>
            </div>
          </details>
        </div>
        <div className={`${styles.stepper} ${styles.compactStepper}`}>
          <button type="button" aria-label={`减少数量：${label}`} disabled={qty === null} onClick={() => bumpLine(p.id, increment, step, -1)}>−</button>
          <input aria-label={`数量：${label}`} inputMode="decimal" value={line.qty} aria-invalid={qty === null} onChange={e => editLine(p.id, e.target.value, line.note)} placeholder="0" />
          <button type="button" aria-label={`增加数量：${label}`} disabled={qty === null} onClick={() => bumpLine(p.id, increment, step, 1)}>+</button>
        </div>
      </div>
      {qty === null && <small className={`${styles.full} ${styles.error}`}>请核对原数量 {line.qty}；须手动改为 {increment} 的非负倍数，不会自动取整。</small>}
      {noteId === p.id && <label className={styles.full}>本次订单备注<input aria-label={`本次订单备注：${label}`} value={line.note}
        onChange={e => editLine(p.id, line.qty, e.target.value)} /></label>}
    </article>;
  }

  const draftActions = <div className={styles.draftButtons}>
    <button className={styles.primary} type="button" disabled={writing || !dirty} onClick={onSaveDraft}>{draftSaving ? "正在保存…" : "保存草稿"}</button>
    <button type="button" disabled={writing || cannotOrder} onClick={() => void generateEmail()}>{emailStale ? "重新生成邮件" : "生成订购邮件"}</button>
    {activeEmail?.subject.trim() && activeEmail.body.trim() && <button type="button" disabled={writing || cannotOrder || specialNeedsReview}
      onClick={() => void order()}>已发送，标记下单</button>}
  </div>;

  const draftPanel = <>
    <p className={styles.draftStatus} aria-live="polite">{draftSaving ? "后台保存中，可以继续选商品" : draftFailure && dirty ? "保存失败 · 修改仍在此处" :
      dirty ? shared ? "有修改，等待自动保存" : "有未保存的修改" : data.draft[scope] ? "草稿已保存" : "尚未保存草稿"}</p>
    {draftFailure && dirty && <p className={styles.ruleWarning} role="status">{draftFailure}</p>}
    {narrow && status && status !== "草稿已自动保存。" && <p role="status" className={styles.status}>{status}</p>}
    {!selected.length && <p>还没有选商品。</p>}
    <fieldset className={styles.draftItems} disabled={busy}>
      {selectedGroups.map(({ category, items }) => <section aria-label={labelFor(category)} key={category}>
        <h3>{labelFor(category)}</h3>
        {items.map(line => {
          const amount = lineSubtotal(line);
          const details = data.productDetails?.[line.id];
          const label = details?.alias || line.name;
          const photos = data.productPhotos?.[line.id] ?? [];
          const cover = photos.find(photo => photo.id === details?.coverId) ?? photos[0];
          const openNoteId = `draft:${line.id}`;
          return <article className={styles.draftItem} key={line.id} data-draft-code={line.code}>
            <div className={styles.draftProductInfo}>
              {cover ? <button className={styles.compactPhoto} type="button" aria-label={`查看草稿商品照片：${label}`} onClick={() => setViewer(cover)}><PhotoImage photo={cover} /></button> :
                <button className={styles.compactPhoto} type="button" aria-label={`添加草稿商品照片：${label}`} onClick={() => setEditor({ id: line.id, photosFirst: true })}>＋</button>}
              <div>
                {details?.alias && <strong>{details.alias}</strong>}
                <span className={styles.draftOriginalName}>{line.name}</span>
                {line.pack && <small>规格：{line.pack}</small>}
                <small>购买：{purchaseUnitLabel(line.unit)}</small>
              </div>
            </div>
            <input aria-label={`草稿数量：${label}`} inputMode="decimal" value={draftQtyEdit?.id === line.id ? draftQtyEdit.text : line.qty}
              onChange={event => {
                const text = event.target.value;
                setDraftQtyEdit({ id: line.id, text });
                // Keep the row mounted while replacing the quantity; clear or zero commits on blur.
                if (text && decimal(text, 3) !== 0n) editLine(line.id, text, line.note);
              }}
              onBlur={event => {
                if (event.target.value !== line.qty) editLine(line.id, event.target.value, line.note);
                setDraftQtyEdit(undefined);
              }}
              onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }}
              aria-invalid={quantity(line.qty, line.step) === null} />
            <small className={styles.draftLineTotal}>{amount !== null && line.price?.currency ? `${line.price.currency} ${money(amount)}` : "小计待确认"}</small>
            {line.inactive && <small className={styles.error}>商品已停用，数量保留。请移除或重新启用后下单。</small>}
            {quantity(line.qty, line.step) === null && <small className={styles.error}>原数量 {line.qty} 已保留；请核对并手动改为 {line.step} 的倍数。</small>}
            <div className={styles.draftLineActions}>
              <button type="button" aria-expanded={noteId === openNoteId} onClick={() => setNoteId(noteId === openNoteId ? "" : openNoteId)}>{line.note ? "编辑备注" : "备注"}</button>
              <button type="button" aria-label={`从草稿移除：${label}`} onClick={() => {
                const remaining = { ...draft.lines };
                delete remaining[line.id];
                onEdit({ ...draft, lines: remaining });
              }}>移除</button>
            </div>
            {line.note && noteId !== openNoteId && <small className={styles.noteSummary}>{line.note}</small>}
            {noteId === openNoteId && <label className={styles.full}>本次订单备注<input aria-label={`草稿备注：${label}`} value={line.note}
              onChange={e => editLine(line.id, line.qty, e.target.value)} /></label>}
          </article>;
        })}
      </section>)}
    </fieldset>
    {!!totals.totals.size && <div className={styles.totals}><strong>{totals.incomplete ? "已知金额（合计不完整）" : "预计总额"}</strong>
      {[...totals.totals].map(([name, value]) => {
        const [currency, tax] = name.split(" · ");
        return <p key={name}>{currency === "Currency unconfirmed" ? "币种待确认" : currency} {money(value)}
          <small> · {tax === "gross GST basis" ? "含 GST" : tax === "net GST basis" ? "未含 GST" : "GST 待确认"}</small></p>;
      })}
    </div>}
    {totals.incomplete && <p className={styles.muted}>部分商品数量、价格、单位、币种或 GST 待确认，合计不完整。</p>}
    <fieldset disabled={busy} className={styles.draftFields}>
      <DeliveryCalendar value={requestedDate} profile={savedMethod} now={localTime} disabled={busy} onChange={date => {
        setLocalTime(new Date()); onEdit({ ...draft, requestedDelivery: date });
      }} />
      <label>整单备注<textarea aria-label="整单备注" rows={2} value={draft.note} onChange={e => onEdit({ ...draft, note: e.target.value })} /></label>
      <details><summary>订单号等选项</summary>
        <label>订单号（可选）<input value={draft.orderNumber} onChange={e => onEdit({ ...draft, orderNumber: e.target.value })} /></label>
        <label className={styles.check}><input type="checkbox" checked={includePrices} onChange={event => setIncludePrices(event.target.checked)} /> 邮件附参考价（不是供应商报价）</label>
      </details>
    </fieldset>
    {cutoffNotice && <p className={styles.ruleWarning}>{cutoffNotice}</p>}
    {!!hints.length && <details className={styles.orderHelp}><summary>送货与运费提示</summary>
      <ul>{hints.map(message => <li key={message}>{message}</li>)}</ul>
      <p>希望送货日期不代表已获供应商确认。</p>
    </details>}
    {!!selected.length && (blocks.length > 0 || invalid || hasInactive || unitMissing || !!deliveryProblem) &&
      <div role="status" className={styles.blockedOrder}><strong>暂不能下单</strong>
        <ul>{invalid && <li>请检查商品数量。</li>}{unitMissing && <li>请确认购买单位。</li>}{hasInactive && <li>请移除或恢复停用商品。</li>}
          {deliveryProblem && <li>{deliveryProblem}请重新选择送货日期。</li>}
          {blocks.map(message => <li key={message}>{message}</li>)}</ul>
        <p>仍可继续编辑或保存草稿。</p>
      </div>}
    {!narrow && draftActions}
    {emailStale && <p role="status">草稿或供应商规则已变更，请重新生成邮件。</p>}
    {activeEmail && <fieldset className={styles.emailPreview} disabled={writing}>
      <p>仅供预览，不会自动发送。实际下单后再标记已下单。</p>
      {!!emailMissing.length && <p>发送前请核对缺少的资料：{emailMissing.join("、")}。</p>}
      <p>建议发件邮箱：{activeEmail.fromEmail || "未设置"}。网页不能指定实际发件账号，请发送前核对。</p>
      <label>收件人<input type="email" maxLength={300} value={activeEmail.recipient} onChange={e => editEmail({ ...activeEmail, recipient: e.target.value })} /></label>
      <label>抄送<input maxLength={300} value={activeEmail.cc || ""} onChange={e => editEmail({ ...activeEmail, cc: e.target.value })} /></label>
      <details><summary>特殊要求（中文）</summary>
        <label>中文原文<textarea aria-label="中文特殊要求" rows={3} maxLength={1500} value={special.chinese}
          placeholder="例如：请下午两点后送货，如果缺货请先打电话，不要换品牌"
          onChange={event => updateSpecial({ chinese: event.target.value })} /></label>
        <button type="button" disabled={!special.chinese.trim()} onClick={() => setTranslationNotice("尚未配置翻译服务，原文没有发送或转换。请在下方手动填写英文。")}>转成英文</button>
        <label>英文内容（请核对）<textarea aria-label="英文特殊要求" rows={3} maxLength={1500} value={special.english}
          onChange={event => updateSpecial({ english: event.target.value })} /></label>
        <label>插入位置<select aria-label="特殊要求插入位置" value={specialPosition} onChange={event => setSpecialPosition(event.target.value as "items" | "end")}>
          <option value="items">商品清单后、感谢之前</option><option value="end">正文末尾</option>
        </select></label>
        <p className={styles.muted}>只有你确认的英文才会插入本次邮件，不会修改长期模板。</p>
        {specialNeedsReview && <p className={styles.ruleWarning}>上次确认的英文与当前输入不同。请重新确认，或从本次邮件撤下。</p>}
        <div className={styles.actions}>
          <button type="button" disabled={!special.english.trim()} onClick={confirmSpecial}>确认并插入英文</button>
          {special.confirmedEnglish && <button type="button" onClick={removeSpecial}>从邮件撤下英文</button>}
        </div>
        {translationNotice && <p role="status">{translationNotice}</p>}
      </details>
      <label>邮件主题<input maxLength={500} value={activeEmail.subject} onChange={e => editEmail({ ...activeEmail, subject: e.target.value })} /></label>
      <button type="button" disabled={!activeEmail.subject.trim() || specialNeedsReview} onClick={() => void copyEmail("subject")}>复制主题</button>
      <label>邮件正文<textarea aria-label="邮件正文" rows={10} maxLength={60000} value={activeEmail.body} onChange={e => editEmail({ ...activeEmail, body: e.target.value })} /></label>
      <div className={styles.actions}>
        <button type="button" disabled={!activeEmail.body.trim() || specialNeedsReview} onClick={() => void copyEmail("body")}>复制正文</button>
        <button type="button" disabled={!activeEmail.recipient.trim() || !activeEmail.body.trim() || specialNeedsReview} onClick={() => void openMail()}>打开邮件客户端</button>
      </div>
      {emailCopy?.fingerprint === fingerprint && <p>请从上面的{emailCopy.field === "subject" ? "主题" : "正文"}框手动复制。</p>}
    </fieldset>}
    <details className={styles.orderHelp}><summary>复制清单与其他下单方式</summary>
      <div className={styles.actions}>
        <button type="button" disabled={writing || cannotOrder} onClick={() => void copy()}>复制清单</button>
        {supplierOrderingContact(savedMethod, "url") && <button type="button" disabled={writing || cannotOrder} onClick={() => void verifyOrdering().then(current => {
          const website = supplierOrderingContact(current.methods[methodKey], "url");
          if (!website) throw new Error("供应商订购网站已更新，请刷新后再试。");
          const url = new URL(website);
          if (!["https:", "http:"].includes(url.protocol)) throw new Error("请核对供应商的订购网站。");
          window.open(url, "_blank", "noopener,noreferrer");
        }).catch(error => onStatus(error.message))}>打开供应商网站 ↗</button>}
      </div>
      {copied === fingerprint && !cannotOrder && <textarea readOnly value={orderListText()} aria-label="手动复制清单" />}
    </details>
  </>;

  return <>
    <SupplierRules supplier={supplier} saved={savedMethod} products={allSupplierProducts} busy={writing} shared={shared} onSave={profile =>
      commit({ ...data, methods: { ...data.methods, [methodKey]: profile } }, "供应商资料已保存。")} />
    <div className={styles.orderWorkspace}>
      <section className={`${styles.card} ${styles.catalogue}`} aria-label="商品清单">
        <div className={styles.catalogueHeading}>
          <h2>商品清单</h2>
          <div className={styles.catalogueActions}>
            {canReviewPrices && <button type="button" className={styles.secondarySmall} disabled={writing} onClick={() => setPriceEdit({})}>批量更新价格</button>}
            <button type="button" className={styles.secondarySmall} disabled={writing} onClick={onAdd}>＋添加商品</button>
          </div>
        </div>
        <div className={styles.findProducts}>
          <input type="search" aria-label="搜索商品" value={query} placeholder="搜索商品名、别名、编码或备注" onChange={e => setQuery(e.target.value)} />
          <select aria-label="按分类筛选" value={activeCategory} onChange={e => setCategoryFilter(e.target.value as typeof categoryFilter)}>
            <option value="all">全部分类</option>
            {categoriesWithArchive.filter(row => !row.archived && availableCategories.has(row.id)).map(row =>
              <option key={row.id} value={row.id}>{row.label}</option>)}
          </select>
        </div>
        <div className={styles.filterRow}>
          <label className={styles.check}><input type="checkbox" checked={only} onChange={e => setOnly(e.target.checked)} /> 只看已选</label>
          <details><summary>筛选与排序</summary>
            <div className={styles.filterOptions}>
              <label>排序<select value={sort} onChange={e => setSort(e.target.value as ProductSort)}>
                <option value="frequent">常购优先（90 天）</option><option value="recent">最近下单优先</option><option value="name">按名称</option>
              </select></label>
              <label>统计期间<select value={period} onChange={e => setPeriod(Number(e.target.value))}>
                {[30, 90, 180].map(days => <option value={days} key={days}>最近 {days} 天</option>)}
              </select></label>
              <label className={styles.check}><input type="checkbox" checked={favoritesOnly} onChange={e => setFavoritesOnly(e.target.checked)} /> 只看收藏</label>
            </div>
          </details>
        </div>
        <fieldset disabled={busy}>
          {!!frequent.length && <section className={styles.compactGroup} aria-label="常购商品"><h3>常购商品</h3>{frequent.map(renderProduct)}</section>}
          {productGroups.map(({ category, items }) => <details open key={category} className={styles.compactGroup}>
            <summary>{labelFor(category)} <small>· {items.length}</small></summary>
            {items.map(renderProduct)}
          </details>)}
          {!products.length && <p className={styles.listEmpty}>没有符合条件的商品。</p>}
        </fieldset>
      </section>
      {!narrow && <aside className={`${styles.card} ${styles.desktopDraft}`} aria-label="采购草稿">
        <h2>采购草稿 <small>· 已选 {selected.length} 项</small></h2>{draftPanel}
      </aside>}
    </div>
    <div className={styles.mobileDraftBar}>
      {cutoffNotice && <p>{cutoffNotice}</p>}
      <button className={styles.primary} type="button" onClick={() => setDraftOpen(true)}>查看清单 · 已选 {selected.length} 项{dirty &&
        <small> · {draftFailure ? "未同步" : shared ? "待同步" : "未保存"}</small>}</button>
    </div>
    {narrow && draftOpen && <LocalDialog title={`采购草稿 · 已选 ${selected.length} 项`} closeLabel="收起" className={styles.draftSheet}
      onClose={() => setDraftOpen(false)}>
      <div className={styles.sheetBody}>{draftPanel}</div>
      <div className={styles.sheetFooter}>{draftActions}</div>
    </LocalDialog>}
    {viewer && <PhotoViewer photo={viewer} onClose={() => setViewer(undefined)} />}
    {canReviewPrices && priceEdit && (!priceEdit.productId || priceProduct) && <ReferencePriceEditor key={priceEdit.productId ?? "batch"}
      data={data} store={store} supplier={supplier} product={priceProduct} busy={writing} onClose={() => setPriceEdit(undefined)} onApprove={onReviewPrices} />}
    {editingProduct && <CatalogueProductEditor key={editingProduct.id} data={data} store={store} supplier={supplier} product={editingProduct}
      busy={writing} commit={commit} role={role} shared={shared} photosFirst={editor?.photosFirst} onClose={() => setEditor(undefined)} />}
    {viewedProduct && <LocalDialog title="商品详情" closeLabel="关闭" onClose={() => setDetailsId("")}>
      <h3>{data.productDetails?.[viewedProduct.id]?.alias || viewedProduct.name}</h3>
      <p>{viewedProduct.name}</p>
      <p>商品编码：{viewedProduct.code || "未记录"}</p>
      <p>分类：{labelFor(categoryFor(viewedProduct))}</p>
      <p>规格：{viewedProduct.pack || "待确认"} · 购买单位：{viewedProduct.unit || "待确认"}</p>
      <p>每次加减数量：{stepForProduct(viewedProduct)} · {purchaseUnitLabel(viewedProduct.unit)}</p>
      <p>{priceDetail(priceFor(data, store, viewedProduct))}</p>
      {viewedProduct.issues.length > 0 && <ul>{viewedProduct.issues.map(issue => <li key={issue}>{issue}</li>)}</ul>}
      {data.productDetails?.[viewedProduct.id]?.note && <p className={styles.productNote}>{data.productDetails[viewedProduct.id].note}</p>}
      <p>最近下单：{stats.get(viewedProduct.id)?.lastDate || "暂无记录"}</p>
      <p>近 {period} 天下单：{stats.get(viewedProduct.id)?.count ?? 0} 次</p>
      <button type="button" onClick={() => { setDetailsId(""); setEditor({ id: viewedProduct.id }); }}>编辑商品</button>
      {canReviewPrices && <button type="button" onClick={() => { setDetailsId(""); setPriceEdit({ productId: viewedProduct.id }); }}>编辑价格</button>}
    </LocalDialog>}
  </>;
}

function shortPrice(price: ReturnType<typeof priceFor>) {
  return price?.currency ? `${price.currency} ${price.amount}${price.basis === "unknown" ? " · GST 待确认" : ""}` : "价格待确认";
}

function priceDetail(price: ReturnType<typeof priceFor>) {
  if (!price) return "价格待确认：尚未记录参考单价。";
  return `参考单价：${price.amount} ${price.currency || "（币种待确认）"} · ${price.basis === "gross" ? "含 GST" : price.basis === "net" ? "未含 GST" : "GST 口径待确认"}`;
}
