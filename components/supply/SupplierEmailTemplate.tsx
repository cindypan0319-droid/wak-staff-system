import { useState } from "react";
import type { SupplierProfile } from "../../lib/supply/delivery";
import { emailCopiesValid, sampleOrderEmail, templateAddressValid, type OrderEmailTemplate } from "../../lib/supply/order-email";
import styles from "../../styles/Supply.module.css";

const initialFields = [
  ["fromEmail", "建议发件邮箱", "email"], ["recipient", "收件邮箱", "email"], ["cc", "抄送邮箱（可选）", "text"],
  ["subject", "默认主题", "text"], ["contact", "写给谁", "text"], ["salutation", "称呼", "text"],
  ["shop", "店名", "text"], ["sender", "联系人姓名", "text"], ["phone", "联系方式", "text"], ["customer", "供应商客户号", "text"],
] as const;
const textFields = [
  ["body", "清单前的问候与说明"], ["address", "送货地址"], ["instructions", "清单后的附加说明"], ["thanks", "清单后的感谢"], ["signature", "署名"],
] as const;

export function SupplierEmailTemplate({ supplier, saved, busy, onSave }: {
  supplier: string; saved?: SupplierProfile; busy: boolean; onSave: (template: OrderEmailTemplate) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [preview, setPreview] = useState(false);
  const [template, setTemplate] = useState<OrderEmailTemplate>(saved?.orderEmail ?? {});
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const example = sampleOrderEmail(supplier, editing ? { url: "", note: "", ...saved, orderEmail: template } : saved);

  async function copy(value: string, label: string) {
    try { await navigator.clipboard.writeText(value); setStatus(`示例${label}已复制。`); }
    catch { setStatus("无法访问剪贴板，请在只读框里手动复制。"); }
  }
  return <details className={styles.templateSection}><summary>订购邮件模板</summary>
    <p>本模板只用于 {supplier}。网页不能指定邮件 App 的实际发件账号；发送前请核对。不会自动发信。</p>
    <div className={styles.actions}>
      <button type="button" disabled={busy} onClick={() => { setTemplate(saved?.orderEmail ?? {}); setEditing(!editing); setError(""); }}>{editing ? "取消模板编辑" : "编辑邮件模板"}</button>
      <button type="button" onClick={() => setPreview(!preview)} aria-expanded={preview}>{preview ? "收起示例" : "查看完整示例"}</button>
    </div>
    {editing && <form onSubmit={event => {
      event.preventDefault(); setStatus(""); setError("");
      if ([template.fromEmail, template.recipient].some(value => !!value?.trim() && !templateAddressValid(value)) ||
          (template.cc && !emailCopiesValid(template.cc))) { setError("请检查发件、收件或抄送邮箱。多个抄送用逗号分隔。"); return; }
      void onSave({ ...template, fromEmail: template.fromEmail?.trim(), recipient: template.recipient?.trim(), cc: template.cc?.trim() })
        .then(ok => { if (ok) { setEditing(false); setStatus("订购邮件模板已保存。"); } else setError("模板未保存。修改仍在此处。"); });
    }}>
      <fieldset disabled={busy} className={styles.grid}>
        {initialFields.map(([field, label, type]) => <label key={field}>{label}<input aria-label={label} type={type} maxLength={300}
          value={template[field] ?? ""} onChange={event => setTemplate({ ...template, [field]: event.target.value })} /></label>)}
        <label>商品清单插入位置<select aria-label="商品清单插入位置" value={template.itemsPosition ?? "after_details"}
          onChange={event => setTemplate({ ...template, itemsPosition: event.target.value as OrderEmailTemplate["itemsPosition"] })}>
          <option value="after_details">订单与送货资料之后</option><option value="before_details">订单与送货资料之前</option>
        </select></label>
        {textFields.map(([field, label]) => <label key={field}>{label}<textarea aria-label={label} maxLength={2000} rows={3}
          value={template[field] ?? ""} onChange={event => setTemplate({ ...template, [field]: event.target.value })} /></label>)}
      </fieldset>
      <p className={styles.muted}>可用变量：{"{supplier}、{reference}、{deliveryDate}、{address}、{shop}、{sender}、{phone}"}。示例和订单默认不含参考价。</p>
      <button type="submit" className={styles.primary} disabled={busy}>保存邮件模板</button>
    </form>}
    {preview && <section className={styles.templateExample} aria-label="示例邮件">
      <strong>示例邮件 · 不创建订单、不发送</strong>
      {example.fromEmail && <p>建议发件邮箱：{example.fromEmail}</p>}
      {example.recipient && <p>收件邮箱：{example.recipient}{example.cc && ` · 抄送：${example.cc}`}</p>}
      <label>示例主题<input aria-label="示例主题" readOnly value={example.subject} /></label>
      <button type="button" onClick={() => void copy(example.subject, "主题")}>复制示例主题</button>
      <label>示例正文<textarea aria-label="示例正文" rows={13} readOnly value={example.body} /></label>
      <button type="button" onClick={() => void copy(example.body, "正文")}>复制示例正文</button>
    </section>}
    {status && <p role="status">{status}</p>}
    {error && <p role="alert" className={styles.error}>{error}</p>}
  </details>;
}
