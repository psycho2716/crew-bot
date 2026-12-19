import { useEffect, useMemo, useState } from 'react';
import { configApi, type AutoModels, type ProviderDraft, type ProviderPreset, type ProviderState } from '../../lib/configApi';
import { ConfirmButton, Field, Segmented, Switch } from './ui';
import { ModelCombo, type ComboGroups } from './ModelCombo';
import { fitsTier, isChatModel, type ModelClass } from '@shared/providers/tiers';
import { modelName } from '../../lib/modelGroups';
import { ProviderList } from './ExtraProvidersSection';
import { SpendLimitsSection } from './SpendLimitsSection';
import { loadModelCatalog, reloadModelCatalog, subscribeModelCatalog, type ModelCatalog } from '../../lib/modelCatalog';

type TestResult = { ok: boolean; text: string } | null;

/** Settings → AI provider: pick any OpenAI-compatible provider, model and key for this account's Bots. */
export function AiProviderSection() {
  const [state, setState] = useState<ProviderState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [preset, setPreset] = useState('xai');
  const [baseURL, setBaseURL] = useState('');
  const [api, setApi] = useState<'responses' | 'chat'>('responses');
  const [model, setModel] = useState('');
  const [vision, setVision] = useState(true);
  const [apiKey, setApiKey] = useState('');
  const [editingKey, setEditingKey] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [freeMap, setFreeMap] = useState<Record<string, string>>({});
  const [inputMap, setInputMap] = useState<Record<string, string[]>>({});
  const [modelsNote, setModelsNote] = useState<string | null>(null);
  const [busy, setBusy] = useState<'save' | 'test' | 'models' | null>(null);
  const [test, setTest] = useState<TestResult>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [editingMain, setEditingMain] = useState(false);

  const fill = (s: ProviderState) => {
    setState(s);
    const cur = s.current;
    const p = s.presets.find((x) => x.id === (cur?.preset ?? 'xai'));
    setPreset(cur?.preset ?? 'xai');
    setBaseURL(cur?.baseURL ?? p?.baseURL ?? '');
    setApi(cur?.api ?? p?.api ?? 'responses');
    setModel(cur?.model ?? s.serverDefault?.model ?? p?.model ?? '');
    setVision(cur?.vision ?? true);
    setApiKey('');
    setEditingKey(false);
    setModels([]);
    setModelsNote(null);
    setTest(null);
  };

  useEffect(() => { configApi.aiProvider().then(fill).catch((e) => setLoadError((e as Error).message)); }, []);

  const presetInfo: ProviderPreset | undefined = state?.presets.find((p) => p.id === preset);
  const cur = state?.current ?? null;
  // The saved key only applies while the base URL is the one it was saved for.
  const savedKeyUsable = !!cur?.hasKey && cur.baseURL === baseURL.trim().replace(/\/+$/, '');
  const usesServerKey = preset === 'xai' && !!state?.serverDefault && !apiKey && !savedKeyUsable;
  const showKeyInput = editingKey || !savedKeyUsable;

  const pickPreset = (id: string) => {
    const p = state?.presets.find((x) => x.id === id);
    if (!p) return;
    setPreset(id);
    setBaseURL(cur?.preset === id ? cur.baseURL : p.baseURL);
    setApi(cur?.preset === id ? cur.api : p.api);
    setModel(cur?.preset === id ? cur.model : id === 'xai' && state?.serverDefault ? state.serverDefault.model : p.model);
    setApiKey('');
    setEditingKey(false);
    setModels([]);
    setModelsNote(null);
    setTest(null);
    setNote(null);
  };

  const draft = (): ProviderDraft => ({
    preset,
    baseURL: baseURL.trim(),
    api,
    model: model.trim(),
    vision,
    ...(apiKey.trim() || (editingKey && savedKeyUsable) || !savedKeyUsable ? { apiKey: apiKey.trim() } : {}),
  });

  const runTest = async () => {
    setBusy('test'); setTest(null);
    try {
      const r = await configApi.testAiProvider(draft());
      setTest(r.ok ? { ok: true, text: `Connected in ${((r.ms ?? 0) / 1000).toFixed(1)}s. The model replied “${r.reply || '…'}”.` } : { ok: false, text: r.error ?? 'The test failed.' });
    } catch (e) {
      setTest({ ok: false, text: (e as Error).message });
    } finally { setBusy(null); }
  };

  const loadModels = async () => {
    setBusy('models'); setModelsNote(null);
    try {
      const r = await configApi.aiModels(draft());
      setModels(r.models);
      setFreeMap(r.free ?? {});
      setInputMap(r.inputs ?? {});
      setModelsNote(r.error ? `Couldn’t list models: ${r.error}` : r.models.length ? `${r.models.length} models available. Open the box to browse, or type to search.` : 'The provider didn’t list any models. Type the model name instead.');
    } catch (e) {
      setModelsNote((e as Error).message);
    } finally { setBusy(null); }
  };

  const save = async () => {
    setBusy('save'); setNote(null);
    try {
      await configApi.saveAiProvider(draft());
      void reloadModelCatalog();
      fill(await configApi.aiProvider());
      setEditingMain(false);
      setNote({ ok: true, text: 'Saved. Your Bots use this from their next message.' });
    } catch (e) {
      setNote({ ok: false, text: (e as Error).message });
    } finally { setBusy(null); }
  };

  const reset = async () => {
    await configApi.resetAiProvider();
    void reloadModelCatalog();
    fill(await configApi.aiProvider());
    setNote({ ok: true, text: state?.serverDefault ? `Back to the default: ${state.serverDefault.name}.` : 'Provider removed.' });
  };

  const options = useMemo(() => state?.presets ?? [], [state]);

  if (loadError) return <div className="cfg-error">{loadError}</div>;
  if (!state) return <div className="cfg-empty cfg-empty--flat">Loading…</div>;

  const activeName = cur ? `${state.presets.find((p) => p.id === cur.preset)?.name ?? 'Custom'} · ${cur.model}` : state.serverDefault ? `${state.serverDefault.name} · ${state.serverDefault.model} (server default)` : 'None set';

  return (
    <>
      <div className="app-settings__head">
        <h1>AI provider</h1>
        <p>Choose the model service your Bots think with. Any OpenAI-compatible provider works, including OpenRouter, NVIDIA and local models.</p>
      </div>

      <section className="cfg-section">
        <div className="cfg-section__label">Your providers</div>
        <div className="cfg-field__hint">
          Add as many providers as you like with <b>Add a provider</b> below. Every Bot can use any of their models: the model
          picker lists them under a heading for each provider, and Auto can mix a free model for quick work with a paid one for
          hard work. The default provider runs Bots that have no model of their own.
        </div>
        <ProviderList
          presets={state.presets}
          onDefaultChanged={async () => { fill(await configApi.aiProvider()); setEditingMain(false); setNote({ ok: true, text: 'Default provider changed.' }); }}
          defaultRow={(
            <div className="cfg-row">
              <div className="cfg-row__text">
                <div className="cfg-row__title">{activeName} <span className="provider-default-tag">Default</span></div>
                <div className="cfg-row__sub">{cur ? `${cur.baseURL}${cur.hasKey ? ` · key ${cur.keyHint}` : ''}` : 'Nothing set for your account yet.'}</div>
              </div>
              {cur && <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setEditingMain((v) => !v)}>{editingMain ? 'Close' : 'Edit'}</button>}
              {cur && state.serverDefault && (
                <ConfirmButton className="cfg-btn cfg-btn--secondary" confirmLabel="Use default" onConfirm={reset}>Reset to default</ConfirmButton>
              )}
            </div>
          )}
        />
        {note && !(editingMain || !cur) && <div className={note.ok ? 'cfg-ok' : 'cfg-error'}>{note.text}</div>}
      </section>

      {(editingMain || !cur) && (<>
      <section className="cfg-section">
        <div className="cfg-section__label">{cur ? 'Edit the default provider' : 'Default provider'}</div>
        <div className="provider-grid" role="radiogroup" aria-label="Provider">
          {options.map((p) => (
            <button key={p.id} type="button" role="radio" aria-checked={preset === p.id} className={`provider-tile${preset === p.id ? ' is-active' : ''}`} onClick={() => pickPreset(p.id)}>
              {p.name}
            </button>
          ))}
        </div>
      </section>

      <section className="cfg-section">
        <Field label="Base URL" htmlFor="ai-base" hint={preset === 'custom' ? 'The address that ends in /v1 on most servers (vLLM, LM Studio, LiteLLM, Azure, and others).' : 'Change it only if your provider gave you a different address.'}>
          <input id="ai-base" className="text-input" value={baseURL} placeholder="https://example.com/v1" spellCheck={false} autoComplete="off" onChange={(e) => { setBaseURL(e.target.value); setTest(null); }} />
        </Field>

        <Field
          label="API key"
          htmlFor="ai-key"
          hint={
            usesServerKey ? 'Leave empty to use the server’s xAI key.'
              : presetInfo?.keyOptional ? 'Optional for local servers.'
              : presetInfo?.keyUrl ? <>Get one at <a href={presetInfo.keyUrl} target="_blank" rel="noreferrer noopener">{presetInfo.keyUrl.replace(/^https:\/\//, '')}</a>. It’s stored encrypted on the server and never shown again.</>
              : 'Stored encrypted on the server and never shown again.'
          }
        >
          {showKeyInput ? (
            <input id="ai-key" className="text-input" type="password" value={apiKey} placeholder={savedKeyUsable ? 'Enter a new key' : 'Paste your API key'} autoComplete="off" spellCheck={false} onChange={(e) => { setApiKey(e.target.value); setTest(null); }} />
          ) : (
            <div className="provider-key">
              <span>Saved key {cur?.keyHint}</span>
              <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setEditingKey(true)}>Replace</button>
            </div>
          )}
        </Field>

        <Field label="Model" htmlFor="ai-model" hint={modelsNote ?? 'The exact model id from your provider, for example anthropic/claude-sonnet-5.5 on OpenRouter.'}>
          <div className="provider-model">
            <ModelCombo id="ai-model" value={model} options={models} free={freeMap} inputs={models.length ? inputMap : undefined} placeholder={presetInfo?.model || 'model-id'} onChange={(v) => { setModel(v); setTest(null); }} />
            <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy !== null || !baseURL.trim()} onClick={loadModels}>{busy === 'models' ? 'Loading…' : 'List models'}</button>
          </div>
        </Field>

        <Field label="API format" hint={api === 'responses' ? 'Responses API. Only xAI, OpenAI and a few others support it. xAI adds web and X search.' : 'Chat Completions. Works with almost every provider.'}>
          <Segmented label="API format" value={api} onChange={(v) => { setApi(v); setTest(null); }} options={[{ value: 'chat', label: 'Chat Completions' }, { value: 'responses', label: 'Responses' }]} />
        </Field>

        <div className="cfg-row provider-vision">
          <div className="cfg-row__text">
            <div className="cfg-row__title">Model can read images</div>
            <div className="cfg-row__sub">Bots look at screenshots of their computer. Turn this off for text-only models; screenshots are then left out, so computer tasks work less well.</div>
          </div>
          <Switch on={vision} onChange={setVision} label="Model can read images" />
        </div>

        {test && <div className={test.ok ? 'cfg-ok' : 'cfg-error'}>{test.text}</div>}
        {note && <div className={note.ok ? 'cfg-ok' : 'cfg-error'}>{note.text}</div>}

        <div className="provider-actions">
          {cur && <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy !== null} onClick={() => { fill(state); setEditingMain(false); }}>Cancel</button>}
          <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy !== null || !model.trim()} onClick={runTest}>{busy === 'test' ? 'Testing…' : 'Test connection'}</button>
          <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy !== null || !model.trim() || !baseURL.trim()} onClick={save}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
        </div>
        <div className="cfg-field__hint">Voice calls always use xAI’s realtime voice. Built-in web search is only available on xAI and OpenAI (X search only on xAI).</div>
      </section>
      </>)}

      {cur && <AutoModelSection />}

      <SpendLimitsSection />
    </>
  );
}

/**
 * Auto model choice: when a Bot's model is set to Auto, each request goes to the Fast, Standard or
 * Powerful model depending on how demanding it looks. Standard is the account model above, unless
 * free models only is on and it isn't free.
 */
function AutoModelSection() {
  const [auto, setAuto] = useState<AutoModels | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [groups, setGroups] = useState<ComboGroups | undefined>(undefined);
  const [fast, setFast] = useState('');
  const [standard, setStandard] = useState('');
  const [powerful, setPowerful] = useState('');
  const [freeOnly, setFreeOnly] = useState(false);
  const [freeList, setFreeList] = useState<string[]>([]);
  const [listEdited, setListEdited] = useState(false);
  const [addFree, setAddFree] = useState('');
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = () => configApi.autoModels().then((a) => {
    setAuto(a); setFast(a.chosen.fast); setStandard(a.chosen.standard); setPowerful(a.chosen.powerful);
    setFreeOnly(a.chosen.freeOnly); setFreeList(a.free.models); setListEdited(false);
  }).catch(() => setAuto(null));
  useEffect(() => {
    void load();
    const take = (c: ModelCatalog) => { setModels(c.models); setGroups({ defaultName: c.provider, providers: c.providers ?? [] }); };
    const off = subscribeModelCatalog(take);
    void loadModelCatalog().then(take);
    return off;
  }, []);
  // Labels follow the list being edited, so a model turns green as soon as it is added.
  // Free means free whatever Auto's list holds: green for every detected free model and every one marked free.
  const freeMap = useMemo(() => ({ ...(auto?.free.detected ?? {}), ...Object.fromEntries(freeList.map((m) => [m, auto?.free.detected[m] ?? 'you marked it free'])) }), [freeList, auto]);
  if (!auto) return null;

  // Every model from every provider; free ones are tagged, and Free models only decides what Auto uses.
  const tierOptions = [...new Set([...models, ...freeList])];
  // Each tier lists the models that fit it by name and size (the same rules Auto uses to guess), plus the current choice.
  // A tier with no such model lists every chat model; any model can still be typed.
  const forTier = (cls: ModelClass, current: string) => {
    const fit = tierOptions.filter((m) => m === current || fitsTier(m, cls));
    return fit.some((m) => m !== current) ? fit : tierOptions.filter((m) => m === current || isChatModel(m));
  };
  const slugs = new Set((groups?.providers ?? []).map((p) => p.slug));
  const dirty = fast !== auto.chosen.fast || powerful !== auto.chosen.powerful || standard !== auto.chosen.standard || freeOnly !== auto.chosen.freeOnly || listEdited;
  const save = async () => {
    setBusy(true); setNote(null);
    try {
      await configApi.setAutoModels({ fast: fast.trim(), powerful: powerful.trim(), standard: standard.trim(), freeOnly, ...(listEdited ? { freeList } : {}) });
      await load();
      setNote({ ok: true, text: 'Saved.' });
    } catch (e) { setNote({ ok: false, text: (e as Error).message }); }
    finally { setBusy(false); }
  };
  const resetList = async () => {
    setBusy(true); setNote(null);
    try { await configApi.setAutoModels({ freeList: null }); await load(); setNote({ ok: true, text: 'Free list reset to the detected models.' }); }
    catch (e) { setNote({ ok: false, text: (e as Error).message }); }
    finally { setBusy(false); }
  };
  const add = () => {
    const m = addFree.trim();
    if (!m || freeList.includes(m)) { setAddFree(''); return; }
    setFreeList([...freeList, m].sort()); setListEdited(true); setAddFree(''); setNote(null);
  };
  const remove = (m: string) => { setFreeList(freeList.filter((x) => x !== m)); setListEdited(true); setNote(null); };
  // A tier set to a model that isn't on the free list is skipped with free models only.
  const notFree = (v: string) => freeOnly && v.trim() && !freeList.includes(v.trim());
  const hint = (tier: 'fast' | 'powerful', v: string) => notFree(v) ? 'Not on the free list, so Auto won’t use it while Free models only is on.'
    : v ? 'Your choice.' : auto.guessed[tier] && !freeOnly ? `Leave empty to use ${auto.guessed[tier]} (picked from your provider’s list).`
    : freeOnly ? 'Leave empty to pick a free model.' : 'Leave empty to use the Standard model.';

  return (
    <section className="cfg-section">
      <div className="cfg-section__label">Auto model choice</div>
      <div className="cfg-field__hint auto-intro">
        Set a Bot’s model to <b>Auto</b> (in the model menu next to the message box) and each request goes to the model that fits it:
        greetings and quick questions to <b>Fast</b>, everyday work to <b>Standard</b>, and research, code, files and multi-step computer work to <b>Powerful</b>.
        If a model fails, Auto falls back to Standard. Each list shows the models that fit that tier, grouped by provider, so each tier can use a different provider.
        You can still type any model.
      </div>

      <div className="auto-free">
        <div className="auto-free__row">
          <div>
            <div className="auto-free__title">Free models only</div>
            <div className="cfg-field__hint">
              Auto uses only models that cost nothing, and never falls back to a paid one. Summaries and memory for Auto Bots use a free model too.
            </div>
          </div>
          <Switch on={freeOnly} label="Free models only" onChange={(v) => { setFreeOnly(v); setNote(null); }} />
        </div>
        {freeOnly && (
          <div className="auto-free__list">
            <div className="cfg-field__hint">
              {freeList.length
                ? <>{freeList.length} free model{freeList.length === 1 ? '' : 's'}{auto.free.custom || listEdited ? ' (your list)' : ' found'}. Free means: runs on your computer, tagged or priced $0 by the provider, or on a provider’s free tier (which has rate limits). Check your provider’s pricing; remove any you’re billed for.</>
                : <>No free models found on this provider. Add models you know are free, or use a provider with free models (OpenRouter’s “:free” models, NVIDIA, Groq, or Ollama on your computer).</>}
            </div>
            {freeList.length > 0 && (
              <div className="auto-free__chips">
                {freeList.map((m) => (
                  <span key={m} className="auto-free__chip" title={freeMap[m]}>
                    {modelName(m, slugs)}
                    <button type="button" aria-label={`Remove ${modelName(m, slugs)} from the free list`} onClick={() => remove(m)}>×</button>
                  </span>
                ))}
              </div>
            )}
            <div className="auto-free__add">
              <ModelCombo id="auto-free-add" value={addFree} options={models.filter((m) => !freeList.includes(m))} free={freeMap} groups={groups} placeholder="Add a model you know is free" onChange={setAddFree} />
              <button type="button" className="cfg-btn" disabled={!addFree.trim()} onClick={add}>Add</button>
              {(auto.free.custom || listEdited) && <button type="button" className="link-btn" disabled={busy} onClick={resetList}>Reset to detected</button>}
            </div>
          </div>
        )}
      </div>

      {auto.error && !listEdited && freeOnly === auto.chosen.freeOnly && <div className="cfg-error">{auto.error}</div>}
      <div className="auto-tiers">
        <Field label="Fast" htmlFor="auto-fast" hint={hint('fast', fast)}>
          <ModelCombo id="auto-fast" value={fast} options={forTier('fast', fast)} free={freeMap} groups={groups} placeholder={auto.models.fast || auto.guessed.fast || auto.models.standard} onChange={(v) => { setFast(v); setNote(null); }} />
        </Field>
        {freeOnly ? (
          <Field label="Standard" htmlFor="auto-standard" hint={notFree(standard) ? 'Not on the free list, so Auto won’t use it.' : standard ? 'Your choice.' : auto.guessed.standard ? `Leave empty to use ${auto.guessed.standard}.` : 'Leave empty to pick a free model.'}>
            <ModelCombo id="auto-standard" value={standard} options={forTier('standard', standard)} free={freeMap} groups={groups} placeholder={auto.models.standard || auto.guessed.standard || ''} onChange={(v) => { setStandard(v); setNote(null); }} />
          </Field>
        ) : (
          <Field label="Standard" htmlFor="auto-standard" hint="The default provider’s model.">
            <input id="auto-standard" className="text-input" value={auto.models.standard} disabled readOnly />
          </Field>
        )}
        <Field label="Powerful" htmlFor="auto-powerful" hint={hint('powerful', powerful)}>
          <ModelCombo id="auto-powerful" value={powerful} options={forTier('powerful', powerful)} free={freeMap} groups={groups} placeholder={auto.models.powerful || auto.guessed.powerful || auto.models.standard} onChange={(v) => { setPowerful(v); setNote(null); }} />
        </Field>
      </div>
      {note && <div className={note.ok ? 'cfg-ok' : 'cfg-error'}>{note.text}</div>}
      <div className="provider-actions">
        <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy || !dirty} onClick={save}>{busy ? 'Saving…' : 'Save Auto models'}</button>
      </div>
    </section>
  );
}
