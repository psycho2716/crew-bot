import { memo, useCallback, useEffect, useState, type DragEvent } from 'react';
import { useConfigUI } from '../configStore';
import { TasksIsland } from './config/TasksView';
import type { Bot } from '@shared/types';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { displayName, isHelperBot, useStore } from '../store';
import { api } from '../lib/api';
import { CostumeAvatar, HALLOWEEN_COSTUMES } from '../avatar/CostumeAvatar';
import { Icon } from './Icon';
import { Menu } from './Menu';
import { UserAvatar } from './UserAvatar';
import { PHONE, useMedia } from '../lib/media';
import { DepartmentNameModal, DepartmentSection, departmentMenuItems, groupByDepartment, moveToDepartment, renameDepartmentLocally, useFoldedDepartments } from './Departments';

/** Drag and drop in the Bot list: what is being dragged, and the two drop targets that aren't departments. */
const DRAG_TYPE = 'application/x-crewbot-bot';
const NO_DEPT = '\u0000none';
const NEW_DEPT = '\u0000new';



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
  const roster = useStore((s) => s.bots);
  const leaked = roster.some(isHelperBot) || isHelperBot({ id: useStore((s) => s.selectedBotId) ?? '' });
  const bots = leaked ? roster.filter((b) => !isHelperBot(b)) : roster;
  // Helpers already in memory (from before this filter) leave the roster, and the open chat with them.
  useEffect(() => {
    if (!leaked) return;
    const st = useStore.getState();
    const next = st.bots.filter((b) => !isHelperBot(b));
    const openHelper = !!st.selectedBotId && isHelperBot({ id: st.selectedBotId });
    const selectedBotId = openHelper ? (next.find((b) => b.isPrimary)?.id ?? next[0]?.id ?? null) : st.selectedBotId;
    useStore.setState({ bots: next, selectedBotId });
    if (openHelper && selectedBotId) st.selectBot(selectedBotId);
  }, [leaked]);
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
  const { loose, departments } = groupByDepartment(others);
  const deptNames = departments.map((d) => d.name);
  const { folded, toggle: toggleFold, rename: renameFold } = useFoldedDepartments();
  const [rowMenu, setRowMenu] = useState<string | null>(null);
  const [newDeptFor, setNewDeptFor] = useState<Bot | null>(null);
  const needsLook = (b: Bot) => !!live[b.id]?.isRunning || !!live[b.id]?.awaiting || b.unread > 0;

  // Drag a Bot (or group chat) onto a department to move it there, onto the top list to take it out,
  // or onto "New department" to start one. The ⋯ menu does the same without a mouse.
  const [dragId, setDragId] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const dragging = dragId ? others.find((b) => b.id === dragId) ?? null : null;
  const endDrag = () => { setDragId(null); setOver(null); };
  const dragProps = (b: Bot) => (collapsed ? {} : {
    draggable: true,
    onDragStart: (e: DragEvent<HTMLElement>) => {
      e.dataTransfer.setData(DRAG_TYPE, b.id);
      e.dataTransfer.setData('text/plain', displayName(b));
      e.dataTransfer.effectAllowed = 'move';
      setRowMenu(null);
      setDragId(b.id);
    },
    onDragEnd: endDrag,
  });
  const dropProps = (target: string) => ({
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if (!dragId) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (over !== target) setOver(target);
    },
    onDragLeave: (e: DragEvent<HTMLElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver((o) => (o === target ? null : o));
    },
    onDrop: (e: DragEvent<HTMLElement>) => {
      e.preventDefault();
      const id = e.dataTransfer.getData(DRAG_TYPE) || dragId;
      endDrag();
      const b = others.find((x) => x.id === id);
      if (!b) return;
      if (target === NEW_DEPT) { setNewDeptFor(b); return; }
      const dept = target === NO_DEPT ? null : target;
      if ((b.department ?? null) !== dept) void moveToDepartment(b, dept);
    },
  });

  const row = (b: Bot) =>
    collapsed ? (
      <button key={b.id} type="button" className={`bot-rail-item${selectedBotId === b.id ? ' is-selected' : ''}`} onClick={() => selectBot(b.id)} title={displayName(b)}>
        <BotAvatarFor bot={b} size={36} />
      </button>
    ) : (
      <div key={b.id} className={`bot-row-wrap${dragId === b.id ? ' is-dragging' : ''}`} onContextMenu={(e) => { e.preventDefault(); setRowMenu(b.id); }} {...dragProps(b)}>
        <BotRow bot={b} selected={selectedBotId === b.id} running={!!live[b.id]?.isRunning} awaiting={live[b.id]?.awaiting?.reason ?? null} onSelect={selectBot} />
        <button type="button" className="bot-row__more" onClick={() => setRowMenu(rowMenu === b.id ? null : b.id)} aria-haspopup="menu" aria-expanded={rowMenu === b.id} aria-label={`${displayName(b)} options`} title="Move to a department">
          <Icon name="more" size={14} opacity={0.6} />
        </button>
        {rowMenu === b.id && <Menu align="right" onClose={() => setRowMenu(null)} items={departmentMenuItems(b, deptNames, () => setNewDeptFor(b))} />}
      </div>
    );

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
          <div className={`bot-list__loose${over === NO_DEPT ? ' is-drop' : ''}`} {...(collapsed ? {} : dropProps(NO_DEPT))}>
            {loose.map(row)}
            {dragging?.department && <div className="dept-dropzone is-out">Drop here to take {displayName(dragging)} out of {dragging.department}</div>}
          </div>
          {departments.map((d) => {
            const isFolded = folded.includes(d.name);
            if (collapsed) {
              // The narrow rail: a divider per department; a folded one keeps only what's open.
              const shown = isFolded ? d.items.filter((b) => b.id === selectedBotId) : d.items;
              return <div key={d.name} className="dept-rail" title={d.name}><span className="dept-rail__line" />{shown.map(row)}</div>;
            }
            return (
              <DepartmentSection key={d.name} name={d.name} items={d.items} folded={isFolded} onToggle={() => toggleFold(d.name)}
                attention={d.items.some(needsLook)} renderRow={row} allNames={deptNames} onSelect={selectBot} openId={selectedBotId}
                dropProps={dropProps(d.name)} isDropTarget={over === d.name && dragging?.department !== d.name}
                onRenamed={(from, to) => { renameDepartmentLocally(from, to); renameFold(from, to); }} />
            );
          })}
          {dragging && (
            <div className={`dept-dropzone is-new${over === NEW_DEPT ? ' is-drop' : ''}`} {...dropProps(NEW_DEPT)}>
              <Icon name="plus" size={12} opacity={0.7} /> Drop here for a new department
            </div>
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
      {newDeptFor && (
        <DepartmentNameModal title={`New department for ${displayName(newDeptFor)}`} taken={deptNames} onClose={() => setNewDeptFor(null)}
          onSave={(name) => moveToDepartment(newDeptFor, name)} />
      )}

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
