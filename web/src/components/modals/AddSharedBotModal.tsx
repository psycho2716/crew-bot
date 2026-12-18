import { useEffect, useState } from 'react';
import { Modal } from './Modal';
import { api, type SharedBotPreview } from '../../lib/api';
import { clearSharedBot, pendingSharedBot } from '../../lib/shareLink';
import { BotAvatar } from '../../avatar/BotAvatar';
import { useStore } from '../../store';

/** Shown after opening someone's Bot share link: add a copy of that Bot to your Bots. */
export function AddSharedBotModal() {
  const [token] = useState(pendingSharedBot);
  const [bot, setBot] = useState<SharedBotPreview | null>(null);
  const [state, setState] = useState<'loading' | 'ask' | 'busy' | 'error' | 'hidden'>('loading');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!token) return;
    api.sharedBot(token)
      .then((r) => { setBot(r.bot); setState('ask'); })
      .catch((e) => { setError(e.message); setState('error'); clearSharedBot(); });
  }, [token]);

  if (!token || state === 'hidden') return null;
  const close = () => { clearSharedBot(); setState('hidden'); };

  const add = async () => {
    setState('busy');
    try {
      const { botId } = await api.addSharedBot(token);
      clearSharedBot();
      setState('hidden');
      const st = useStore.getState();
      await st.loadBots();
      st.selectBot(botId);
    } catch (e) {
      setError((e as Error).message);
      setState('error');
    }
  };

  return (
    <Modal onClose={close} label="Add a shared Bot" className="share-bot">
      <div className="modal__header"><div className="modal__title">Add a shared Bot</div></div>
      <div className="share-bot__body">
        {state === 'loading' && <p>Loading…</p>}
        {bot && state !== 'loading' && (
          <div className="share-bot__card">
            <BotAvatar shape={bot.avatarShape} color={bot.avatarColor} size={56} title={bot.name} />
            <div>
              <div className="share-bot__name">{bot.name}</div>
              {bot.label && <div className="share-bot__label">{bot.label}</div>}
              {bot.description && <p className="share-bot__desc">{bot.description}</p>}
              {bot.skills.length > 0 && <p className="share-bot__skills">Skills: {bot.skills.map((s) => s.name).join(', ')}</p>}
            </div>
          </div>
        )}
        {bot && state === 'ask' && <p className="share-bot__note">You get your own copy, with its instructions and skills. Its owner’s chats, files, keys and logins don’t come with it.</p>}
        {state === 'error' && <p className="card__error">{error}</p>}
      </div>
      <div className="modal__footer">
        {state === 'error' ? (
          <button type="button" className="btn btn--secondary" onClick={close}>Close</button>
        ) : (
          <>
            <button type="button" className="btn btn--secondary" onClick={close}>Not now</button>
            <button type="button" className="btn btn--primary" data-autofocus disabled={state !== 'ask'} onClick={add}>Add to my Bots</button>
          </>
        )}
      </div>
    </Modal>
  );
}
