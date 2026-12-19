import { useEffect, useMemo, useRef, useState } from 'react';
import { groupModels, modelName, type ProviderInfo } from '../../lib/modelGroups';

/** Providers to group a list by, as the chat's model picker does. */
export interface ComboGroups { defaultName: string | null; providers: ProviderInfo[] }

/**
 * Text input with a dropdown of model ids. Unlike a <datalist>, opening it shows every model;
 * the list only narrows once the user types something new. With `groups`, the list is split under a heading per
 * provider and names show without the "provider::" prefix (the full id is still what is saved).
 */
export function ModelCombo({ id, value, options, placeholder, onChange, free, inputs, groups }: {
  id: string;
  value: string;
  options: string[];
  placeholder?: string;
  /** Models that cost nothing (id -> why): their names are shown in green. */
  free?: Record<string, string>;
  /** What each model reads (missing = text only): shown as small labels. */
  inputs?: Record<string, string[]>;
  onChange: (v: string) => void;
  groups?: ComboGroups;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState<string | null>(null); // null = not typed since opening: show all
  const [active, setActive] = useState(0);
  const wrap = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);

  const slugs = useMemo(() => new Set((groups?.providers ?? []).map((p) => p.slug)), [groups]);
  const short = (m: string) => (groups ? modelName(m, slugs) : m);
  const providerOf = (m: string) => { const s = short(m); return s === m ? null : groups?.providers.find((p) => m.startsWith(`${p.slug}::`))?.name ?? null; };

  // Grouped by provider (one heading each), in the order the rows are shown; keys move through `shown` in that order.
  const sections = useMemo(() => {
    const q = query?.trim().toLowerCase();
    const hits = q ? options.filter((m) => m.toLowerCase().includes(q)) : options;
    if (!groups) return [{ name: '', models: hits }];
    const g = groupModels(hits, groups.defaultName, groups.providers).filter((x) => x.models.length);
    return g.length > 1 ? g.map((x) => ({ name: x.name, models: x.models })) : [{ name: '', models: hits }];
  }, [options, query, groups]);
  const shown = useMemo(() => sections.flatMap((s) => s.models), [sections]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) close(); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  // Start on the current model when opening, and keep the highlighted row in view.
  useEffect(() => {
    if (open && query === null) setActive(Math.max(0, shown.indexOf(value)));
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    list.current?.querySelector(`[data-i="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active, open, shown]);

  const show = () => { if (options.length) { setOpen(true); setQuery(null); } };
  const close = () => { setOpen(false); setQuery(null); };
  const pick = (m: string) => { onChange(m); close(); };
  // What was typed, as a full id: a name shown without its provider becomes that provider's model again.
  const resolve = (typed: string) => {
    if (!groups || options.includes(typed)) return typed;
    const same = options.filter((m) => short(m) === typed.trim());
    return same.length === 1 ? same[0] : typed;
  };
  const from = providerOf(value.trim());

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
        className={`text-input model-combo__input${free?.[value.trim()] ? ' is-free' : ''}`}
        value={short(value)}
        title={[from ? `On ${from}` : '', free?.[value.trim()] ? `Free: ${free[value.trim()]}` : ''].filter(Boolean).join(' · ') || undefined}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        role="combobox"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        onFocus={show}
        onClick={() => { if (!open) show(); }}
        onKeyDown={onKey}
        onChange={(e) => { onChange(resolve(e.target.value)); setQuery(e.target.value); setActive(0); if (options.length) setOpen(true); }}
      />
      {options.length > 0 && (
        <button type="button" className="model-combo__toggle" tabIndex={-1} aria-label={open ? 'Hide models' : 'Show all models'} onMouseDown={(e) => e.preventDefault()} onClick={() => (open ? close() : show())}>
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden><path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
      )}
      {open && (
        <ul className="model-combo__list" id={`${id}-list`} role="listbox" ref={list}>
          {shown.length ? sections.map((sec, si) => {
            const base = sections.slice(0, si).reduce((n, s) => n + s.models.length, 0);
            return [
              sec.name ? <li key={`h-${sec.name}`} role="presentation" className="model-combo__group">{sec.name}</li> : null,
              ...sec.models.map((m, j) => {
                const i = base + j;
                return (
                  <li
                    key={m}
                    data-i={i}
                    role="option"
                    aria-selected={m === value}
                    title={m}
                    className={`model-combo__item${i === active ? ' is-active' : ''}${m === value ? ' is-current' : ''}`}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setActive(i)}
                    onClick={() => pick(m)}
                  ><ModelName name={short(m)} why={free?.[m]} />{inputs && <InputTags list={inputs[m]} />}</li>
                );
              }),
            ];
          }) : <li className="model-combo__empty">No listed model matches. You can still use what you typed.</li>}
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

/** A model name, in green when the model costs nothing; the tooltip says why. */
export function ModelName({ name, why }: { name: string; why?: string }) {
  return why ? <span className="free-name" title={`Free: ${why}`}>{name}</span> : <>{name}</>;
}
