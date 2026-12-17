import { useCallback, useEffect, useState } from 'react';
import { configApi, type LoginInput, type SiteLogin } from '../../lib/configApi';
import { isHelperBot, useStore } from '../../store';
import { Icon } from '../Icon';
import { ConfirmButton, Field } from './ui';

/** "github.com" from whatever the user typed, for the live preview under the field. */
function siteFrom(input: string): string {
  let s = input.trim().toLowerCase();
  if (!s) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//.test(s)) s = `https://${s}`;
  try { return new URL(s).hostname.replace(/^www\./, ''); } catch { return ''; }
}

const timeAgo = (ts: number | null) => {
  if (!ts) return 'never used';
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1) return 'used just now';
  if (m < 60) return `used ${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `used ${h} h ago`;
  return `used ${Math.round(h / 24)} d ago`;
};

interface Draft { site: string; loginUrl: string; label: string; username: string; password: string; totp: string; removeTotp: boolean; note: string; botId: string }
const emptyDraft: Draft = { site: '', loginUrl: '', label: '', username: '', password: '', totp: '', removeTotp: false, note: '', botId: '' };

/**
 * Settings → Website logins: usernames and passwords saved for specific websites. Bots sign in with
 * them through fill_saved_login, which types them only on the matching site; the Bot never sees them.
 */
export function LoginsSection() {
  const allBots = useStore((s) => s.bots);
  const bots = allBots.filter((b) => b.kind !== 'room' && !isHelperBot(b));
  const [logins, setLogins] = useState<SiteLogin[] | null>(null);
  const [editing, setEditing] = useState<SiteLogin | 'new' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    configApi.logins().then((r) => setLogins(r.logins)).catch((e) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  const botName = (id: string | null) => (id ? `Preferred by ${bots.find((b) => b.id === id)?.name ?? 'a removed Bot'}` : 'All Bots');

  return (
    <>
      <div className="app-settings__head">
        <h1>Website logins</h1>
        <p>Save a username and password for a website, and your Bots can sign in to it on their computer. They never see what you save here.</p>
      </div>

      <section className="cfg-section">
        <div className="logins-how">
          <Icon name="settings" size={14} opacity={0.6} />
          <span>When a Bot reaches the sign-in page, the app types the saved details for it, but only if the page really is on the website you saved (so a lookalike site can’t get them) and only on secure (https) pages. Logins are encrypted on this server.</span>
        </div>
      </section>

      {editing && (
        <LoginForm
          login={editing === 'new' ? null : editing}
          bots={bots.map((b) => ({ id: b.id, name: b.name }))}
          onCancel={() => setEditing(null)}
          onSaved={() => { setEditing(null); load(); }}
        />
      )}

      <section className="cfg-section">
        <div className="logins-head">
          <div className="cfg-section__label">Saved logins</div>
          {!editing && <button type="button" className="cfg-btn cfg-btn--primary" onClick={() => setEditing('new')}><Icon name="plus" size={12} /> Add a login</button>}
        </div>
        {error && <div className="cfg-error">{error}</div>}
        {logins === null ? (
          <div className="cfg-empty">Loading…</div>
        ) : logins.length === 0 ? (
          <div className="cfg-empty">No website logins yet. Add one, then ask a Bot to do something on that site.</div>
        ) : (
          <div className="cfg-card">
            {logins.map((l) => (
              <div key={l.id} className="cfg-row login-row">
                <span className="login-row__mark" aria-hidden>{l.site.charAt(0).toUpperCase()}</span>
                <div className="cfg-row__text">
                  <div className="cfg-row__title">{l.site}{l.label && <span className="login-row__label"> · {l.label}</span>}</div>
                  <div className="cfg-row__sub">
                    {l.usernameHint} · ••••••••{l.hasTotp ? ' · 2FA' : ''} · {botName(l.botId)} · {timeAgo(l.lastUsedAt)}
                  </div>
                  {l.note && <div className="cfg-row__sub">{l.note}</div>}
                </div>
                <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setEditing(l)} disabled={!!editing}>Edit</button>
                <ConfirmButton confirmLabel="Delete" onConfirm={async () => { await configApi.deleteLogin(l.id); load(); }}>Remove</ConfirmButton>
              </div>
            ))}
          </div>
        )}
      </section>
    </>
  );
}

function LoginForm({ login, bots, onCancel, onSaved }: { login: SiteLogin | null; bots: { id: string; name: string }[]; onCancel: () => void; onSaved: () => void }) {
  const [d, setD] = useState<Draft>(() => login
    ? { ...emptyDraft, site: login.site, loginUrl: login.loginUrl, label: login.label, note: login.note, botId: login.botId ?? '' }
    : emptyDraft);
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [twoFa, setTwoFa] = useState(!!login?.hasTotp);
  const set = (p: Partial<Draft>) => { setD({ ...d, ...p }); setError(null); };
  const site = siteFrom(d.site);

  const save = async () => {
    setBusy(true); setError(null);
    const body: LoginInput = {
      botId: d.botId || null,
      site: d.site,
      loginUrl: d.loginUrl,
      label: d.label,
      note: d.note,
      ...(d.username || !login ? { username: d.username } : {}),
      ...(d.password || !login ? { password: d.password } : {}),
      ...(d.removeTotp ? { totp: '' } : d.totp ? { totp: d.totp } : {}),
    };
    try {
      if (login) await configApi.updateLogin(login.id, body);
      else await configApi.createLogin(body);
      onSaved();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <section className="cfg-section">
      <div className="cfg-section__label">{login ? `Edit login for ${login.site}` : 'New login'}</div>
      <form className="login-form" onSubmit={(e) => { e.preventDefault(); void save(); }} autoComplete="off">
        <Field label="Website" htmlFor="lg-site" hint={site ? <>Bots can use it on <b>{site}</b> and its subdomains.</> : 'The site’s address, like github.com or https://app.example.com'}>
          <input id="lg-site" className="text-input" value={d.site} maxLength={300} placeholder="github.com" autoComplete="off" onChange={(e) => set({ site: e.target.value })} />
        </Field>
        <div className="login-form__grid">
          <Field label="Username or email" htmlFor="lg-user" hint={login ? `Saved: ${login.usernameHint}. Leave empty to keep it.` : undefined}>
            <input id="lg-user" className="text-input" value={d.username} maxLength={500} autoComplete="off" placeholder={login ? 'Unchanged' : 'you@example.com'} onChange={(e) => set({ username: e.target.value })} />
          </Field>
          <Field label="Password" htmlFor="lg-pass" hint={login ? 'Leave empty to keep the saved password.' : undefined}>
            <div className="login-pass">
              <input id="lg-pass" className="text-input" type={show ? 'text' : 'password'} value={d.password} maxLength={1000} autoComplete="new-password" placeholder={login ? 'Unchanged' : ''} onChange={(e) => set({ password: e.target.value })} />
              <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setShow(!show)} aria-pressed={show}>{show ? 'Hide' : 'Show'}</button>
            </div>
          </Field>
        </div>
        <div className="login-form__grid">
          <Field label="Preferred by" htmlFor="lg-bot" hint="Every Bot can use every saved login. This only picks which login a Bot uses first when a site has more than one.">
            <select id="lg-bot" className="text-input" value={d.botId} onChange={(e) => set({ botId: e.target.value })}>
              <option value="">All my Bots</option>
              {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </Field>
          <Field label="Name (optional)" htmlFor="lg-label" hint="Tells logins apart when you save more than one for a site.">
            <input id="lg-label" className="text-input" value={d.label} maxLength={60} placeholder="e.g. Work account" onChange={(e) => set({ label: e.target.value })} />
          </Field>
        </div>
        <Field label="Sign-in page (optional)" htmlFor="lg-url" hint="Where a Bot should go to sign in, if it isn’t the home page.">
          <input id="lg-url" className="text-input" value={d.loginUrl} maxLength={500} placeholder={site ? `https://${site}/login` : 'https://example.com/login'} onChange={(e) => set({ loginUrl: e.target.value })} />
        </Field>

        {twoFa ? (
          <Field label="2FA setup key (optional)" htmlFor="lg-totp" hint={
            <>The key or otpauth:// link from the site’s “set up authenticator app” step. Bots then get fresh 6-digit codes when signing in.
              {login?.hasTotp && <> A key is saved; leave empty to keep it, or <button type="button" className="link-btn" onClick={() => set({ removeTotp: !d.removeTotp, totp: '' })}>{d.removeTotp ? 'keep it' : 'remove it'}</button>.</>}</>
          }>
            <input id="lg-totp" className="text-input" value={d.totp} maxLength={400} disabled={d.removeTotp} placeholder={d.removeTotp ? 'Will be removed' : login?.hasTotp ? 'Unchanged' : 'JBSWY3DPEHPK3PXP'} autoComplete="off" onChange={(e) => set({ totp: e.target.value })} />
          </Field>
        ) : (
          <button type="button" className="link-btn login-form__more" onClick={() => setTwoFa(true)}>+ Add a 2FA authenticator key</button>
        )}

        <Field label="Note for the Bot (optional)" htmlFor="lg-note" hint="Anything it should know, e.g. “use the SSO button” or “pick the Acme workspace”.">
          <input id="lg-note" className="text-input" value={d.note} maxLength={300} onChange={(e) => set({ note: e.target.value })} />
        </Field>

        {error && <div className="cfg-error">{error}</div>}
        <div className="provider-actions">
          <button type="button" className="cfg-btn cfg-btn--secondary" onClick={onCancel} disabled={busy}>Cancel</button>
          <button type="submit" className="cfg-btn cfg-btn--primary" disabled={busy || !site || (!login && (!d.username.trim() || !d.password))}>{busy ? 'Saving…' : login ? 'Save changes' : 'Save login'}</button>
        </div>
      </form>
    </section>
  );
}
