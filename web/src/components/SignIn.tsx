import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { completeRedirect, sendEmailCode, signInWithGoogle, verifyEmailCode } from '../lib/supabase';
import { desktop } from '../lib/desktop';
import { useStore } from '../store';
import { pendingSharedBot } from '../lib/shareLink';

export function SignIn() {
  const devLogin = useStore((s) => s.devLogin);
  const supabase = useStore((s) => s.supabase);
  const checkAuth = useStore((s) => s.checkAuth);
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(() => (new URLSearchParams(location.search).get('login') === 'failed' ? 'Sign-in didn’t finish. Try again.' : null));

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    try { await fn(); } catch (err) { setError((err as Error).message || 'Something went wrong. Try again.'); } finally { setBusy(false); }
  };

  // Coming back from Google (or an emailed link): finish signing in.
  useEffect(() => {
    if (!supabase) return;
    setBusy(true);
    completeRedirect(supabase)
      .then(async (returned) => { if (returned) await checkAuth(); })
      .catch((err) => setError((err as Error).message || 'Sign-in didn’t finish. Try again.'))
      .finally(() => setBusy(false));
  }, [supabase, checkAuth]);

  const dev = (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.includes('@')) { setError('Enter an email address'); return; }
    run(async () => { await api.devLogin(email.trim(), name.trim() || undefined); await checkAuth(); });
  };

  const sendCode = (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabase) return;
    if (!email.includes('@')) { setError('Enter your email address'); return; }
    run(async () => { await sendEmailCode(supabase, email.trim()); setCodeSent(true); setCode(''); });
  };

  const verify = (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabase) return;
    const digits = code.replace(/\D/g, '');
    if (digits.length < 6) { setError('Enter the 6-digit code from the email'); return; }
    run(async () => { await verifyEmailCode(supabase, email.trim(), digits); await checkAuth(); });
  };

  return (
    <div className="signin">
      <div className="signin__card">
        <div className="signin__hero">
          <img className="signin__logo" src="/logo.png" alt="Crewbot" width={84} height={84} />
        </div>
        <h1 className="signin__title">Crewbot</h1>
        <p className="signin__sub">AI teammates with their own computers. Hand them a task and they get it done.</p>
        {pendingSharedBot() && <p className="signin__shared">Someone shared a Bot with you. Sign in to add it to your Bots.</p>}
        {supabase ? (
          <>
            <button type="button" className="btn btn--primary signin__google" disabled={busy} onClick={() => run(async () => {
              // Inside the desktop app, Google sign-in happens in the system browser.
              if (desktop) { await desktop.signInWithBrowser(); await checkAuth(); } else await signInWithGoogle(supabase);
            })}>
              <GoogleG /> Sign in with Google
            </button>
            <div className="signin__divider signin__or"><span>or use your email</span></div>
            {!codeSent ? (
              <form className="signin__dev" onSubmit={sendCode}>
                <input className="text-input" type="email" autoComplete="email" placeholder="you@example.com" value={email} onChange={(e) => setEmail(e.target.value)} aria-label="Email" />
                <button type="submit" className="btn btn--secondary" disabled={busy}>{busy ? 'Sending…' : 'Email me a code'}</button>
              </form>
            ) : (
              <form className="signin__dev" onSubmit={verify}>
                <p className="signin__hint">We sent a 6-digit code to <strong>{email.trim()}</strong>.</p>
                <input className="text-input signin__code" inputMode="numeric" autoComplete="one-time-code" maxLength={8} placeholder="123456" value={code} onChange={(e) => setCode(e.target.value)} aria-label="Sign-in code" autoFocus />
                <button type="submit" className="btn btn--secondary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
                <button type="button" className="link-btn link-btn--small signin__back" disabled={busy} onClick={() => { setCodeSent(false); setError(null); }}>Use a different email</button>
              </form>
            )}
          </>
        ) : (
          <a className="btn btn--primary signin__google" href="/api/auth/google/start">
            <GoogleG /> Sign in with Google
          </a>
        )}
        {devLogin && (
          <form className="signin__dev" onSubmit={dev}>
            <div className="signin__divider"><span>Dev sign-in</span></div>
            <input className="text-input" type="email" placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} aria-label="Dev email" />
            <input className="text-input" placeholder="Name (optional)" value={name} onChange={(e) => setName(e.target.value)} aria-label="Name" />
            <button type="submit" className="btn btn--secondary" disabled={busy}>{busy ? 'Signing in…' : 'Continue with email'}</button>
          </form>
        )}
        {error && <div className="card__error signin__error">{error}</div>}
        <p className="signin__foot">Open source. Not affiliated with xAI.</p>
      </div>
    </div>
  );
}

function GoogleG() {
  return (
    <svg width="16" height="16" viewBox="0 0 48 48" aria-hidden>
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34.1 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
      <path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34.1 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2c-2 1.5-4.5 2.4-7.2 2.4-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
    </svg>
  );
}
