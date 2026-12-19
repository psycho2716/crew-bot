import { useEffect, useMemo, useRef, useState } from 'react';
import type { Bot, Task } from '@shared/types';
import { BotAvatarFor } from '../../avatar/BotAvatar';
import { configApi } from '../../lib/configApi';
import { relativeShort } from '../../lib/time';
import { useConfigUI, useVersion } from '../../configStore';
import { useStore } from '../../store';
import { Glyph } from './glyphs';
import { Menu, type MenuItem } from '../Menu';
import { Icon } from '../Icon';
import './ui';

type Filter = 'all' | 'open' | 'done';

const STATE_LABEL: Record<Task['state'], string> = { working: 'Working on it', needs_input: 'Waiting on you', failed: 'Failed', done: 'Done' };

function when(t: Task): string {
  const r = relativeShort(t.updatedAt);
  const ago = r === 'now' ? 'just now' : r === 'Yesterday' ? 'yesterday' : `${r} ago`;
  return t.state === 'done' ? `Completed ${ago}` : t.state === 'needs_input' ? `Asked ${ago}` : t.state === 'failed' ? `Failed ${ago}` : `Updated ${ago}`;
}

/** One task: open its Bot's chat, tick it off, or manage it from the ⋯ menu. */
function TaskRow({ t, bot, showBot }: { t: Task; bot?: Bot; showBot: boolean }) {
  const [menu, setMenu] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState(t.title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (renaming) requestAnimationFrame(() => input.current?.select()); }, [renaming]);

  const open = () => { if (bot) { useStore.getState().selectBot(bot.id); useConfigUI.getState().setView('chat'); } };
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    try { await fn(); } catch (e) { setError((e as Error).message || 'Something went wrong'); } finally { setBusy(false); }
  };
  // Reopening puts it back as waiting on you: your next message to the Bot picks it up.
  const toggleDone = () => run(() => configApi.updateTask(t.id, { state: t.state === 'done' ? 'needs_input' : 'done' }));
  const saveTitle = () => {
    setRenaming(false);
    const next = title.trim();
    if (next && next !== t.title) void run(() => configApi.updateTask(t.id, { title: next }));
    else setTitle(t.title);
  };
  const name = bot?.name ?? 'the Bot';
  const items: MenuItem[] = [
    ...(bot ? [{ label: `Open ${name}’s chat`, icon: 'reply' as const, onSelect: open }] : []),
    ...(bot && t.state === 'failed' ? [{ label: 'Try again', icon: 'refresh' as const, sub: `Sends the request to ${name} again`, onSelect: () => void run(async () => { await configApi.retryTask(t.id); open(); }) }] : []),
    ...(bot && t.state !== 'working' && t.state !== 'failed' ? [{ label: `Ask ${name} to continue`, icon: 'refresh' as const, sub: 'Sends a message in its chat', onSelect: () => void run(async () => { await configApi.continueTask(t.id); open(); }) }] : []),
    ...(t.state === 'working' ? [{ label: 'Stop working on it', icon: 'stop' as const, sub: `Stops ${name} and closes the task`, onSelect: () => void run(() => configApi.stopTask(t.id)) }] : []),
    t.state === 'done'
      ? { label: 'Reopen', icon: 'refresh' as const, onSelect: () => void toggleDone() }
      : { label: 'Mark as done', icon: 'check' as const, onSelect: () => void toggleDone() },
    { label: 'Rename', icon: 'edit' as const, onSelect: () => setRenaming(true) },
    { label: 'Delete task', icon: 'close' as const, danger: true, separatorBefore: true, onSelect: () => void run(() => configApi.deleteTask(t.id)) },
  ];

  return (
    <div className={`task-row is-${t.state}${busy ? ' is-busy' : ''}`}>
      <button type="button" className={`task-row__check is-${t.state}`} onClick={() => void toggleDone()} disabled={busy}
        aria-label={t.state === 'done' ? `Reopen “${t.title}”` : `Mark “${t.title}” as done`} title={t.state === 'done' ? 'Reopen' : 'Mark as done'}>
        {t.state === 'done' ? <Glyph name="check_circle" size={18} /> : <span className="task-row__ring" />}
      </button>
      <div className="task-row__main">
        {renaming ? (
          <input ref={input} className="text-input task-row__rename" value={title} maxLength={200} aria-label="Task name"
            onChange={(e) => setTitle(e.target.value)} onBlur={saveTitle}
            onKeyDown={(e) => { if (e.key === 'Enter') saveTitle(); if (e.key === 'Escape') { e.stopPropagation(); setTitle(t.title); setRenaming(false); } }} />
        ) : (
          <button type="button" className="task-row__open" onClick={open} disabled={!bot} title={bot ? `Open ${bot.name}` : undefined}>
            <span className="task-row__text">
              <span className="task-row__title">{t.title}</span>
              {t.note && <span className="task-row__note">{t.note}</span>}
              <span className="task-row__meta">
                {showBot && bot && <><BotAvatarFor bot={bot} size={14} /><span>{bot.name}</span><span aria-hidden>·</span></>}
                <span>{when(t)}</span>
              </span>
            </span>
          </button>
        )}
        {error && <span className="task-row__error">{error}</span>}
      </div>
      <span className={`task-chip is-${t.state}`}>{STATE_LABEL[t.state]}</span>
      {t.state === 'failed' && bot && (
        <button type="button" className="cfg-btn cfg-btn--secondary task-row__retry" disabled={busy} onClick={() => void run(async () => { await configApi.retryTask(t.id); open(); })}>Try again</button>
      )}
      <span className="task-row__more">
        <button type="button" className="icon-btn task-row__menu" onClick={() => setMenu((m) => !m)} aria-label={`Manage “${t.title}”`} aria-haspopup="menu" aria-expanded={menu} disabled={busy}>
          <Icon name="more" size={16} opacity={0.7} />
        </button>
        {menu && <Menu items={items} align="right" onClose={() => setMenu(false)} />}
      </span>
    </div>
  );
}

function useTasks(botId?: string): Task[] | null {
  const v = useVersion(botId ? `tasks:${botId}` : 'tasks');
  const [tasks, setTasks] = useState<Task[] | null>(null);
  useEffect(() => {
    let alive = true;
    (botId ? configApi.botTasks(botId) : configApi.tasks()).then((r) => { if (alive) setTasks(r.tasks); }).catch(() => { if (alive) setTasks([]); });
    return () => { alive = false; };
  }, [botId, v]);
  return tasks;
}

function sortTasks(list: Task[]) {
  const rank = { failed: 0, needs_input: 1, working: 2, done: 3 } as const;
  return [...list].sort((a, b) => rank[a.state] - rank[b.state] || b.updatedAt - a.updatedAt);
}

/** Full Tasks view in the main column (sidebar → Tasks). */
export function TasksView() {
  const bots = useStore((s) => s.bots);
  const tasks = useTasks();
  const [filter, setFilter] = useState<Filter>('open');
  const byId = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const counts = useMemo(() => ({ open: tasks?.filter((t) => t.state !== 'done').length ?? 0, done: tasks?.filter((t) => t.state === 'done').length ?? 0 }), [tasks]);
  const shown = useMemo(() => sortTasks((tasks ?? []).filter((t) => filter === 'all' || (filter === 'done' ? t.state === 'done' : t.state !== 'done'))), [tasks, filter]);
  const [bulkMenu, setBulkMenu] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const waiting = (tasks ?? []).filter((t) => t.state === 'needs_input');
  const finished = (tasks ?? []).filter((t) => t.state === 'done');
  const bulk = (ids: string[], action: 'done' | 'delete') => {
    setBulkError(null);
    configApi.bulkTasks(ids, action).catch((e) => setBulkError((e as Error).message));
  };
  const bulkItems: MenuItem[] = [
    { label: 'Mark all waiting as done', sub: `${waiting.length} waiting on you`, disabled: !waiting.length, onSelect: () => bulk(waiting.map((t) => t.id), 'done') },
    { label: 'Delete all finished', sub: `${finished.length} done`, danger: true, disabled: !finished.length, onSelect: () => bulk(finished.map((t) => t.id), 'delete') },
  ];

  return (
    <main className="chat tasks-view">
      <header className="tasks-view__header">
        <div className="tasks-view__title">Tasks</div>
        <div className="segmented" role="tablist" aria-label="Filter tasks">
          {([['open', `In progress${counts.open ? ` ${counts.open}` : ''}`], ['done', 'Done'], ['all', 'All']] as [Filter, string][]).map(([f, label]) => (
            <button key={f} type="button" role="tab" aria-selected={filter === f} className={filter === f ? 'is-active' : ''} onClick={() => setFilter(f)}>{label}</button>
          ))}
        </div>
        <span className="tasks-view__bulk">
          <button type="button" className="icon-btn" onClick={() => setBulkMenu((m) => !m)} aria-label="Manage all tasks" aria-haspopup="menu" aria-expanded={bulkMenu} title="Manage all tasks">
            <Icon name="more" size={18} opacity={0.75} />
          </button>
          {bulkMenu && <Menu items={bulkItems} align="right" onClose={() => setBulkMenu(false)} />}
        </span>
      </header>
      {bulkError && <div className="cfg-error tasks-view__error">{bulkError}</div>}
      <div className="tasks-view__scroll">
        <div className="tasks-view__inner">
          {tasks === null ? <div className="cfg-empty">Loading…</div> : shown.length === 0 ? (
            <div className="tasks-empty">
              <Glyph name="tasks" size={28} opacity={0.35} />
              <div className="tasks-empty__title">{filter === 'done' ? 'Nothing finished yet' : 'Nothing in progress'}</div>
              <div className="tasks-empty__sub">Give a Bot a multi-part request and every piece gets its own row here, so progress is easy to follow.</div>
            </div>
          ) : (
            <div className="task-list">{shown.map((t) => <TaskRow key={t.id} t={t} bot={byId.get(t.botId)} showBot />)}</div>
          )}
        </div>
      </div>
    </main>
  );
}

/** Sidebar entry for the Tasks view, with a count of tasks waiting on the user. */
export function TasksIsland() {
  const view = useConfigUI((s) => s.view);
  const tasks = useTasks();
  const waiting = tasks?.filter((t) => t.state === 'needs_input').length ?? 0;
  return (
    <button type="button" className={`sidebar-island${view === 'tasks' ? ' is-active' : ''}`} onClick={() => useConfigUI.getState().setView(view === 'tasks' ? 'chat' : 'tasks')} title="Tasks" aria-pressed={view === 'tasks'}>
      <span className="sidebar-island__icon"><Glyph name="tasks" size={18} /></span>
      <span className="sidebar-island__label">Tasks</span>
      {waiting > 0 && <span className="sidebar-island__count" aria-label={`${waiting} waiting on you`}>{waiting}</span>}
    </button>
  );
}

/** Tasks for one bot (details panel → Tasks tab). */
export function BotTasks({ bot }: { bot: Bot }) {
  const tasks = useTasks(bot.id);
  const sorted = useMemo(() => sortTasks(tasks ?? []), [tasks]);
  return (
    <div className="details__sections">
      <section>
        <div className="section-label section-label--row">
          <span>Tasks</span>
          <button type="button" className="link-btn link-btn--small" onClick={() => useConfigUI.getState().setView('tasks')}>See all</button>
        </div>
        {tasks === null ? <div className="panel-card"><div className="panel-empty">Loading…</div></div> : sorted.length === 0 ? (
          <div className="panel-card"><div className="panel-empty">No tasks yet. Ask {bot.name} for a few things at once and they’ll be tracked here.</div></div>
        ) : (
          <div className="panel-card task-list task-list--compact">{sorted.map((t) => <TaskRow key={t.id} t={t} bot={bot} showBot={false} />)}</div>
        )}
      </section>
    </div>
  );
}
