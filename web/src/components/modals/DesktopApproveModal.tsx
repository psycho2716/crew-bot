import { useEffect, useState } from 'react';
import { Modal } from './Modal';
import { clearDesktopLogin, pendingDesktopLogin } from '../../lib/desktop';

/** Shown in the browser the desktop app opened: confirm that this desktop app may sign in as you. */
export function DesktopApproveModal() {
  const [code] = useState(pendingDesktopLogin);
  const [device, setDevice] = useState<string | null>(null);
  const [state, setState] = useState<'ask' | 'busy' | 'done' | 'error' | 'hidden'>('ask');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!code) return;
    fetch(`/api/auth/desktop/pending/${encodeURIComponent(code)}`, { credentials: 'include' })
      .then(async (r) => {
        const j = await r.json().catch(() => ({}));
        if (!r.ok) { setState('error'); setError(j.error ?? 'This desktop sign-in expired.'); clearDesktopLogin(); return; }
        setDevice(j.device);
      })
      .catch(() => { setState('error'); setError('Couldn’t reach the server.'); });
  }, [code]);

  if (!code || state === 'hidden') return null;
  const close = () => { clearDesktopLogin(); setState('hidden'); };

  const approve = async () => {
    setState('busy');
    const r = await fetch('/api/auth/desktop/approve', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
    clearDesktopLogin();
    if (r.ok) { setState('done'); return; }
    setState('error');
    setError(((await r.json().catch(() => ({}))) as { error?: string }).error ?? 'That didn’t work. Start again from the desktop app.');
  };

  return (
    <Modal onClose={close} label="Sign in to the desktop app" className="desktop-approve">
      <div className="modal__header"><div className="modal__title">Crewbot desktop app</div></div>
      <div className="desktop-approve__body">
        {state === 'done' ? (
          <p>You’re signed in on the desktop app. You can close this tab and go back to it.</p>
        ) : state === 'error' ? (
          <p className="card__error">{error}</p>
        ) : (
          <>
            <p>Sign in to the Crewbot desktop app on <strong>{device ?? '…'}</strong> as you?</p>
            <p className="desktop-approve__note">Only continue if you just started this from the desktop app on your own computer.</p>
          </>
        )}
      </div>
      <div className="modal__footer">
        {state === 'ask' || state === 'busy' ? (
          <>
            <button type="button" className="btn btn--secondary" onClick={close}>Cancel</button>
            <button type="button" className="btn btn--primary" data-autofocus disabled={state === 'busy' || !device} onClick={approve}>Sign in the desktop app</button>
          </>
        ) : (
          <button type="button" className="btn btn--secondary" onClick={close}>Close</button>
        )}
      </div>
    </Modal>
  );
}
