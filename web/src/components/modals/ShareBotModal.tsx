import { useEffect, useState } from 'react';
import { Modal } from './Modal';
import { api } from '../../lib/api';

/** Share a Bot: make a link others can open to add their own copy of it. */
export function ShareBotModal({ botId, botName, onClose }: { botId: string; botName: string; onClose: () => void }) {
  const [url, setUrl] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.shareLink(botId).then((r) => setUrl(r.url)).catch((e) => { setUrl(null); setError(e.message); });
  }, [botId]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setError('');
    try { await fn(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const create = () => run(async () => { setUrl((await api.shareBot(botId)).url); });
  const stop = () => run(async () => { await api.unshareBot(botId); setUrl(null); setCopied(false); });
  const copy = async () => {
    if (!url) return;
    try { await navigator.clipboard.writeText(url); setCopied(true); } catch { setError('Couldn’t copy. Select the link and copy it yourself.'); }
  };

  return (
    <Modal onClose={onClose} label={`Share ${botName}`} className="share-bot">
      <div className="modal__header"><div className="modal__title">Share {botName}</div></div>
      <div className="share-bot__body">
        <p>Anyone with the link can sign in to Crewbot and add their own copy of {botName}.</p>
        <ul className="share-bot__list">
          <li><strong>Goes with it:</strong> name, look, role, instructions, voice and effort settings, and skills.</li>
          <li><strong>Stays with you:</strong> chats, files, memories, keys, logins, connected apps and the model choice. Anything in the instructions that looks like a password or key is removed from the copy.</li>
        </ul>
        {url && (
          <div className="share-bot__link">
            <input readOnly value={url} aria-label="Share link" onFocus={(e) => e.currentTarget.select()} />
            <button type="button" className="btn btn--primary" onClick={copy}>{copied ? 'Copied' : 'Copy link'}</button>
          </div>
        )}
        {url && <p className="share-bot__note">Copies are made from {botName} as it is when someone adds it. Stop sharing to turn the link off; copies already added stay with their owners.</p>}
        {error && <p className="card__error">{error}</p>}
      </div>
      <div className="modal__footer">
        {url ? (
          <>
            <button type="button" className="btn btn--secondary" disabled={busy} onClick={stop}>Stop sharing</button>
            <button type="button" className="btn btn--secondary" onClick={onClose}>Done</button>
          </>
        ) : (
          <>
            <button type="button" className="btn btn--secondary" onClick={onClose}>Cancel</button>
            <button type="button" className="btn btn--primary" data-autofocus disabled={busy || url === undefined} onClick={create}>Create link</button>
          </>
        )}
      </div>
    </Modal>
  );
}
