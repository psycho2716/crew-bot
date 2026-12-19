import { useEffect, useMemo, useRef, useState } from 'react';
import type { Bot } from '@shared/types';
import { configApi, type AutoModels } from '../lib/configApi';
import { loadModelCatalog, subscribeModelCatalog, type ModelCatalog } from '../lib/modelCatalog';
import { useConfigUI } from '../configStore';
import { InputTags, ModelName } from './config/ModelCombo';
import { groupModels, modelName } from '../lib/modelGroups';

/** Short label for a model id: "anthropic/claude-sonnet-5.5" -> "claude-sonnet-5.5". */
const short = (m: string) => m.split('/').pop() || m;
const AUTO = 'auto';
const TIER_LABEL = { fast: 'Fast', standard: 'Standard', powerful: 'Powerful' } as const;

/** Chip in the composer that sets which model this Bot thinks with. */
export function ModelPicker({ bot, onError }: { bot: Bot; onError: (msg: string) => void }) {
  const [open, setOpen] = useState(false);
  const [cat, setCat] = useState<ModelCatalog | null>(null);
  const [q, setQ] = useState('');
  const [saving, setSaving] = useState(false);
  const [auto, setAuto] = useState<AutoModels | null>(null);
  const isAuto = bot.model === AUTO;
  const ref = useRef<HTMLSpanElement>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const off = subscribeModelCatalog(setCat);
    void loadModelCatalog().then(setCat);
    return off;
  }, []);
  useEffect(() => {
    if (!open) return;
    setQ('');
    void loadModelCatalog(true);
    configApi.autoModels(bot.id).then(setAuto).catch(() => setAuto(null));
    requestAnimationFrame(() => input.current?.focus());
    const down = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); } };
    document.addEventListener('mousedown', down);
    document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key, true); };
  }, [open]);

  const matches = useMemo(() => {
    const all = (cat?.models ?? []).filter((m) => m !== AUTO);
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return words.length ? all.filter((m) => words.every((w) => m.toLowerCase().includes(w))) : all;
  }, [cat, q]);
  /** One heading per provider, so it's clear where each model comes from. */
  const groups = useMemo(() => groupModels(matches, cat?.provider ?? null, cat?.providers), [matches, cat]);
  const slugs = useMemo(() => new Set((cat?.providers ?? []).map((p) => p.slug)), [cat]);

  const pick = async (model: string | null) => {
    setSaving(true);
    try {
      await configApi.updateBot(bot.id, { model });
      setOpen(false);
    } catch (e) {
      onError((e as Error).message);
    } finally { setSaving(false); }
  };

  const current = isAuto ? null : bot.model ?? cat?.defaultModel ?? null;
  const typed = q.trim();
  const exact = typed && (cat?.models ?? []).includes(typed);
  const free = cat?.free ?? {};
  /** A model's name, green when it's free. */
  const named = (m: string | null | undefined, label = m ?? '') => <ModelName name={label} why={m ? free[m] : undefined} />;
  /** What the model can read (text, image, audio…), once the catalog has loaded. */
  const reads = (m: string | null | undefined) => (m && cat && !cat.error ? <InputTags list={cat.inputs?.[m]} /> : null);
  const chipTitle = isAuto ? 'Model: Auto (chosen for each request)' : current ? `Model: ${current}${bot.model ? '' : ' (default)'}` : 'Choose a model';

  return (
    <span className="model-picker" ref={ref}>
      <button
        type="button"
        className={`model-chip${bot.model ? ' is-custom' : ''}${isAuto ? ' is-auto' : ''}`}
        onClick={() => setOpen(!open)}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={chipTitle}
        aria-label={chipTitle}
      >
        {isAuto && <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden><path d="M6 1l1.2 3.3L10.5 5.5 7.2 6.7 6 10 4.8 6.7 1.5 5.5l3.3-1.2z" fill="currentColor" /></svg>}
        {!isAuto && <svg className="model-chip__glyph" width="14" height="14" viewBox="0 0 16 16" aria-hidden><rect x="4" y="4" width="8" height="8" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M6.5 1.5v2M9.5 1.5v2M6.5 12.5v2M9.5 12.5v2M1.5 6.5h2M1.5 9.5h2M12.5 6.5h2M12.5 9.5h2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" /></svg>}
        <span className="model-chip__label">{isAuto ? (auto?.chosen.freeOnly ? <ModelName name="Auto" why="Auto uses free models only" /> : 'Auto') : current ? named(current, short(current)) : 'Model'}</span>
        <svg className="model-chip__caret" width="10" height="10" viewBox="0 0 10 10" aria-hidden><path d="M2 4l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      {open && (
        <div className="model-pop" role="dialog" aria-label={`Model for ${bot.name}`}>
          <div className="model-pop__head">
            <input
              ref={input}
              className="model-pop__search"
              value={q}
              placeholder={cat?.models.length ? `Search ${cat.models.length} models or type an id` : 'Type a model id'}
              spellCheck={false}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                if (matches.length === 1) void pick(matches[0]);
                else if (typed) void pick(typed);
              }}
            />
          </div>
          <div className="model-pop__list" role="listbox">
            {!q && (
              <button type="button" role="option" aria-selected={isAuto} className={`model-pop__item model-pop__auto${isAuto ? ' is-active' : ''}`} disabled={saving} onClick={() => pick(AUTO)}>
                <span className="model-pop__auto-text">
                  <span>Auto</span>
                  <span className="model-pop__auto-sub">
                    {isAuto && auto?.last
                      ? <>Last: {TIER_LABEL[auto.last.tier]} · {short(auto.last.model)}, for {auto.last.reason}</>
                      : auto?.chosen.freeOnly ? 'Picks a free model for each request: quick, everyday or powerful'
                      : 'Picks a model for each request: quick, everyday or powerful'}
                  </span>
                  {auto?.error && <span className="model-pop__auto-sub is-error">{auto.error}</span>}
                  {auto && !auto.error && (
                    <span className="model-pop__tiers">
                      {(['fast', 'standard', 'powerful'] as const).map((t) => (
                        <span key={t} className={`model-pop__tier${isAuto && auto.last?.tier === t ? ' is-last' : ''}`} title={auto.models[t]}><b>{TIER_LABEL[t]}</b> {named(auto.models[t], short(auto.models[t]))}{reads(auto.models[t])}</span>
                      ))}
                    </span>
                  )}
                </span>
              </button>
            )}
            <button type="button" role="option" aria-selected={!bot.model} className={`model-pop__item${!bot.model ? ' is-active' : ''}`} disabled={saving} onClick={() => pick(null)}>
              <span>Account default</span>
              <span className="model-pop__hint">{cat?.defaultModel ? named(cat.defaultModel) : '…'}{reads(cat?.defaultModel)}</span>
            </button>
            {typed && !exact && (
              <button type="button" role="option" aria-selected={false} className="model-pop__item" disabled={saving} onClick={() => pick(typed)}>
                <span>Use “{typed}”</span>
              </button>
            )}
            {groups.map((g) => (
              <div key={g.slug ?? ''} className="model-pop__group" role="group" aria-label={g.name}>
                <div className="model-pop__group-head">
                  <span>{g.name}</span>
                  <span className="model-pop__group-count">{g.models.length}{g.slug === null && (cat?.providers?.length ?? 0) > 0 ? ' · default' : ''}</span>
                </div>
                {g.error && <div className="model-pop__note">Couldn’t list models: {g.error}</div>}
                {g.models.map((m) => (
                  <button key={m} type="button" role="option" aria-selected={bot.model === m} title={m} className={`model-pop__item${bot.model === m ? ' is-active' : ''}`} disabled={saving} onClick={() => pick(m)}>
                    <span>{named(m, modelName(m, slugs))}</span>
                    {reads(m)}
                  </button>
                ))}
              </div>
            ))}
            {!cat && <div className="model-pop__note">Loading models…</div>}
            {cat?.error && <div className="model-pop__note">Couldn’t list models: {cat.error}. You can still type a model id.</div>}
            {cat && !cat.error && q && !matches.length && <div className="model-pop__note">No listed model matches.</div>}
          </div>
          <div className="model-pop__foot">
            <span>{cat?.provider ? (cat.providers?.length ? `${cat.providers.length + 1} providers` : `On ${cat.provider}`) : 'No AI provider set up'}</span>
            <button type="button" className="link-btn" onClick={() => { setOpen(false); useConfigUI.getState().openAppSettings('ai'); }}>{isAuto ? 'Auto settings' : 'Add a provider'}</button>
            <button type="button" className="link-btn" onClick={() => void loadModelCatalog(true, true)}>Refresh</button>
          </div>
        </div>
      )}
    </span>
  );
}
