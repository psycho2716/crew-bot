import { useEffect, useRef, useState } from 'react';
import { Modal } from './modals/Modal';
import { Icon } from './Icon';

/** A file to look at: one picked in the composer (not sent yet), or a sent attachment. */
export type ViewableFile =
  | { kind: 'local'; file: File }
  | { kind: 'sent'; id: string; name: string; mime: string; size: number };

type Preview = 'image' | 'pdf' | 'docx' | 'video' | 'audio' | 'text' | 'none';

const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|xml|ya?ml|toml|ini|log|env\.example|html?|css|scss|js|jsx|ts|tsx|mjs|cjs|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|php|sh|ps1|bat|sql|srt|vtt)$/i;
const MAX_TEXT = 2 * 1024 * 1024;

const nameOf = (f: ViewableFile) => (f.kind === 'local' ? f.file.name : f.name);
const mimeOf = (f: ViewableFile) => (f.kind === 'local' ? f.file.type : f.mime) || '';
const sizeOf = (f: ViewableFile) => (f.kind === 'local' ? f.file.size : f.size);

export function previewKind(name: string, mime: string, size: number): Preview {
  const m = mime.toLowerCase();
  if (/^image\/(png|jpe?g|gif|webp|bmp|avif|svg\+xml)$/.test(m) || /\.(png|jpe?g|gif|webp|bmp|avif|svg)$/i.test(name)) return 'image';
  if (m === 'application/pdf' || /\.pdf$/i.test(name)) return 'pdf';
  if (m === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || /\.docx$/i.test(name)) return 'docx';
  if (m.startsWith('video/') || /\.(mp4|webm|mov|m4v)$/i.test(name)) return 'video';
  if (m.startsWith('audio/') || /\.(mp3|wav|ogg|m4a|aac|flac|opus)$/i.test(name)) return 'audio';
  if (size <= MAX_TEXT && (m.startsWith('text/') || /json|xml|javascript|yaml|csv/.test(m) || TEXT_EXT.test(name))) return 'text';
  return 'none';
}

/** The browser type to show a file as. Never text/html: an HTML file is shown as its source. */
function blobType(kind: Preview, name: string, mime: string): string {
  if (kind === 'pdf') return 'application/pdf';
  if (kind === 'image' && /\.svg$/i.test(name)) return 'image/svg+xml';
  return mime && !/html/i.test(mime) ? mime : 'application/octet-stream';
}

/** A rendered Word document is plain page markup; drop anything that could run or navigate this page. */
function defang(root: HTMLElement) {
  root.querySelectorAll('script, iframe, object, embed, form, link[rel="import"]').forEach((el) => el.remove());
  root.querySelectorAll('*').forEach((el) => {
    for (const attr of [...el.attributes]) {
      if (/^on/i.test(attr.name)) el.removeAttribute(attr.name);
      else if (/^(href|src|xlink:href|action|formaction)$/i.test(attr.name) && /^\s*(javascript|data:text\/html|vbscript):/i.test(attr.value)) el.removeAttribute(attr.name);
    }
    if (el instanceof HTMLAnchorElement && el.getAttribute('href') && !el.getAttribute('href')!.startsWith('#')) { el.target = '_blank'; el.rel = 'noopener noreferrer'; }
  });
}

const sizeText = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/**
 * In-app viewer for an attachment. The file is read in the browser (a sent one is fetched as a download)
 * and shown from a local blob, so nothing in it runs: HTML and code show as text, SVG only as an image.
 */
export function FileViewer({ file, onClose }: { file: ViewableFile; onClose: () => void }) {
  const name = nameOf(file);
  const mime = mimeOf(file);
  const size = sizeOf(file);
  const kind = previewKind(name, mime, size);
  // Callers may pass a new object each render; reload only when the file itself changes.
  const source: File | string = file.kind === 'local' ? file.file : file.id;
  const [url, setUrl] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [doc, setDoc] = useState<Blob | null>(null);
  const docRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let gone = false;
    let made: string | null = null;
    (async () => {
      try {
        const raw = file.kind === 'local'
          ? file.file
          : await fetch(`/api/attachments/${file.id}?download`, { credentials: 'same-origin' }).then((r) => {
            if (!r.ok) throw new Error(r.status === 404 ? 'This file is no longer available.' : `Couldn't load the file (${r.status}).`);
            return r.blob();
          });
        if (gone) return;
        if (kind === 'text') { const t = await raw.text(); if (!gone) setText(t); return; }
        if (kind === 'docx') { setDoc(raw); return; }
        if (kind === 'none') return;
        made = URL.createObjectURL(new Blob([raw], { type: blobType(kind, name, mime) }));
        setUrl(made);
      } catch (e: any) {
        if (!gone) setError(e?.message || "Couldn't load the file.");
      }
    })();
    return () => { gone = true; if (made) URL.revokeObjectURL(made); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, kind, name, mime]);

  // Word: render once the file is read and the page container is on screen. The library loads only here.
  useEffect(() => {
    const el = docRef.current;
    if (!doc || !el) return;
    let gone = false;
    (async () => {
      try {
        const { renderAsync } = await import('docx-preview');
        if (gone) return;
        el.replaceChildren();
        await renderAsync(doc, el, undefined, { className: 'docx', inWrapper: true, ignoreLastRenderedPageBreak: true, experimental: true, useBase64URL: true, renderComments: false });
        if (gone) return;
        defang(el);
        setText('');
      } catch (e: any) {
        if (!gone) setError(`Couldn't show this Word file: ${e?.message ?? e}`);
      }
    })();
    return () => { gone = true; };
  }, [doc]);

  const download = () => {
    if (file.kind === 'sent') { window.location.href = `/api/attachments/${file.id}?download`; return; }
    const u = URL.createObjectURL(file.file);
    const a = document.createElement('a');
    a.href = u; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(u), 1000);
  };

  const loading = !error && kind !== 'none' && kind !== 'docx' && url === null && text === null;
  return (
    <Modal onClose={onClose} className="file-viewer" label={`Preview of ${name}`}>
      <div className="modal__header file-viewer__header">
        <div className="file-viewer__title">
          <span className="modal__title" title={name}>{name}</span>
          <span className="file-viewer__meta">{sizeText(size)}</span>
        </div>
        <button type="button" className="file-viewer__btn" onClick={download} aria-label={`Download ${name}`} title="Download"><Icon name="download" size={14} opacity={0.75} /></button>
        <button type="button" className="modal__close" onClick={onClose} aria-label="Close"><Icon name="close" size={14} opacity={0.68} /></button>
      </div>
      <div className={`file-viewer__body is-${kind}`}>
        {error ? <div className="file-viewer__empty">{error}</div>
          : loading ? <div className="file-viewer__empty">Loading…</div>
          : kind === 'image' ? <img src={url!} alt={name} />
          : kind === 'pdf' ? <iframe src={url!} title={name} />
          : kind === 'docx' ? <>{text === null && <div className="file-viewer__empty">Loading…</div>}<div className="file-viewer__docx" ref={docRef} hidden={text === null} /></>
          : kind === 'video' ? <video src={url!} controls autoPlay={false} />
          : kind === 'audio' ? <audio src={url!} controls />
          : kind === 'text' ? <pre>{text}</pre>
          : (
            <div className="file-viewer__empty">
              <Icon name="file" size={28} opacity={0.5} />
              <div>There's no preview for this kind of file.</div>
              <button type="button" className="btn btn--secondary" onClick={download}>Download</button>
            </div>
          )}
      </div>
    </Modal>
  );
}
