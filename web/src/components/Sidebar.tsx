import { memo, useCallback, useState } from 'react';
import { useConfigUI } from '../configStore';
import { TasksIsland } from './config/TasksView';
import type { Bot } from '@shared/types';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { displayName, useStore } from '../store';
import { api } from '../lib/api';
import { CostumeAvatar, HALLOWEEN_COSTUMES } from '../avatar/CostumeAvatar';
import { Icon } from './Icon';
import { Menu } from './Menu';
import { UserAvatar } from './UserAvatar';
import { PHONE, useMedia } from '../lib/media';



function previewFor(bot: Bot, running: boolean, awaiting: string | null) {
  if (awaiting) return `Waiting for you: ${awaiting}`;
  if (running && !bot.lastPreview) return 'Working…';
  return bot.lastPreview ?? 'No messages yet';
}

const BotRow = memo(function BotRow({ bot, selected, running, awaiting, onSelect }: { bot: Bot; selected: boolean; running: boolean; awaiting: string | null; onSelect: (id: string) => void }) {
  return (
    <button type="button" className={`bot-row${selected ? ' is-selected' : ''}`} onClick={() => onSelect(bot.id)} aria-current={selected || undefined}>
      <span className="bot-row__avatar">
        <BotAvatarFor bot={bot} size={36} />
        {(running || awaiting || bot.unread > 0) && (
          <span className={`status-dot ${awaiting ? 'is-attention' : running ? 'is-working' : 'is-unread'}`} aria-label={awaiting ? 'Needs attention' : running ? 'Working' : 'Unread activity'} />
        )}
      </span>
      <span className="bot-row__text">
        <span className="bot-row__name">{displayName(bot)}</span>
        <span className="bot-row__preview">{previewFor(bot, running, awaiting)}</span>
      </span>
    </button>
  );
});

export function Sidebar() {
  const bots = useStore((s) => s.bots);
  const live = useStore((s) => s.live);
  const storeSelectedBotId = useStore((s) => s.selectedBotId);
  const inTasks = useConfigUI((s) => s.view === 'tasks');
  const selectedBotId = inTasks ? null : storeSelectedBotId; // nothing highlighted while the Tasks view is open
  const user = useStore((s) => s.user);
  const phone = useMedia(PHONE);
  const collapsed = useStore((s) => s.sidebarCollapsed) && !phone; // phones always show the full list
  const set = useStore((s) => s.set);
  const storeSelectBot = useStore((s) => s.selectBot);
  // Picking a bot (even the one already selected) leaves the Tasks view.
  const selectBot = useCallback((id: string) => { useConfigUI.getState().setView('chat'); storeSelectBot(id); useStore.getState().set({ navOpen: false }); }, [storeSelectBot]);
  const setModal = useStore((s) => s.setModal);
  const [accountMenu, setAccountMenu] = useState(false);
  const logout = async () => { await api.logout().catch(() => {}); location.reload(); };

  const primary = bots.find((b) => b.isPrimary);
  const others = bots.filter((b) => !b.isPrimary).sort((a, b) => b.lastActivityAt - a.lastActivityAt);

  return (
    <aside className={`sidebar${collapsed ? ' is-collapsed' : ''}`}>
      <div className="sidebar__titlebar">
        <div className="sidebar__controls">
          <button type="button" className="icon-btn icon-btn--plain" onClick={() => (phone ? set({ navOpen: false }) : set({ sidebarCollapsed: !collapsed }))} aria-label={phone ? 'Close menu' : collapsed ? 'Expand sidebar' : 'Collapse sidebar'} title={phone ? 'Close menu' : 'Toggle sidebar (⌘B)'}>
            <Icon name={phone ? 'close' : 'sidebar'} opacity={0.66} />
          </button>
          {!collapsed && (
            <>
              <button type="button" className="icon-btn" onClick={() => setModal('search')} aria-label="Search" title="Search (⌘K)">
                <Icon name="search" opacity={0.66} />
              </button>
              <button type="button" className="icon-btn" onClick={() => setModal('create')} aria-label="New Bot" title="New Bot">
                <Icon name="plus" opacity={0.66} />
              </button>
            </>
          )}
        </div>
      </div>

      <div className="sidebar__scroll">
        <TasksIsland />
        {primary && (
          <div className="pinned">
            <button type="button" className={`pinned__tile${selectedBotId === primary.id ? ' is-selected' : ''}`} onClick={() => selectBot(primary.id)} title={displayName(primary)}>
              <span className="pinned__avatar">
                <BotAvatarFor bot={primary} size={collapsed ? 44 : 60} star />
                {live[primary.id]?.isRunning && <span className="status-dot is-working pinned__dot" />}
              </span>
              {!collapsed && <span className="pinned__label">{displayName(primary)}</span>}
            </button>
          </div>
        )}
        <div className="bot-list">
          {others.map((b) =>
            collapsed ? (
              <button key={b.id} type="button" className={`bot-rail-item${selectedBotId === b.id ? ' is-selected' : ''}`} onClick={() => selectBot(b.id)} title={displayName(b)}>
                <BotAvatarFor bot={b} size={36} />
              </button>
            ) : (
              <BotRow key={b.id} bot={b} selected={selectedBotId === b.id} running={!!live[b.id]?.isRunning} awaiting={live[b.id]?.awaiting?.reason ?? null} onSelect={selectBot} />
            ),
          )}
          {!collapsed && others.length === 0 && (
            <button type="button" className="bot-list__empty" onClick={() => setModal('create')}>
              <span className="bot-list__empty-plus"><Icon name="plus" size={14} opacity={0.66} /></span>
              <span>
                <span className="bot-row__name">Create a Bot</span>
                <span className="bot-row__preview">Give it a job, like research or inbox triage</span>
              </span>
            </button>
          )}
        </div>
      </div>

      <div className="sidebar__footer">
        <div className="sidebar__fade" />
        {/* Collapsed: just the avatar, which opens the same menu (Connect apps is in it). */}
        <div className={`account${collapsed ? ' is-compact' : ''}`}>
          <button type="button" className="account__btn" onClick={() => setAccountMenu(!accountMenu)} aria-haspopup="menu" aria-expanded={accountMenu} aria-label={collapsed ? 'Account menu' : undefined} title={user?.email}>
            <UserAvatar user={user} size={36} />
            {!collapsed && (
              <>
                <span className="account__text">
                  <span className="account__name">{user?.name ?? user?.email}</span>
                  {(user?.role || user?.email) && <span className="account__sub">{user?.role || user?.email}</span>}
                </span>
                <Icon name="chev_down" size={12} opacity={0.5} className={`account__chev${accountMenu ? ' is-open' : ''}`} />
              </>
            )}
          </button>
          {accountMenu && <AccountMenu onClose={() => setAccountMenu(false)} onApps={() => setModal('apps')} onLogout={logout} />}
        </div>
        {!collapsed && (
          <button type="button" className="icon-btn icon-btn--bordered" onClick={() => setModal('apps')} aria-label="Connect apps" title="Connect apps">
            <Icon name="apps" />
          </button>
        )}
      </div>
    </aside>
  );
}

/** The account menu: who you're signed in as, quick links, theme, and log out. */
function AccountMenu({ onClose, onApps, onLogout }: { onClose: () => void; onApps: () => void; onLogout: () => void }) {
  const user = useStore((s) => s.user);
  const theme = useConfigUI((s) => s.theme);
  const setTheme = useConfigUI((s) => s.setTheme);
  const open = (section?: Parameters<ReturnType<typeof useConfigUI.getState>['openAppSettings']>[0]) => useConfigUI.getState().openAppSettings(section);
  const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
  return (
    <Menu
      placement="above"
      onClose={onClose}
      items={[
        { label: 'Edit profile', icon: 'user', onSelect: () => open('account') },
        { label: 'Settings', icon: 'settings', hint: mac ? '⌘,' : 'Ctrl+,', onSelect: () => open() },
        { label: 'Connect apps', icon: 'apps', onSelect: onApps },
        { label: 'Import from Grok Bot', icon: 'download', onSelect: () => open('import') },
        { label: 'Log out', icon: 'logout', danger: true, onSelect: onLogout, separatorBefore: true },
      ]}
    >
      <div className="account-card">
        <UserAvatar user={user} size={40} />
        <span className="account-card__text">
          <span className="account-card__name">{user?.name}{user?.nickname && user.nickname !== user.name ? <span className="account-card__nick"> · {user.nickname}</span> : null}</span>
          <span className="account-card__email">{user?.email}</span>
          {user?.role && <span className="account-card__role">{user.role}</span>}
        </span>
      </div>
      <div className="account-theme" role="radiogroup" aria-label="Theme">
        {(['light', 'dark', 'system', 'halloween'] as const).map((t) => (
          <button key={t} type="button" role="radio" aria-checked={theme === t} className={`account-theme__opt${theme === t ? ' is-active' : ''}`} onClick={() => setTheme(t)} title={t === 'halloween' ? 'Halloween' : undefined}>
            {t === 'light' ? <Icon name="sun" size={13} /> : t === 'dark' ? <Icon name="moon" size={13} /> : t === 'system' ? <Icon name="monitor" size={13} /> : <CostumeAvatar costume={HALLOWEEN_COSTUMES[0]} color="orange" size={14} />}
            <span>{t === 'light' ? 'Light' : t === 'dark' ? 'Dark' : t === 'system' ? 'Auto' : 'Spooky'}</span>
          </button>
        ))}
      </div>
      <div className="menu__sep" role="separator" />
    </Menu>
  );
}
