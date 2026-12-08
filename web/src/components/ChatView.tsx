import { useMemo, useState } from 'react';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { api } from '../lib/api';
import { botVars } from '../lib/colors';
import { displayName, sortedRows, useDetailsShown, useSelectedBot, useStore } from '../store';
import { PHONE, useMedia } from '../lib/media';
import { useConfigUI } from '../configStore';
import { Composer } from './Composer';
import { Icon } from './Icon';
import { Menu } from './Menu';
import { Transcript } from './Transcript';
import { VoiceCallBar } from './VoiceCallBar';

export function ChatView() {
  const bot = useSelectedBot();
  const transcript = useStore((s) => (bot ? s.transcripts[bot.id] : undefined));
  const live = useStore((s) => (bot ? s.live[bot.id] : undefined));
  const detailsOpen = useDetailsShown();
  const set = useStore((s) => s.set);
  const showDetails = useStore((s) => s.showDetails);
  const phone = useMedia(PHONE);
  // Phones: the menu button shows a dot when another Bot has something new.
  const othersNeedYou = useStore((s) => s.bots.some((b) => b.id !== s.selectedBotId && (b.unread > 0 || !!s.live[b.id]?.awaiting)));
  const menuBtn = phone && (
    <button type="button" className="icon-btn icon-btn--bordered chat__menu-btn" onClick={() => set({ navOpen: true })} aria-label="Show your Bots" title="Your Bots">
      <Icon name="sidebar" opacity={0.75} />
      {othersNeedYou && <span className="chat__menu-dot" aria-label="New activity" />}
    </button>
  );
  const [menu, setMenu] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const rows = useMemo(() => sortedRows(transcript), [transcript]);

  if (!bot) {
    return (
      <main className="chat chat--empty">
        {menuBtn && <header className="chat__header chat__header--bare">{menuBtn}</header>}
        <div className="empty-chat"><div className="empty-chat__sub">{phone ? 'Pick a Bot to start chatting.' : 'No Bot selected.'}</div></div>
      </main>
    );
  }

  const flash = (t: string) => { setToast(t); setTimeout(() => setToast(null), 2000); };

  return (
    <main className="chat" style={botVars(bot.avatarColor)}>
      <Transcript bot={bot} rows={rows} live={live} loaded={!!transcript?.loaded} />
      <VoiceCallBar />
      <Composer bot={bot} running={!!live?.isRunning} />
      <header className="chat__header">
        {menuBtn}
        <span className="chat__pill-anchor">
          <button type="button" className="chat__pill" onClick={() => setMenu(!menu)} aria-haspopup="menu" aria-expanded={menu}>
            <BotAvatarFor bot={bot} size={24} />
            <span className="chat__pill-name">{displayName(bot)}</span>
          </button>
          {menu && (
            <Menu
              align="center"
              onClose={() => setMenu(false)}
              items={[
                { label: detailsOpen ? 'Hide details' : 'Show details', hint: phone ? undefined : '⇧⌘,', onSelect: () => showDetails(!detailsOpen) },
                { label: 'Open computer', onSelect: () => set({ viewerOpen: true }) },
                { label: 'New conversation', onSelect: () => api.fresh(bot.id).then(() => flash('Started a new conversation')).catch((e) => flash(e.message)) },
                { label: 'Bot settings', onSelect: () => useConfigUI.getState().openBotSettings(bot.id) },
              ]}
            />
          )}
        </span>
        <div className="chat__header-right">
          {!detailsOpen && (
            <button type="button" className="icon-btn icon-btn--bordered" onClick={() => showDetails(true)} aria-label="Show details" title="Show details">
              <Icon name="sidebar" opacity={0.66} style={{ transform: 'scaleX(-1)' }} />
            </button>
          )}
          {!phone && <button type="button" className="share-btn" onClick={() => flash('Sharing isn’t available yet')}>Share</button>}
        </div>
      </header>
      {toast && <div className="toast" role="status">{toast}</div>}
    </main>
  );
}
