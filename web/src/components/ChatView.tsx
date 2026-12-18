import { useEffect, useMemo, useRef, useState } from 'react';
import { BotAvatar, BotAvatarFor } from '../avatar/BotAvatar';
import { api } from '../lib/api';
import { botVars } from '../lib/colors';
import { displayName, isHelperBot, sortedRows, useDetailsShown, useSelectedBot, useStore } from '../store';
import { PHONE, useMedia } from '../lib/media';
import { useConfigUI } from '../configStore';
import { BotThreadView } from './BotThreadView';
import { Composer } from './Composer';
import { Icon } from './Icon';
import { Menu } from './Menu';
import { Transcript } from './Transcript';
import { VoiceCallBar } from './VoiceCallBar';
import { ShareBotModal } from './modals/ShareBotModal';

export function ChatView() {
  const bot = useSelectedBot();
  const transcript = useStore((s) => (bot ? s.transcripts[bot.id] : undefined));
  const live = useStore((s) => (bot ? s.live[bot.id] : undefined));
  const detailsOpen = useDetailsShown();
  const set = useStore((s) => s.set);
  const showDetails = useStore((s) => s.showDetails);
  const phone = useMedia(PHONE);
  // Phones: the menu button shows a dot when another Bot has something new.
  const othersNeedYou = useStore((s) => s.bots.some((b) => !isHelperBot(b) && b.id !== s.selectedBotId && (b.unread > 0 || !!s.live[b.id]?.awaiting)));
  const menuBtn = phone && (
    <button type="button" className="icon-btn icon-btn--bordered chat__menu-btn" onClick={() => set({ navOpen: true })} aria-label="Show your Bots" title="Your Bots">
      <Icon name="sidebar" opacity={0.75} />
      {othersNeedYou && <span className="chat__menu-dot" aria-label="New activity" />}
    </button>
  );
  const [menu, setMenu] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const [thread, setThread] = useState<{ id: string; name: string } | null>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const rows = useMemo(() => sortedRows(transcript), [transcript]);
  const otherBot = useStore((s) => (thread ? s.bots.find((b) => b.id === thread.id) : undefined));

  const botKey = bot?.id ?? '';
  const [threadBot, setThreadBot] = useState(botKey);
  if (botKey !== threadBot) {
    setThreadBot(botKey);
    setThread(null);
  }
  useEffect(() => { if (thread && threadBot === botKey) backRef.current?.focus(); }, [thread, threadBot, botKey]);

  if (!bot) {
    return (
      <main className="chat chat--empty">
        {menuBtn && <header className="chat__header chat__header--bare">{menuBtn}</header>}
        <div className="empty-chat"><div className="empty-chat__sub">{phone ? 'Pick a Bot to start chatting.' : 'No Bot selected.'}</div></div>
      </main>
    );
  }

  const flash = (t: string) => { setToast(t); setTimeout(() => setToast(null), 2000); };
  const otherName = otherBot?.name ?? thread?.name ?? '';
  const detailsBtn = !detailsOpen && (
    <button type="button" className="icon-btn icon-btn--bordered" onClick={() => showDetails(true)} aria-label="Show details" title="Show details">
      <Icon name="sidebar" opacity={0.66} style={{ transform: 'scaleX(-1)' }} />
    </button>
  );

  return (
    <main className="chat" style={botVars(bot.avatarColor)}>
      <div className="chat__stage">
        <div className={`chat__stage-pane${thread ? ' is-hidden' : ''}`}>
          <Transcript bot={bot} rows={rows} live={live} loaded={!!transcript?.loaded} visible={!thread} onOpenThread={(peer) => { setMenu(false); setThread(peer); }} />
        </div>
        {thread && (
          <div className="chat__stage-pane">
            <BotThreadView self={bot} otherId={thread.id} otherName={thread.name} />
          </div>
        )}
      </div>
      <VoiceCallBar />
      {!thread && <Composer bot={bot} running={!!live?.isRunning} />}
      <header className={`chat__header${thread ? ' is-thread' : ''}`}>
        {thread ? (
          <button ref={backRef} type="button" className="icon-btn icon-btn--bordered chat__back" onClick={() => setThread(null)} aria-label={`Back to ${bot.name}`}>
            <Icon name="chev_left" size={18} />
          </button>
        ) : menuBtn}
        <span className="chat__pill-anchor">
          {thread ? (
            <span className="chat__pill chat__pill--static">
              <span className="chat__pair">
                <BotAvatarFor bot={bot} size={22} />
                {otherBot ? <BotAvatarFor bot={otherBot} size={22} /> : <BotAvatar shape="blob" color="gray" size={22} />}
              </span>
              <span className="chat__pill-name">{bot.name} and {otherName}</span>
            </span>
          ) : (
          <>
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
          </>
          )}
        </span>
        <div className="chat__header-right">
          {detailsBtn}
          {!thread && !phone && bot.kind !== 'room' && !isHelperBot(bot) && <button type="button" className="share-btn" onClick={() => setSharing(true)}>Share</button>}
        </div>
      </header>
      {toast && <div className="toast" role="status">{toast}</div>}
      {sharing && <ShareBotModal botId={bot.id} botName={displayName(bot)} onClose={() => setSharing(false)} />}
    </main>
  );
}
