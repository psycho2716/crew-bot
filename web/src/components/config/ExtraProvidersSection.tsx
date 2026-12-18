import { useEffect, useState, type ReactNode } from 'react';
import { configApi, type ExtraProvider, type ExtraProviderDraft, type ProviderPreset } from '../../lib/configApi';
import { ConfirmButton, Field, Segmented, Switch } from './ui';
import { loadModelCatalog, reloadModelCatalog } from '../../lib/modelCatalog';
import { ModelCombo } from './ModelCombo';

type Note = { ok: boolean; text: string } | null;

/**
 * Settings → AI provider → Your providers: the default provider first (its row comes from the caller),
 * then any others. Models on the others show up in every model list as "name::model", so Auto can use
 * a free model from one and a paid one from another. Any of them can be made the default.
 */
export function ProviderList({ presets, defaultRow, onDefaultChanged }: { presets: ProviderPreset[]; defaultRow: ReactNode; onDefaultChanged: () => void }) {
  const [list, setList] = useState<ExtraProvider[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<ExtraProvider | 'new' | null>(null);
  const [promoting, setPromoting] = useState<ExtraProvider | null>(null);

  const load = () => configApi.extraProviders().then((r) => { setList(r.providers); setError(null); }).catch((e) => setError((e as Error).message));
  useEffect(() => { void load(); }, []);

  const changed = async () => { setEditing(null); setPromoting(null); await load(); void reloadModelCatalog(); };
  const toggle = async (p: ExtraProvider, enabled: boolean) => {
    try { await configApi.updateExtraProvider(p.id, { enabled }); await changed(); } catch (e) { setError((e as Error).message); }
  };
  const remove = async (p: ExtraProvider) => {
    try { await configApi.deleteExtraProvider(p.id); await changed(); } catch (e) { setError((e as Error).message); }
  };
  const presetName = (id: string) => presets.find((x) => x.id === id)?.name ?? 'Custom';

  return (
    <>
      {error && <div className="cfg-error">{error}</div>}
      <div className="cfg-card">
        {defaultRow}
        {(list ?? []).map((p) => (
          <div key={p.id} className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">{p.name} <span className="extra-provider__slug">{p.slug}::</span></div>
              <div className="cfg-row__sub">{presetName(p.preset)} · {p.baseURL}{p.hasKey ? ` · key ${p.keyHint}` : ' · no key'}{p.enabled ? '' : ' · off'}</div>
            </div>
            <Switch on={p.enabled} label={`Use ${p.name}`} onChange={(v) => toggle(p, v)} />
            <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => { setPromoting(p); setEditing(null); }}>Make default</button>
            <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => { setEditing(p); setPromoting(null); }}>Edit</button>
            <ConfirmButton confirmLabel="Remove" onConfirm={() => remove(p)}>Remove</ConfirmButton>
          </div>
        ))}
      </div>
      {promoting && <MakeDefaultForm provider={promoting} onDone={async () => { await changed(); onDefaultChanged(); }} onCancel={() => setPromoting(null)} />}
      {editing ? (
        <ExtraProviderForm presets={presets} current={editing === 'new' ? null : editing} onDone={changed} onCancel={() => setEditing(null)} />
      ) : (
        <div className="provider-actions">
          <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => { setEditing('new'); setPromoting(null); }}>Add a provider</button>
        </div>
      )}
    </>
  );
}

/** Pick the default model on a provider that is about to become the default one. */
function MakeDefaultForm({ provider, onDone, onCancel }: { provider: ExtraProvider; onDone: () => void; onCancel: () => void }) {
  const [models, setModels] = useState<string[]>([]);
  const [free, setFree] = useState<Record<string, string>>({});
  const [model, setModel] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const prefix = `${provider.slug}::`;

  useEffect(() => {
    void loadModelCatalog().then((c) => {
      setModels(c.models.filter((m) => m.startsWith(prefix)).map((m) => m.slice(prefix.length)));
      setFree(Object.fromEntries(Object.entries(c.free ?? {}).filter(([m]) => m.startsWith(prefix)).map(([m, why]) => [m.slice(prefix.length), why])));
    });
  }, [prefix]);

  const save = async () => {
    setBusy(true); setNote(null);
    try { await configApi.makeDefaultProvider(provider.id, model.trim()); onDone(); }
    catch (e) { setNote((e as Error).message); setBusy(false); }
  };

  return (
    <div className="cfg-card extra-provider__form">
      <div className="cfg-section__label">Make {provider.name} the default</div>
      <Field label="Default model" htmlFor="promote-model" hint="Bots without a model of their own use it. Your current default provider stays in the list, and your saved model choices keep working.">
        <ModelCombo id="promote-model" value={model} options={models} free={free} placeholder="model-id" onChange={setModel} />
      </Field>
      {note && <div className="cfg-error">{note}</div>}
      <div className="provider-actions">
        <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={onCancel}>Cancel</button>
        <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy || !model.trim()} onClick={save}>{busy ? 'Saving…' : 'Make default'}</button>
      </div>
    </div>
  );
}

function ExtraProviderForm({ presets, current, onDone, onCancel }: { presets: ProviderPreset[]; current: ExtraProvider | null; onDone: () => void; onCancel: () => void }) {
  const choices = presets.filter((p) => p.id !== 'ollama' || current?.preset === 'ollama');
  const first = presets.find((p) => p.id === (current?.preset ?? 'groq')) ?? choices[0];
  const [preset, setPreset] = useState(first?.id ?? 'custom');
  const [name, setName] = useState(current?.name ?? first?.name ?? '');
  const [baseURL, setBaseURL] = useState(current?.baseURL ?? first?.baseURL ?? '');
  const [api, setApi] = useState<'chat' | 'responses'>(current?.api ?? first?.api ?? 'chat');
  const [vision, setVision] = useState(current?.vision ?? true);
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [note, setNote] = useState<Note>(null);

  const info = presets.find((p) => p.id === preset);
  const savedKeyUsable = !!current?.hasKey && current.baseURL === baseURL.trim().replace(/\/+$/, '');

  const pick = (id: string) => {
    const p = presets.find((x) => x.id === id);
    if (!p) return;
    setPreset(id);
    setBaseURL(p.baseURL);
    setApi(p.api);
    if (!current) setName(p.name);
    setNote(null);
  };
  const draft = (): ExtraProviderDraft => ({
    name: name.trim(), preset, baseURL: baseURL.trim(), api, vision,
    ...(apiKey.trim() || !savedKeyUsable ? { apiKey: apiKey.trim() } : {}),
  });
  const runTest = async () => {
    setBusy('test'); setNote(null);
    try {
      const r = await configApi.testExtraProvider({ ...draft(), id: current?.id });
      setNote(r.ok ? { ok: true, text: `Connected in ${((r.ms ?? 0) / 1000).toFixed(1)}s: ${r.models ?? 0} models${r.free ? `, ${r.free} of them free` : ''}.` } : { ok: false, text: r.error ?? 'The test failed.' });
    } catch (e) { setNote({ ok: false, text: (e as Error).message }); }
    finally { setBusy(null); }
  };
  const save = async () => {
    setBusy('save'); setNote(null);
    try {
      if (current) await configApi.updateExtraProvider(current.id, draft());
      else await configApi.addExtraProvider(draft());
      onDone();
    } catch (e) { setNote({ ok: false, text: (e as Error).message }); setBusy(null); }
  };

  return (
    <div className="cfg-card extra-provider__form">
      <div className="cfg-section__label">{current ? `Edit ${current.name}` : 'Add a provider'}</div>
      <div className="provider-grid" role="radiogroup" aria-label="Provider">
        {choices.map((p) => (
          <button key={p.id} type="button" role="radio" aria-checked={preset === p.id} className={`provider-tile${preset === p.id ? ' is-active' : ''}`} onClick={() => pick(p.id)}>{p.name}</button>
        ))}
      </div>
      <Field label="Name" htmlFor="extra-name" hint={current ? `Model choices keep using ${current.slug}:: even if you rename it.` : 'Short and unique. Its models are written as this name, then ::, then the model id.'}>
        <input id="extra-name" className="text-input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="Base URL" htmlFor="extra-base">
        <input id="extra-base" className="text-input" value={baseURL} spellCheck={false} autoComplete="off" onChange={(e) => { setBaseURL(e.target.value); setNote(null); }} />
      </Field>
      <Field label="API key" htmlFor="extra-key" hint={info?.keyUrl ? <>Get one at <a href={info.keyUrl} target="_blank" rel="noreferrer noopener">{info.keyUrl.replace(/^https:\/\//, '')}</a>. Stored encrypted and never shown again.</> : 'Stored encrypted and never shown again.'}>
        <input id="extra-key" className="text-input" type="password" value={apiKey} autoComplete="off" spellCheck={false} placeholder={savedKeyUsable ? `Saved key ${current?.keyHint}. Type to replace it.` : 'Paste your API key'} onChange={(e) => { setApiKey(e.target.value); setNote(null); }} />
      </Field>
      <Field label="API format">
        <Segmented label="API format" value={api} onChange={setApi} options={[{ value: 'chat', label: 'Chat Completions' }, { value: 'responses', label: 'Responses' }]} />
      </Field>
      <div className="cfg-row provider-vision">
        <div className="cfg-row__text">
          <div className="cfg-row__title">Models can read images</div>
          <div className="cfg-row__sub">Turn off if this provider’s models only read text.</div>
        </div>
        <Switch on={vision} onChange={setVision} label="Models can read images" />
      </div>
      {note && <div className={note.ok ? 'cfg-ok' : 'cfg-error'}>{note.text}</div>}
      <div className="provider-actions">
        <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy !== null} onClick={onCancel}>Cancel</button>
        <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy !== null || !baseURL.trim()} onClick={runTest}>{busy === 'test' ? 'Checking…' : 'Check connection'}</button>
        <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy !== null || !name.trim() || !baseURL.trim()} onClick={save}>{busy === 'save' ? 'Saving…' : current ? 'Save' : 'Add'}</button>
      </div>
      <div className="cfg-field__hint">Checking lists the provider’s models; it doesn’t send a prompt, so it costs nothing.</div>
    </div>
  );
}
