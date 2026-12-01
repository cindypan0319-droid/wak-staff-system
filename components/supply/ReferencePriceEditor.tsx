import { useRef, useState } from "react";
import type { Product } from "../../lib/supply/catalog";
import { melbourneDay } from "../../lib/supply/delivery";
import { priceFor, type Data } from "../../lib/supply/model";
import { parsePriceText, readPriceTable, type PriceListRow } from "../../lib/supply/price-list";
import { normalizeReferencePrice, referenceCandidates, updateReferencePrices, type ReferencePriceInput, type ReferencePriceSource } from "../../lib/supply/reference-prices";
import { purchaseUnitLabel } from "../../lib/supply/unit-label";
import { LocalDialog } from "./PhotoGallery";
import styles from "../../styles/Supply.module.css";

type Approve = (rows: ReferencePriceInput[], source: ReferencePriceSource, version: number) => Promise<void>;
function priceText(price: ReturnType<typeof priceFor>, unit?: string | null) {
  return price ? `${price.currency || "币种待确认"} ${price.amount} / ${purchaseUnitLabel(unit)} · ${price.basis === "gross" ? "含 GST" : price.basis === "net" ? "未含 GST" : "GST 待确认"}${price.effective ? " · " + price.effective : ""}` : "无参考价";
}

export function ReferencePriceEditor({ data, store, supplier, product, busy, onClose, onApprove }: {
  data: Data; store: string; supplier: string; product?: Product; busy: boolean; onClose: () => void; onApprove: Approve;
}) {
  const now = new Date(), today = melbourneDay(now);
  const [version, setVersion] = useState(data.version);
  const current = product ? priceFor(data, store, product) : null;
  const [entry, setEntry] = useState(() => ({
    amount: current?.amount ?? "", unit: product?.unit ?? "", currency: current?.currency ?? product?.referenceTerms?.currency ?? "",
    basis: current?.basis === "unknown" ? "" : current?.basis ?? "", effective: today,
  }));
  const [source, setSource] = useState("");
  const [paste, setPaste] = useState("");
  const [rows, setRows] = useState<PriceListRow[]>([]);
  const [decisions, setDecisions] = useState<Record<string, string>>({});
  const [exclude, setExclude] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const saving = useRef(false);
  const [singlePreview, setSinglePreview] = useState<ReferencePriceInput>();
  const describe = (row: PriceListRow) => {
    const match = referenceCandidates(data.catalog.products, row.supplier, row.code, row.name);
    const chosen = match.candidates.find(candidate => candidate.id === decisions[row.position]) ?? (match.exact ? match.candidates[0] : undefined);
    const validate = (productId: string) => normalizeReferencePrice({ ...row, productId, basis: row.basis as ReferencePriceInput["basis"] }, now);
    let valid: ReferencePriceInput | undefined, reason = "";
    if (!row.amount.trim()) reason = "空白价格，跳过且不覆盖旧价。";
    else if (!chosen) reason = match.candidates.length ? "无法唯一匹配，请手动选商品。" : "没有此供应商的候选商品。";
    else {
      try {
        valid = validate(chosen.id);
        updateReferencePrices(data, store, [valid], { kind: "list", label: "预览" }, "", now);
      } catch (error) { valid = undefined; reason = (error as Error).message; }
    }
    return { match, chosen, valid, reason };
  };
  const results = rows.map(row => ({ row, ...describe(row) }));
  const selected = results.flatMap(result => result.valid && !exclude.includes(result.row.position) ? [result.valid] : []);
  const duplicate = selected.length !== new Set(selected.map(row => row.productId)).size;
  function acceptRows(next: PriceListRow[], filename: string) {
    setRows(next); setSource(filename); setVersion(data.version); setDecisions({}); setExclude([]); setConfirming(false); setError("");
  }
  async function readFile(file: File) {
    setReading(true); setError(""); setRows([]); setConfirming(false);
    try {
      if (file.size > 4 * 1024 * 1024) throw new Error("请选择 4 MB 以下的价格清单。");
      if (/\.xlsx$/i.test(file.name)) {
        const { Workbook } = await import("exceljs");
        const workbook = new Workbook();
        await workbook.xlsx.load(await file.arrayBuffer());
        const sheet = workbook.worksheets[0];
        if (!sheet || sheet.rowCount > 1000 || sheet.columnCount > 100) throw new Error("请把价格数据放在第一个工作表，最多 100 列。");
        const table = Array.from({ length: sheet.rowCount }, (_, index) => Array.from({ length: sheet.columnCount }, (_, column) => {
          const cell = sheet.getRow(index + 1).getCell(column + 1);
          const value = cell.value instanceof Date ? cell.value : cell.result;
          return value instanceof Date ? value.toISOString().slice(0, 10) : cell.text;
        }));
        acceptRows(readPriceTable(table, sheet.name, supplier), file.name.slice(0, 180));
      } else if (/\.(csv|tsv|txt)$/i.test(file.name)) acceptRows(readPriceTable(parsePriceText(await file.text()), "清单", supplier), file.name.slice(0, 180));
      else throw new Error("请选择 .xlsx、CSV 或 TSV 文件。");
    } catch (error) { setError((error as Error).message); }
    finally { setReading(false); }
  }
  async function save(inputs: ReferencePriceInput[], kind: ReferencePriceSource["kind"]) {
    if (saving.current || busy || !confirming) return;
    saving.current = true; setError("");
    try { await onApprove(inputs, { kind, label: source }, version); onClose(); }
    catch (error) { setError((error as Error).message); }
    finally { saving.current = false; }
  }
  const locked = busy || reading;
  return <LocalDialog title={product ? "编辑价格" : "批量更新价格"} closeLabel="关闭" closeDisabled={locked} onClose={onClose}>
    {error && <p className={styles.error} role="alert">{error}</p>}
    {data.version !== version && <p className={styles.ruleWarning}>采购资料已更新，请重新生成预览。</p>}
    {product ? <>
      <p><strong>{product.name}</strong> · {product.code} · 当前：{priceText(current, product.unit)}</p>
      <fieldset className={styles.grid} disabled={locked}>
        {([["amount", "新单价"], ["unit", "购买单位"], ["currency", "币种"], ["effective", "生效日期"]] as const).map(([id, label]) =>
          <label key={id}>{label}<input aria-label={label} type={id === "effective" ? "date" : "text"} max={id === "effective" ? today : undefined}
            value={entry[id]} onChange={event => { setEntry({ ...entry, [id]: event.target.value }); setSinglePreview(undefined); setConfirming(false); }} /></label>)}
        <label>GST 口径<select aria-label="价格 GST 口径" value={entry.basis} onChange={event => {
          setEntry({ ...entry, basis: event.target.value }); setSinglePreview(undefined); setConfirming(false);
        }}><option value="">选择</option><option value="net">未含 GST</option><option value="gross">含 GST</option></select></label>
        <label>价格来源<input aria-label="价格来源" placeholder="例如供应商报价单" maxLength={180} value={source} onChange={event => {
          setSource(event.target.value); setSinglePreview(undefined); setConfirming(false);
        }} /></label>
      </fieldset>
      <button type="button" disabled={locked} onClick={() => {
        setError(""); setSinglePreview(undefined); setConfirming(false);
        try {
          const next = normalizeReferencePrice({ ...entry, productId: product.id, basis: entry.basis as ReferencePriceInput["basis"] }, now);
          updateReferencePrices(data, store, [next], { kind: "manual", label: source }, "", now);
          setVersion(data.version); setSinglePreview(next);
        } catch (error) { setError((error as Error).message); }
      }}>预览价格</button>
      {singlePreview && <p>拟更新：{priceText(singlePreview, singlePreview.unit)}。历史订单不会改写。</p>}
      {!!data.referencePriceHistory?.some(row => row.productId === product.id) && <details><summary>价格变更历史</summary>
        {data.referencePriceHistory.filter(row => row.productId === product.id).slice().reverse().map(row => <p className={styles.line} key={row.at + row.productId}>
          {priceText(row.old, row.oldUnit)} → {priceText(row.next, row.unit)}<br />{melbourneDay(new Date(row.at))} · {row.source.label} · 审核人：{row.reviewer}
        </p>)}
      </details>}
    </> : <>
      <p>列名示例：供应商、商品编码、商品名称、单价、购买单位、币种、GST 口径、生效日期。供应商留空时使用 {supplier}。支持 Excel 首个工作表、CSV、TSV。</p>
      <label>选价格文件<input aria-label="选价格文件" type="file" accept=".xlsx,.csv,.tsv,.txt" disabled={locked}
        onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void readFile(file); }} /></label>
      <label>或粘贴清单<textarea aria-label="粘贴价格清单" rows={4} maxLength={200000} value={paste} onChange={event => setPaste(event.target.value)} /></label>
      <button type="button" disabled={locked || !paste.trim()} onClick={() => {
        setRows([]); setConfirming(false);
        try { acceptRows(readPriceTable(parsePriceText(paste), "粘贴清单", supplier), "业主粘贴价格清单"); }
        catch (error) { setError((error as Error).message); }
      }}>预览批量价格</button>
      {!!results.length && <div className={styles.priceBatch}>
        <p role="status">选中 {selected.length} 项，{results.filter(item => !item.valid).length} 项须确认或跳过。</p>
        {duplicate && <p role="alert" className={styles.error}>同一商品被选中多次，请取消重复行。</p>}
        {results.map(({ row, match, chosen, valid, reason }) => <div key={row.position} className={styles.line}>
          <strong>{row.supplier} · {row.code || row.name || "未提供商品"} · {row.position}</strong>
          {!!row.amount && !match.exact && !!match.candidates.length && <label>人工匹配
            <select aria-label={`${row.position} 人工匹配`} disabled={locked} value={decisions[row.position] || ""} onChange={event => {
              setDecisions({ ...decisions, [row.position]: event.target.value }); setConfirming(false);
            }}><option value="">未确认</option>{match.candidates.map(candidate =>
              <option value={candidate.id} key={candidate.id}>{candidate.name} · {candidate.code} · {candidate.pack}</option>)}</select>
          </label>}
          {chosen && <p>{chosen.name} · 旧值：{priceText(priceFor(data, store, chosen), chosen.unit)}</p>}
          {row.amount && <p>新值：{row.currency || "币种待确认"} {row.amount} · {purchaseUnitLabel(row.unit)} · {row.basis || "GST 待确认"} · {row.effective || "日期待确认"}</p>}
          {reason && <p className={styles.muted}>{reason}</p>}
          {valid && <label className={styles.check}><input type="checkbox" disabled={locked} checked={!exclude.includes(row.position)}
            onChange={event => { setExclude(event.target.checked ? exclude.filter(value => value !== row.position) : [...exclude, row.position]); setConfirming(false); }} /> 采用这条价格</label>}
        </div>)}
      </div>}
    </>}
    {(singlePreview || selected.length > 0) && <div className={styles.line}>
      <label className={styles.check}><input type="checkbox" disabled={locked || duplicate || data.version !== version} checked={confirming}
        onChange={event => setConfirming(event.target.checked)} /> 我已核对选择、单位、价格和生效日期</label>
      <button className={styles.primary} type="button" disabled={!confirming || locked || duplicate || data.version !== version}
        onClick={() => void save(singlePreview ? [singlePreview] : selected, product ? "manual" : "list")}>确认更新 {singlePreview ? 1 : selected.length} 项价格</button>
    </div>}
  </LocalDialog>;
}
