import { useRef, useState, type ReactNode } from "react";
import type { Product } from "../../lib/supply/catalog";
import { EMPTY_DETAILS, PHOTO_LIMIT, preparePhotos, type Photo, type ProductDetails as Details } from "../../lib/supply/photos";
import { LocalDialog, PhotoGallery, PhotoPicker } from "./PhotoGallery";
import styles from "../../styles/Supply.module.css";

export function ProductDetailsEditor({ product, initial, initialPhotos, busy, onSave, onClose, showPhotosFirst, extraFields, extraDirty, title, shared }: {
  product?: Product; initial?: Details; initialPhotos?: Photo[]; busy: boolean;
  onSave: (details: Details, photos: Photo[]) => Promise<boolean>;
  onClose: () => void; showPhotosFirst: boolean; extraFields?: ReactNode; extraDirty?: boolean; title?: string; shared?: boolean;
}) {
  const [details, setDetails] = useState(initial ?? EMPTY_DETAILS);
  const [photos, setPhotos] = useState(initialPhotos ?? []);
  const [dirty, setDirty] = useState(false);
  const [ask, setAsk] = useState(false);
  const [working, setWorking] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const preparing = useRef(false);
  const locked = working || busy;
  const cover = photos.find(photo => photo.id === details.coverId) ?? photos[0];
  function close() {
    if (locked) return;
    if (dirty || extraDirty) setAsk(true);
    else onClose();
  }
  function updatePhotos(next: Photo[]) {
    setPhotos(next);
    setDirty(true);
    setAsk(false);
  }
  async function add(files: File[], replace?: string) {
    if (preparing.current || busy) return;
    preparing.current = true;
    setWorking(true);
    setError("");
    setStatus("Preparing product photos locally…");
    try {
      const added = await preparePhotos(files, "product", replace ? 1 : PHOTO_LIMIT - photos.length);
      const digests = new Set(photos.filter(photo => photo.id !== replace).map(photo => photo.digest));
      for (const photo of added) {
        if (digests.has(photo.digest)) throw new Error("That photo is already attached to this product.");
        digests.add(photo.digest);
      }
      updatePhotos(replace ? photos.map(photo => photo.id === replace ? { ...added[0], id: photo.id } : photo) : [...photos, ...added]);
      setStatus("Photos ready. Save product details to keep them.");
    } catch (problem) {
      setStatus("");
      setError(problem instanceof Error ? problem.message : "Unable to prepare photo.");
    } finally { preparing.current = false; setWorking(false); }
  }
  const textFields = <fieldset disabled={locked} className={styles.grid}>
    <label>中文别名<input maxLength={100} value={details.alias} onChange={e => {
      setDetails({ ...details, alias: e.target.value }); setDirty(true); setAsk(false);
    }} /></label>
    <label>长期商品备注<textarea aria-label="长期商品备注" maxLength={2000} rows={3}
      placeholder="储存位置、包装特征、购买注意事项或替代品" value={details.note} onChange={e => {
        setDetails({ ...details, note: e.target.value }); setDirty(true); setAsk(false);
      }} /></label>
  </fieldset>;

  return <LocalDialog title={title ?? "商品资料"} onClose={close} closeLabel="关闭" closeDisabled={locked}>
    {product && <p><strong>{product.name}</strong> · {product.code} · {product.pack ?? "Pack unconfirmed"}</p>}
    <p>照片和长期备注保存{shared ? "到当前门店" : "在本浏览器"}。本次订单备注单独填写。</p>
    {!product && extraFields}
    {!showPhotosFirst && textFields}
    <h3>商品照片</h3>
    <p>JPG 或 PNG，每张不超过 12 MB，最多 12 张。</p>
    <PhotoPicker label="选择商品照片" disabled={locked} onFiles={files => void add(files)} />
    <PhotoGallery photos={photos} cover={cover?.id} disabled={locked} onChange={updatePhotos} onCover={id => {
      setDetails({ ...details, coverId: id }); setDirty(true); setAsk(false);
    }} onReplace={(id, file) => void add([file], id)} />
    {showPhotosFirst && textFields}
    {product && extraFields}
    {error && <p className={styles.error} role="alert">{error}</p>}
    {status && <p role="status">{status}</p>}
    <button type="button" disabled={locked || (!dirty && !extraDirty)} onClick={async () => {
      setError("");
      setStatus("Saving product details locally…");
      try {
        if (await onSave({ alias: details.alias.trim(), note: details.note.trim(), coverId: cover?.id }, photos)) onClose();
        else throw new Error("Save failed. Previously saved details are unchanged. Your edits are still here.");
      } catch (problem) {
        setStatus("");
        setError(problem instanceof Error ? problem.message : "Unable to save product details.");
      }
    }} className={styles.primary}>保存商品</button>
    {ask && <div className={styles.actions}><p>放弃尚未保存的商品修改？</p>
      <button type="button" onClick={onClose}>放弃修改</button>
      <button type="button" onClick={() => setAsk(false)}>继续编辑</button>
    </div>}
  </LocalDialog>;
}
