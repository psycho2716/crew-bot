import { useState } from 'react';
import type { CardBody, Row } from '@shared/types';
import { api } from '../../lib/api';
import { Icon } from '../Icon';

type SecretBody = Extract<CardBody, { card: 'secret' }>;

/**
 * A Bot asks for keys (API keys, tokens, passwords). What the user types here is sent once, straight to
 * the encrypted key vault: it is never put in the chat, the app's store or the Bot's context. The Bot
 * then uses each key as $NAME on its computer.
 */
export function SecretCard({ row, body }: { row: Row; body: SecretBody }) {
  const pending = body.status === 'pending';
  const [values, setValues] = useState<Record<string, string>>({});
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const [shared, setShared] = useState(body.shared);
  const [busy, setBusy] = useState<'save' | 'skip' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const ready = body.fields.every((f) => f.optional || (values[f.name] ?? '').trim());

  const run = async (kind: 'save' | 'skip', fn: () => Promise<unknown>) => {
    setBusy(kind); setError(null);
    try {
      await fn();
      setValues({});
    } catch (e) {
      setError((e as Error).message || 'Something went wrong');
    } finally {
      setBusy(null);
    }
  };

  const save = () => run('save', () => api.saveSecretCard(row.botId, row.seq, values, shared));
  const skip = () => run('skip', () => api.dismiss(row.botId, row.seq));

  return (
    <div className={`card secret-card${pending ? '' : ' is-resolved'}`}>
      <div className="card__head">
        <span className="secret-card__badge" aria-hidden><Icon name="lock" size={18} /></span>
        <div className="card__titles">
          <div className="card__title">Keys for {body.service}</div>
          <div className="card__sub">{body.reason}</div>
        </div>
      </div>

      {pending ? (
        <form
          className="secret-card__form"
          autoComplete="off"
          onSubmit={(e) => { e.preventDefault(); if (ready && !busy) void save(); }}
        >
          {body.fields.map((f) => {
            const id = `secret-${row.botId}-${row.seq}-${f.name}`;
            return (
              <label key={f.name} className="secret-card__field" htmlFor={id}>
                <span className="secret-card__label">
                  {f.label}{f.optional ? <span className="secret-card__optional"> (optional)</span> : null}
                  <code className="secret-card__name">${f.name}</code>
                </span>
                <span className="secret-card__input">
                  <input
                    id={id}
                    className="text-input"
                    type={shown[f.name] ? 'text' : 'password'}
                    autoComplete="new-password"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    data-1p-ignore
                    data-lpignore="true"
                    placeholder={f.replaces ? `Replaces the saved key ${f.replaces}` : (f.placeholder ?? '')}
                    value={values[f.name] ?? ''}
                    disabled={!!busy}
                    onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
                  />
                  <button
                    type="button"
                    className="secret-card__peek"
                    aria-label={shown[f.name] ? 'Hide' : 'Show'}
                    onClick={() => setShown((s) => ({ ...s, [f.name]: !s[f.name] }))}
                  >
                    {shown[f.name] ? 'Hide' : 'Show'}
                  </button>
                </span>
              </label>
            );
          })}

          <label className="secret-card__share">
            <input type="checkbox" checked={shared} disabled={!!busy} onChange={(e) => setShared(e.target.checked)} />
            Save for all my Bots
          </label>

          <div className="secret-card__note">
            Saved encrypted in your keys (Settings). The Bot never sees the value: it uses it as ${body.fields[0]?.name} on its computer.
            {body.helpUrl && (
              <> <a href={body.helpUrl} target="_blank" rel="noopener noreferrer">Where to get it</a></>
            )}
          </div>

          <div className="card__actions">
            <button type="button" className="btn btn--secondary" disabled={!!busy} onClick={() => void skip()}>Skip</button>
            <button type="submit" className="btn btn--primary" disabled={!ready || !!busy}>{busy === 'save' ? 'Saving…' : 'Save securely'}</button>
          </div>
          {error && <div className="card__error">{error}</div>}
        </form>
      ) : (
        <div className={`card__outcome is-${body.status}`}>
          <Icon name={body.status === 'saved' ? 'check' : 'close'} size={12} opacity={0.7} />
          {body.status === 'saved'
            ? `Saved ${(body.saved ?? []).map((s) => `$${s.name} ${s.hint}`).join(', ')}${body.shared ? ' for all Bots' : ''}`
            : 'Skipped'}
        </div>
      )}
    </div>
  );
}
