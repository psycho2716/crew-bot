import { useCallback, useEffect, useState } from 'react';
import type { Bot } from '@shared/types';
import { configApi } from '../lib/configApi';
import { BotSetup } from './config/BotSetup';
import { Modal } from './modals/Modal';
import { Icon } from './Icon';

/** "Finish setup" card in the details panel while an imported Bot still has setup steps left. */
export function SetupBanner({ bot }: { bot: Bot }) {
  const [pending, setPending] = useState(0);
  const [open, setOpen] = useState(false);

  const load = useCallback(() => {
    configApi.setup(bot.id).then((r) => setPending(r.items.filter((i) => i.status === 'pending').length)).catch(() => setPending(0));
  }, [bot.id]);
  useEffect(() => { setPending(0); load(); }, [load]);

  if (!pending && !open) return null;
  return (
    <section>
      <div className="section-label">Finish setup</div>
      <div className="panel-card">
        <button type="button" className="panel-row panel-row--action setup-banner" onClick={() => setOpen(true)}>
          <span className="setup-banner__dot" aria-hidden />
          <span>{pending} step{pending === 1 ? '' : 's'} left from the Grok Bot import</span>
        </button>
      </div>
      {open && (
        <Modal onClose={() => { setOpen(false); load(); }} className="setup-modal" label={`Finish setting up ${bot.name}`}>
          <div className="modal__header">
            <div className="modal__title">Finish setting up {bot.name}</div>
            <button type="button" className="modal__close" onClick={() => { setOpen(false); load(); }} aria-label="Close"><Icon name="close" size={14} opacity={0.68} /></button>
          </div>
          <div className="setup-modal__body">
            <BotSetup botId={bot.id} botName={bot.name} onChange={setPending} />
          </div>
        </Modal>
      )}
    </section>
  );
}
