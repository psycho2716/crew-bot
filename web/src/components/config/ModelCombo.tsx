import { useEffect, useMemo, useRef, useState } from 'react';

/**
 * Text input with a dropdown of model ids. Unlike a <datalist>, opening it shows every model;
 * the list only narrows once the user types something new.
 */
export function ModelCombo({ id, value, options, placeholder, onChange, free, inputs }: {
  id: string;
  value: string;
  options: string[];
  placeholder?: string;
  /** Models that cost nothing (id -> why): shown with a "(free)" tag. */
  free?: Record<string, string>;
  /** What each model reads (missing = text only): shown as small labels. */
  inputs?: Record<string, string[]>;
  onChange: (v: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState<string | null>(null); // null = not typed since opening: show all
  const [active, setActive] = useState(0);
  const wrap = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);

  const shown = useMemo(() => {
    const q = query?.trim().toLowerCase();
    return q ? options.filter((m) => m.toLowerCase().includes(q)) : options;
  }, [options, query]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) close(); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  // Start on the current model when opening, and keep the highlighted row in view.
  useEffect(() => {
    if (open && query === null) setActive(Math.max(0, options.indexOf(value)));
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    list.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [active, open, shown]);

  const show = () => { if (options.length) { setOpen(true); setQuery(null); } };
  const close = () => { setOpen(false); setQuery(null); };
  const pick = (m: string) => { onChange(m); close(); };

  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) { show(); return; }
      const n = shown.length; if (!n) return;
      setActive((a) => (a + (e.key === 'ArrowDown' ? 1 : -1) + n) % n);
    } else if (e.key === 'Enter' && open && shown[active]) {
      e.preventDefault(); pick(shown[active]);
    } else if (e.key === 'Escape' && open) {
      e.preventDefault(); e.stopPropagation(); close();
    }
  };

  return (
    <div className="model-combo" ref={wrap}>
      <input
        id={id}
        className="text-input model-combo__input"
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        role="combobox"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        onFocus={show}
        onClick={() => { if (!open) show(); }}
        onKeyDown={onKey}
        onChange={(e) => { onChange(e.target.value); setQuery(e.target.value); setActive(0); if (options.length) setOpen(true); }}
      />
      {free?.[value.trim()] && <span className="model-combo__free"><FreeTag why={free[value.trim()]} /></span>}
      {options.length > 0 && (
        <button type="button" className="model-combo__toggle" tabIndex={-1} aria-label={open ? 'Hide models' : 'Show all models'} onMouseDown={(e) => e.preventDefault()} onClick={() => (open ? close() : show())}>
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden><path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
      )}
      {open && (
        <ul className="model-combo__list" id={`${id}-list`} role="listbox" ref={list}>
          {shown.length ? shown.map((m, i) => (
            <li
              key={m}
              role="option"
              aria-selected={m === value}
              className={`model-combo__item${i === active ? ' is-active' : ''}${m === value ? ' is-current' : ''}`}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(m)}
            >{m}{free?.[m] && <FreeTag why={free[m]} />}{inputs && <InputTags list={inputs[m]} />}</li>
          )) : <li className="model-combo__empty">No listed model matches. You can still use what you typed.</li>}
        </ul>
      )}
    </div>
  );
}

const INPUT_LABEL: Record<string, string> = { text: 'Text', image: 'Image', audio: 'Audio', video: 'Video', file: 'File' };

/** What a model can read, as small labels: Text · Image · Audio. `list` missing = text only. */
export function InputTags({ list }: { list?: string[] }) {
  const ins = list?.length ? list : ['text'];
  return (
    <span className="input-tags" title={`Reads ${ins.map((k) => (INPUT_LABEL[k] ?? k).toLowerCase()).join(', ')}`}>
      {ins.map((k) => <span key={k} className={`input-tag is-${k}`}>{INPUT_LABEL[k] ?? k}</span>)}
    </span>
  );
}

/** "(free)" after a model name; the tooltip says why it costs nothing. */
export function FreeTag({ why }: { why: string }) {
  return <span className="free-tag" title={`Free: ${why}`}>(free)</span>;
}
