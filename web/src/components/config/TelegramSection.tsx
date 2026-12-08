import { useEffect, useState } from 'react';
import { configApi, type TelegramState } from '../../lib/configApi';
import { ConfirmButton, Field } from './ui';

/** Settings → Telegram: chat with your chief of staff Bot from your own Telegram bot. */
export function TelegramSection() {
  const [t, setT] = useState<TelegramState | null>(null);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => { configApi.telegram().then(setT).catch((e) => setLoadError((e as Error).message)); }, []);

  // While waiting for the user to open the link, check for the link every few seconds.
  const waiting = !!t?.connected && !t.linked && !!t.linkUrl;
  useEffect(() => {
    if (!waiting) return;
    const id = setInterval(() => { configApi.telegram().then(setT).catch(() => {}); }, 3000);
    return () => clearInterval(id);
  }, [waiting]);

  const run = async (fn: () => Promise<TelegramState>, ok?: string) => {
    setBusy(true); setNote(null);
    try {
      setT(await fn());
      if (ok) setNote({ ok: true, text: ok });
    } catch (e) {
      setNote({ ok: false, text: (e as Error).message });
    } finally { setBusy(false); }
  };

  const save = () => run(async () => { const s = await configApi.connectTelegram(token.trim()); setToken(''); return s; });

  if (loadError) return <div className="cfg-error">{loadError}</div>;
  if (!t) return <div className="cfg-empty cfg-empty--flat">Loading…</div>;

  const status = !t.connected ? 'Not set up' : t.linked ? 'Connected' : 'Waiting for you to link your chat';

  return (
    <>
      <div className="app-settings__head">
        <h1>Telegram</h1>
        <p>Chat with your chief of staff Bot from Telegram. Its replies, check-ins, routine results and approval requests come to you there. Everything also shows in the web app.</p>
      </div>

      <section className="cfg-section">
        <div className="cfg-card">
          <div className="cfg-row">
            <span className={`computer-status-dot is-${t.linked && !t.error ? 'on' : 'off'}`} aria-hidden />
            <div className="cfg-row__text">
              <div className="cfg-row__title">{t.botUsername ? `@${t.botUsername}` : 'Telegram'} · {status}</div>
              <div className="cfg-row__sub">
                {t.linked ? `Linked to ${t.chatName ?? 'your Telegram account'}. Messages from anyone else are ignored.` : t.connected ? 'Open the link below on the Telegram account you want to use.' : 'Paste a bot token below to start.'}
              </div>
            </div>
            {t.connected && (
              <ConfirmButton className="cfg-btn cfg-btn--secondary" confirmLabel="Disconnect" onConfirm={() => run(configApi.disconnectTelegram, 'Telegram disconnected. The token was deleted.')}>Disconnect</ConfirmButton>
            )}
          </div>
        </div>
        {t.error && <div className="cfg-error">{t.error}</div>}
      </section>

      {t.connected && !t.linked && (
        <section className="cfg-section">
          {t.linkUrl ? (
            <Field label="Link your Telegram account" hint={<>The link works once and expires{t.linkExpiresAt ? ` at ${new Date(t.linkExpiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}. Or send <code>/start {t.linkCode}</code> to @{t.botUsername}.</>}>
              <div className="provider-actions">
                <a className="cfg-btn cfg-btn--primary" href={t.linkUrl} target="_blank" rel="noreferrer noopener">Open @{t.botUsername} in Telegram</a>
              </div>
            </Field>
          ) : (
            <div className="provider-actions">
              <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy} onClick={() => run(configApi.newTelegramLink)}>Get a new link</button>
            </div>
          )}
        </section>
      )}

      {t.linked && (
        <section className="cfg-section">
          <div className="provider-actions">
            <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => run(configApi.newTelegramLink, 'Open the new link on the Telegram account you want to use.')}>Link a different Telegram account</button>
          </div>
          <div className="cfg-field__hint">Send <code>/stop</code> in Telegram to stop your Bot mid-task.</div>
        </section>
      )}

      <section className="cfg-section">
        <Field
          label={t.connected ? 'Replace bot token' : 'Bot token'}
          htmlFor="telegram-token"
          hint={<>In Telegram, message <a href="https://t.me/BotFather" target="_blank" rel="noreferrer noopener">@BotFather</a>, send <code>/newbot</code>, and paste the token it gives you. It’s checked with Telegram, stored encrypted on the server, and never sent to your browser or to the AI.</>}
        >
          <input id="telegram-token" className="text-input" type="password" value={token} placeholder="123456789:ABC…" autoComplete="off" spellCheck={false} onChange={(e) => { setToken(e.target.value); setNote(null); }} />
        </Field>
        {note && <div className={note.ok ? 'cfg-ok' : 'cfg-error'}>{note.text}</div>}
        <div className="provider-actions">
          <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy || !token.trim()} onClick={save}>
            {busy ? 'Checking…' : 'Verify and save'}
          </button>
        </div>
      </section>
    </>
  );
}
