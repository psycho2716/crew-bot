import { useEffect, useState } from 'react';
import { configApi, type GeminiState } from '../../lib/configApi';
import { ConfirmButton, Field } from './ui';
import { ModelCombo } from './ModelCombo';
import { VoiceIdSection } from './VoiceIdSection';
import { CallCrewbotSection } from './CallCrewbotSection';

/** Settings → Voice: set up Gemini Live so Bots can use it for voice calls. */
export function VoiceSection() {
  const [g, setG] = useState<GeminiState | null>(null);
  const [key, setKey] = useState('');
  const [model, setModel] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const fill = (s: GeminiState) => { setG(s); setModel(s.model); setKey(''); };
  useEffect(() => { configApi.gemini().then(fill).catch((e) => setLoadError((e as Error).message)); }, []);

  const save = async () => {
    setBusy(true); setNote(null);
    try {
      const s = await configApi.saveGemini({ model, ...(key.trim() ? { apiKey: key.trim() } : {}) });
      fill(s);
      setNote({ ok: true, text: key.trim() ? 'Key verified with Google and saved. You can now pick Gemini Live for any Bot in its Voice chat settings.' : 'Saved.' });
    } catch (e) {
      setNote({ ok: false, text: (e as Error).message });
    } finally { setBusy(false); }
  };

  if (loadError) return <div className="cfg-error">{loadError}</div>;
  if (!g) return <div className="cfg-empty cfg-empty--flat">Loading…</div>;

  return (
    <>
      <div className="app-settings__head">
        <h1>Voice</h1>
        <p>Voice calls use the app’s built-in voice by default. Add a Gemini API key to let Bots take calls with Gemini Live instead.</p>
      </div>

      <VoiceIdSection />

      <section className="cfg-section">
        <div className="cfg-card">
          <div className="cfg-row">
            <span className={`computer-status-dot is-${g.configured ? 'on' : 'off'}`} aria-hidden />
            <div className="cfg-row__text">
              <div className="cfg-row__title">Gemini Live · {g.configured ? 'Ready' : 'Not set up'}</div>
              <div className="cfg-row__sub">
                {g.source === 'account' ? `Using your key ${g.keyHint}.` : g.source === 'server' ? 'Using the server’s Gemini key. Add your own to use your quota instead.' : 'Add your API key below to turn it on.'}
              </div>
            </div>
            {g.source === 'account' && (
              <ConfirmButton className="cfg-btn cfg-btn--secondary" confirmLabel="Remove key" onConfirm={async () => { fill(await configApi.removeGemini()); setNote({ ok: true, text: 'Key removed.' }); }}>Remove</ConfirmButton>
            )}
          </div>
        </div>
      </section>

      <section className="cfg-section">
        <Field
          label={g.source === 'account' ? 'Replace API key' : 'Gemini API key'}
          htmlFor="gemini-key"
          hint={<>Create one at <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer noopener">aistudio.google.com/apikey</a>. It’s checked with Google, stored encrypted on the server, and never sent to your browser. Calls use short-lived tokens.</>}
        >
          <input id="gemini-key" className="text-input" type="password" value={key} placeholder="Paste your Gemini API key" autoComplete="off" spellCheck={false} onChange={(e) => { setKey(e.target.value); setNote(null); }} />
        </Field>

        <Field label="Live model" htmlFor="gemini-model" hint="Gemini 4 Live is the current model. Pick an older one only if your key doesn’t have access to it.">
          <ModelCombo id="gemini-model" value={model} options={g.models} onChange={(v) => { setModel(v); setNote(null); }} />
        </Field>

        {note && <div className={note.ok ? 'cfg-ok' : 'cfg-error'}>{note.text}</div>}
        <div className="provider-actions">
          <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy || (!key.trim() && !g.configured) || !model.trim()} onClick={save}>
            {busy ? 'Checking…' : key.trim() ? 'Verify and save' : 'Save'}
          </button>
        </div>
        <div className="cfg-field__hint">Choose the engine and the Gemini voice for each Bot under Voice chat in its details panel.</div>
      </section>

      <CallCrewbotSection geminiReady={g.configured} />
    </>
  );
}
