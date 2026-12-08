import { useCallback, useEffect, useState } from 'react';
import { api, isConnectedMessage, openPopup } from '../../lib/api';
import { configApi, type SecretInfo, type SetupItem } from '../../lib/configApi';
import { ConfirmButton } from './ui';

/**
 * Setup steps left over from an import: connect apps, add keys and logins, rebuild routines that
 * can't move automatically. Each step asks a direct question ("Do you have your Notion key?").
 */
export function BotSetup({ botId, botName, onChange }: { botId: string; botName: string; onChange?: (pending: number) => void }) {
  const [items, setItems] = useState<SetupItem[] | null>(null);
  const [secrets, setSecrets] = useState<SecretInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await configApi.setup(botId);
      setItems(r.items); setSecrets(r.secrets);
    } catch (e) { setError((e as Error).message); }
  }, [botId]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (items) onChange?.(items.filter((i) => i.status === 'pending').length); }, [items, onChange]);
  // An app connected in the popup completes its step.
  useEffect(() => {
    const on = (e: MessageEvent) => { if (isConnectedMessage(e)) void load(); };
    window.addEventListener('message', on);
    return () => window.removeEventListener('message', on);
  }, [load]);

  const act = async (id: string, action: 'done' | 'skip' | 'reopen' | 'ask_bot') => {
    setError(null);
    try { setItems((await configApi.setupAction(id, action)).items); } catch (e) { setError((e as Error).message); }
  };

  if (error && !items) return <div className="cfg-error">{error}</div>;
  if (!items) return <div className="cfg-empty cfg-empty--flat">Loading…</div>;

  const pending = items.filter((i) => i.status === 'pending');
  const finished = items.filter((i) => i.status !== 'pending');

  return (
    <div className="setup">
      {pending.length === 0 ? (
        <div className="setup__all-done">All set: nothing left to set up for {botName}.</div>
      ) : (
        <div className="setup__list">
          {pending.map((i) => <SetupStep key={i.id} item={i} botId={botId} botName={botName} act={act} reload={load} onError={setError} />)}
        </div>
      )}
      {error && <div className="cfg-error">{error}</div>}

      {finished.length > 0 && (
        <button type="button" className="link-btn link-btn--small setup__toggle" onClick={() => setShowDone(!showDone)}>
          {showDone ? 'Hide' : 'Show'} {finished.length} finished step{finished.length === 1 ? '' : 's'}
        </button>
      )}
      {showDone && (
        <div className="setup__list setup__list--done">
          {finished.map((i) => (
            <div key={i.id} className="setup-step is-finished">
              <span className="setup-step__mark">{i.status === 'done' ? '✓' : '–'}</span>
              <span className="setup-step__title">{i.title}</span>
              <span className="setup-step__state" title={i.detail?.reused ? (i.detail.reused.from === 'not needed' ? `Only a backup for ${i.detail.reused.names[0]}, which is saved` : `Saved as ${i.detail.reused.names.join(' and ')}`) : i.detail?.carried ? `You said you don't have it when setting up ${i.detail.carried}` : undefined}>
                {i.status !== 'done' ? (i.detail?.carried ? `Skipped, as for ${i.detail.carried}` : 'Skipped') : i.detail?.reused ? (i.detail.reused.from === 'already saved' ? 'Already saved' : i.detail.reused.from === 'not needed' ? 'Not needed' : `Reused from ${i.detail.reused.from}`) : 'Done'}
              </span>
              <button type="button" className="link-btn link-btn--small" onClick={() => act(i.id, 'reopen')}>Undo</button>
            </div>
          ))}
        </div>
      )}

      {secrets.length > 0 && (
        <div className="setup__secrets">
          <div className="cfg-section__label">Saved keys and logins</div>
          <div className="cfg-card">
            {secrets.map((s) => (
              <div key={s.id} className="cfg-row">
                <div className="cfg-row__text">
                  <div className="cfg-row__title"><code>${s.name}</code>{s.service ? ` · ${s.service}` : ''}</div>
                  <div className="cfg-row__sub">{s.hint} · {s.botId ? `only ${botName}` : 'all your Bots'}</div>
                </div>
                <ConfirmButton className="cfg-btn cfg-btn--secondary" confirmLabel="Delete key" onConfirm={async () => { await configApi.deleteSecret(s.id); await load(); }}>Remove</ConfirmButton>
              </div>
            ))}
          </div>
          <div className="cfg-field__hint">{botName} uses these as environment variables in its commands (for example <code>$GITHUB_TOKEN</code>). Values are encrypted, never shown again, and hidden from what the Bot reads back.</div>
        </div>
      )}
    </div>
  );
}

function SetupStep({ item, botId, botName, act, reload, onError }: {
  item: SetupItem; botId: string; botName: string;
  act: (id: string, a: 'done' | 'skip' | 'reopen' | 'ask_bot') => Promise<void>;
  reload: () => Promise<void>; onError: (m: string | null) => void;
}) {
  const d = item.detail ?? {};
  const [form, setForm] = useState<null | 'key'>(null);
  const [busy, setBusy] = useState(false);

  const connect = async () => {
    onError(null); setBusy(true);
    try {
      const { redirectUrl } = await api.connect(d.slug);
      if (redirectUrl) openPopup(redirectUrl);
    } catch (e) { onError((e as Error).message); } finally { setBusy(false); }
  };

  let question: string;
  let sub: string | null = null;
  let actions: React.ReactNode;

  switch (item.kind) {
    case 'app':
      question = d.slug ? `Connect ${d.name}?` : `${d.name} isn’t in the app catalog`;
      sub = [d.account && `Account: ${d.account}`, d.usedFor && `Used for: ${d.usedFor}`].filter(Boolean).join(' · ') || null;
      if (!d.slug) sub = `${sub ? `${sub}. ` : ''}If it works with an API key, add the key instead.`;
      actions = d.slug ? (
        <>
          <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy} onClick={connect}>{busy ? 'Opening…' : 'Connect'}</button>
          <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => void reload()}>I’ve connected it</button>
          <button type="button" className="link-btn link-btn--small" onClick={() => act(item.id, 'skip')}>Skip</button>
        </>
      ) : (
        <>
          <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setForm('key')}>Add a key instead</button>
          <button type="button" className="link-btn link-btn--small" onClick={() => act(item.id, 'skip')}>Skip</button>
        </>
      );
      break;
    case 'credential':
      question = d.kind === 'login' ? `Do you have your ${d.service} login?` : `Do you have the ${d.service} ${d.kind === 'token' ? 'token' : 'API key'}?`;
      sub = d.usedFor ? `${botName} needs it for: ${d.usedFor}` : `${botName} used it in Grok Bot. Keys never come across in an import.`;
      actions = (
        <>
          <button type="button" className="cfg-btn cfg-btn--primary" onClick={() => setForm('key')}>Yes, add it</button>
          <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => act(item.id, 'skip')}>I don’t have it</button>
        </>
      );
      break;
    case 'routine_event':
      question = `“${d.name}” runs when something happens${d.source ? ` in ${d.source}` : ''}`;
      sub = `${d.event ? `Trigger: ${d.event}. ` : ''}Event triggers have to be set up again here. ${botName} can do it for you.`;
      actions = (
        <>
          <button type="button" className="cfg-btn cfg-btn--primary" onClick={() => act(item.id, 'ask_bot')}>Ask {botName} to set it up</button>
          <button type="button" className="link-btn link-btn--small" onClick={() => act(item.id, 'skip')}>Skip</button>
        </>
      );
      break;
    case 'routine_fix':
      question = `“${d.name}” needs a new schedule`;
      sub = `${d.problem} ${botName} can turn “${d.schedule || 'the description'}” into a schedule for you.`;
      actions = (
        <>
          <button type="button" className="cfg-btn cfg-btn--primary" onClick={() => act(item.id, 'ask_bot')}>Ask {botName} to fix it</button>
          <button type="button" className="link-btn link-btn--small" onClick={() => act(item.id, 'skip')}>Skip</button>
        </>
      );
      break;
    case 'file':
      question = item.title;
      sub = `Files stay on Grok Bot’s computer. Download the ones you need there, then upload them in ${botName}’s chat: ${(d.files ?? []).slice(0, 4).map((f: { path: string }) => f.path).join(', ')}${(d.files ?? []).length > 4 ? '…' : ''}`;
      actions = (
        <>
          <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => act(item.id, 'ask_bot')}>Tell {botName} about them</button>
          <button type="button" className="link-btn link-btn--small" onClick={() => act(item.id, 'done')}>Got it</button>
        </>
      );
      break;
    default:
      question = item.title;
      actions = <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => act(item.id, 'done')}>Got it</button>;
  }

  return (
    <div className={`setup-step setup-step--${item.kind}`}>
      <div className="setup-step__head">
        <div className="setup-step__text">
          <div className="setup-step__q">{question}</div>
          {sub && <div className="setup-step__sub">{sub}</div>}
        </div>
      </div>
      {form ? (
        <KeyForm
          item={item}
          botId={botId}
          botName={botName}
          onCancel={() => setForm(null)}
          onSaved={async () => { setForm(null); await reload(); }}
          onError={onError}
        />
      ) : <div className="setup-step__actions">{actions}</div>}
    </div>
  );
}

function KeyForm({ item, botId, botName, onCancel, onSaved, onError }: {
  item: SetupItem; botId: string; botName: string;
  onCancel: () => void; onSaved: () => Promise<void>; onError: (m: string | null) => void;
}) {
  const d = item.detail ?? {};
  const login = item.kind === 'credential' && d.kind === 'login';
  const base = String(d.envName || `${d.service || d.name || 'SERVICE'}_${login ? 'LOGIN' : 'API_KEY'}`).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/_(LOGIN|PASSWORD|USERNAME)$/, '');
  const [name, setName] = useState(base);
  const [value, setValue] = useState('');
  const [user, setUser] = useState('');
  // On by default: a key given once is reused when later Bots need it.
  const [shared, setShared] = useState(true);
  const [busy, setBusy] = useState(false);
  const service = String(d.service || d.name || '');

  const save = async () => {
    onError(null); setBusy(true);
    try {
      const scope = shared ? null : botId;
      if (login) {
        await configApi.saveSecret({ botId: scope, name: `${name}_USERNAME`, value: user, service, note: 'username' });
        await configApi.saveSecret({ botId: scope, name: `${name}_PASSWORD`, value, service, note: 'password', setupId: item.id });
      } else {
        await configApi.saveSecret({ botId: scope, name, value, service, note: d.usedFor ? String(d.usedFor).slice(0, 200) : '', setupId: item.id });
      }
      await onSaved();
    } catch (e) { onError((e as Error).message); } finally { setBusy(false); }
  };

  const ok = !!name.trim() && !!value && (!login || !!user.trim());
  return (
    <form className="setup-key" onSubmit={(e) => { e.preventDefault(); if (ok && !busy) void save(); }}>
      {login && (
        <label className="setup-key__field"><span>Username or email</span>
          <input className="text-input" value={user} autoComplete="off" onChange={(e) => setUser(e.target.value)} />
        </label>
      )}
      <label className="setup-key__field"><span>{login ? 'Password' : 'Key'}</span>
        <input className="text-input" type="password" value={value} autoComplete="new-password" spellCheck={false} placeholder={login ? '' : 'Paste the key'} onChange={(e) => setValue(e.target.value)} />
      </label>
      <label className="setup-key__field"><span>Variable name</span>
        <input className="text-input setup-key__mono" value={name} spellCheck={false} onChange={(e) => setName(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'))} />
      </label>
      <label className="setup-key__check">
        <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} /> Let all my Bots use it (not just {botName})
      </label>
      <div className="setup-key__hint">
        {botName} gets it as {login ? <><code>${name}_USERNAME</code> and <code>${name}_PASSWORD</code></> : <code>${name}</code>} in its commands. It’s encrypted and never shown again.
      </div>
      <div className="setup-step__actions">
        <button type="submit" className="cfg-btn cfg-btn--primary" disabled={!ok || busy}>{busy ? 'Saving…' : 'Save'}</button>
        <button type="button" className="cfg-btn cfg-btn--secondary" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}
