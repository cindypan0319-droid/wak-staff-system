import { useEffect, useRef, useState, type ReactNode } from "react";
import { isDeferredAttachment, resolveAttachment, type Attachment } from "../../lib/supply/attachments";
import { PHOTO_ACCEPT, type Photo, type Rotation } from "../../lib/supply/photos";
import styles from "../../styles/Supply.module.css";

export function PhotoPicker({ label, disabled, onFiles, multiple = true }: {
  label: string; disabled?: boolean; onFiles: (files: File[]) => void; multiple?: boolean;
}) {
  const picker = useRef<HTMLInputElement>(null), camera = useRef<HTMLInputElement>(null);
  function picked(input: HTMLInputElement) {
    const files = Array.from(input.files ?? []);
    input.value = "";
    if (files.length) onFiles(files);
  }
  return <div className={styles.actions}>
    <button type="button" disabled={disabled} onClick={() => picker.current?.click()}>{label}</button>
    <button type="button" disabled={disabled} onClick={() => camera.current?.click()}>Take photo</button>
    <input ref={picker} hidden type="file" aria-label={`${label} files`} accept={PHOTO_ACCEPT} multiple={multiple}
      disabled={disabled} onChange={e => picked(e.currentTarget)} />
    <input ref={camera} hidden type="file" aria-label={`${label} camera`} accept="image/*" capture="environment"
      disabled={disabled} onChange={e => picked(e.currentTarget)} />
  </div>;
}

function useBlobAttribute<T extends HTMLElement>(attachment: Attachment, attribute: "src" | "href", nearViewport = false) {
  const ref = useRef<T>(null);
  const [result, setResult] = useState<{ attachment: Attachment; failed: boolean }>();
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    let cancelled = false, url: string | undefined, observer: IntersectionObserver | undefined;
    const load = async () => {
      try {
        const blob = await resolveAttachment(attachment);
        if (cancelled) return;
        url = URL.createObjectURL(blob);
        element.setAttribute(attribute, url);
        setResult({ attachment, failed: false });
      } catch {
        if (!cancelled) setResult({ attachment, failed: true });
      }
    };
    if (nearViewport && isDeferredAttachment(attachment) && typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          observer?.disconnect();
          void load();
        }
      }, { rootMargin: "160px" });
      observer.observe(element);
    } else void load();
    return () => {
      cancelled = true;
      observer?.disconnect();
      element.removeAttribute(attribute);
      if (url) URL.revokeObjectURL(url);
    };
  }, [attachment, attribute, nearViewport]);
  return { ref, ready: result?.attachment === attachment && !result.failed, failed: result?.attachment === attachment && result.failed };
}

export function BlobLink({ blob, children }: { blob: Attachment; children: ReactNode }) {
  const { ref, ready, failed } = useBlobAttribute<HTMLAnchorElement>(blob, "href");
  return <a ref={ref} target="_blank" rel="noopener noreferrer" aria-disabled={!ready}>
    {failed ? "附件暂时无法打开" : children}
  </a>;
}

export function PhotoImage({ photo, expanded = false }: { photo: Photo; expanded?: boolean }) {
  const { ref, failed } = useBlobAttribute<HTMLImageElement>(expanded ? photo.image : photo.thumb, "src", !expanded);
  return <span className={expanded ? styles.photoFull : styles.photoFrame}>
    {/* eslint-disable-next-line @next/next/no-img-element */}
    {failed ? <small>照片暂不可用</small> : <img ref={ref} alt={photo.name} decoding="async" style={{ transform: `rotate(${photo.rotation}deg)` }} />}
  </span>;
}

export function LocalDialog({ title, onClose, children, closeLabel = "Close", className, closeDisabled }: {
  title: string; onClose: () => void; children: ReactNode; closeLabel?: string; className?: string; closeDisabled?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return <dialog className={className ? `${styles.localDialog} ${className}` : styles.localDialog} ref={dialog} aria-label={title}
    onCancel={event => { event.preventDefault(); if (!closeDisabled) onClose(); }}>
    <div className={styles.dialogHeading}><h2>{title}</h2><button type="button" disabled={closeDisabled} onClick={onClose}>{closeLabel}</button></div>
    {children}
  </dialog>;
}

export function PhotoViewer({ photo, onClose }: { photo: Photo; onClose: () => void }) {
  return <LocalDialog title={photo.name} onClose={onClose}>
    <PhotoImage photo={photo} expanded />
    <p><BlobLink blob={photo.image}>Open full-size file for zoom</BlobLink></p>
  </LocalDialog>;
}

export function PhotoGallery({ photos, cover, disabled, onChange, onCover, onReplace }: {
  photos: Photo[]; cover?: string; disabled?: boolean;
  onChange: (photos: Photo[]) => void; onCover?: (id: string) => void; onReplace?: (id: string, file: File) => void;
}) {
  const [viewId, setViewId] = useState("");
  const [removeId, setRemoveId] = useState("");
  const selected = photos.find(photo => photo.id === viewId);
  function move(index: number, offset: number) {
    const updated = photos.slice();
    [updated[index], updated[index + offset]] = [updated[index + offset], updated[index]];
    onChange(updated);
  }
  return <>
    <div className={styles.photoGrid}>
      {photos.map((photo, index) => <article key={photo.id} className={styles.photoTile}>
        <button type="button" className={styles.photoButton} aria-label={`Preview ${photo.name}`} onClick={() => setViewId(photo.id)}>
          <PhotoImage photo={photo} />
        </button>
        <p>{index + 1}. {photo.name}{cover === photo.id && " · Cover"}</p>
        <div className={styles.actions}>
          <button type="button" disabled={disabled} aria-label={`Rotate ${photo.name}`} onClick={() => onChange(photos.map(item =>
            item.id === photo.id ? { ...item, rotation: ((item.rotation + 90) % 360) as Rotation } : item))}>Rotate</button>
          <button type="button" disabled={disabled || index === 0} aria-label={`Move ${photo.name} earlier`} onClick={() => move(index, -1)}>↑</button>
          <button type="button" disabled={disabled || index === photos.length - 1} aria-label={`Move ${photo.name} later`} onClick={() => move(index, 1)}>↓</button>
          {onCover && <button type="button" disabled={disabled || cover === photo.id} aria-label={`Use ${photo.name} as cover`} onClick={() => onCover(photo.id)}>Set cover</button>}
          {removeId === photo.id ? <>
            <button type="button" disabled={disabled} aria-label={`Confirm remove ${photo.name}`} onClick={() => {
              setRemoveId("");
              onChange(photos.filter(item => item.id !== photo.id));
            }}>Confirm remove</button>
            <button type="button" onClick={() => setRemoveId("")}>Keep photo</button>
          </> : <button type="button" disabled={disabled} aria-label={`Remove ${photo.name}`} onClick={() => setRemoveId(photo.id)}>Remove</button>}
          {onReplace && <label className={styles.fileButton}>Replace
            <input type="file" accept={PHOTO_ACCEPT} aria-label={`Replace ${photo.name}`} disabled={disabled} onChange={e => {
              const file = e.currentTarget.files?.[0];
              e.currentTarget.value = "";
              if (file) onReplace(photo.id, file);
            }} />
          </label>}
        </div>
      </article>)}
    </div>
    {selected && <PhotoViewer photo={selected} onClose={() => setViewId("")} />}
  </>;
}
