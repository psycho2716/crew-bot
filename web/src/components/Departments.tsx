import { useCallback, useState, type ReactNode, type HTMLAttributes } from 'react';
import type { Bot } from '@shared/types';
import { api } from '../lib/api';
import { configApi } from '../lib/configApi';
import { useStore } from '../store';
import { Icon } from './Icon';
import { DepartmentMark } from '../avatar/DepartmentMark';
import { Menu, type MenuItem } from './Menu';
import { Modal } from './modals/Modal';

/**
 * Departments group Bots, and the group chats where they work together, under a heading in the sidebar.
 * A department is just a name on each member (bots.department); it exists while something is in it.
 * Which departments are folded is remembered on this device.
 */

const FOLDED_KEY = 'crewbot.foldedDepartments';

function readFolded(): string[] {
  try { const v = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; } catch { return []; }
}

export function useFoldedDepartments() {
  const [folded, setFolded] = useState<string[]>(readFolded);
  const save = (next: string[]) => { setFolded(next); try { localStorage.setItem(FOLDED_KEY, JSON.stringify(next)); } catch { /* private mode */ } };
  const toggle = useCallback((name: string) => {
    const cur = readFolded();
    save(cur.includes(name) ? cur.filter((n) => n !== name) : [...cur, name]);
  }, []);
  const rename = useCallback((from: string, to: string | null) => {
    const cur = readFolded();
    if (!cur.includes(from)) return;
    save([...cur.filter((n) => n !== from), ...(to ? [to] : [])]);
  }, []);
  return { folded, toggle, rename };
}

/** Sidebar order: ungrouped first (newest activity first), then departments A–Z, group chats first inside each. */
export function groupByDepartment(bots: Bot[]): { loose: Bot[]; departments: { name: string; items: Bot[] }[] } {
  const byActivity = (a: Bot, b: Bot) => b.lastActivityAt - a.lastActivityAt;
  const loose = bots.filter((b) => !b.department).sort(byActivity);
  const map = new Map<string, Bot[]>();
  for (const b of bots) if (b.department) map.set(b.department, [...(map.get(b.department) ?? []), b]);
  const departments = [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
    .map(([name, items]) => ({ name, items: items.sort((a, b) => (a.kind === 'room') === (b.kind === 'room') ? byActivity(a, b) : a.kind === 'room' ? -1 : 1) }));
  return { loose, departments };
}

/** Put a Bot or group chat in a department (null: take it out). Shows at once; the server confirms. */
export async function moveToDepartment(bot: Bot, department: string | null) {
  const prev = bot.department;
  useStore.setState((s) => ({ bots: s.bots.map((b) => (b.id === bot.id ? { ...b, department } : b)) }));
  try { await configApi.updateBot(bot.id, { department }); } catch {
    useStore.setState((s) => ({ bots: s.bots.map((b) => (b.id === bot.id ? { ...b, department: prev } : b)) }));
  }
}

/** Rename (or ungroup, to: null) a department in the roster at once; the server call follows. */
export function renameDepartmentLocally(from: string, to: string | null) {
  useStore.setState((s) => ({ bots: s.bots.map((b) => (b.department === from ? { ...b, department: to } : b)) }));
}

/** The "Move to department" choices for one row's menu. */
export function departmentMenuItems(bot: Bot, names: string[], onNew: () => void): MenuItem[] {
  const items: MenuItem[] = names.filter((n) => n !== bot.department).map((n) => ({
    label: `Move to ${n}`, icon: 'arrow_down' as const, onSelect: () => { void moveToDepartment(bot, n); },
  }));
  items.push({ label: 'New department…', icon: 'plus', onSelect: onNew });
  if (bot.department) items.push({ label: `Remove from ${bot.department}`, icon: 'close', onSelect: () => { void moveToDepartment(bot, null); }, separatorBefore: true });
  return items;
}

/** Ask for a department name (new, or a rename). */
export function DepartmentNameModal({ title, initial, taken, onSave, onClose }: { title: string; initial?: string; taken: string[]; onSave: (name: string) => void | Promise<void>; onClose: () => void }) {
  const [name, setName] = useState(initial ?? '');
  const [busy, setBusy] = useState(false);
  const clean = name.replace(/\s+/g, ' ').trim();
  const clash = clean && clean !== initial && taken.some((t) => t.toLowerCase() === clean.toLowerCase());
  const ok = !!clean && clean.length <= 40 && !clash && clean !== initial;
  const submit = async () => {
    if (!ok || busy) return;
    setBusy(true);
    try { await onSave(clean); onClose(); } finally { setBusy(false); }
  };
  return (
    <Modal onClose={onClose} className="dept-modal" label={title}>
      <div className="modal__header">
        <div className="modal__title">{title}</div>
        <button type="button" className="modal__close" onClick={onClose} aria-label="Close"><Icon name="close" size={14} opacity={0.68} /></button>
      </div>
      <form className="dept-modal__body" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <input className="text-input" data-autofocus value={name} maxLength={40} placeholder="e.g. Academic Reports" onChange={(e) => setName(e.target.value)} aria-label="Department name" />
        {clash && <div className="dept-modal__hint">There's already a department with that name.</div>}
        <div className="dept-modal__actions">
          <button type="button" className="btn btn--secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn" disabled={!ok || busy}>Save</button>
        </div>
      </form>
    </Modal>
  );
}

/** A department heading with its rows. Folded, it shows a dot when something inside needs a look. */
export function DepartmentSection({ name, items, folded, onToggle, attention, renderRow, allNames, onSelect, onRenamed, openId, dropProps, isDropTarget }: {
  name: string;
  items: Bot[];
  folded: boolean;
  onToggle: () => void;
  attention: boolean;
  renderRow: (b: Bot) => ReactNode;
  allNames: string[];
  onSelect: (id: string) => void;
  onRenamed: (from: string, to: string | null) => void;
  /** The open chat: still shown when the department is folded. */
  openId?: string | null;
  /** Drag and drop: drop a Bot here to move it into this department. */
  dropProps?: HTMLAttributes<HTMLElement>;
  isDropTarget?: boolean;
}) {
  const [menu, setMenu] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const bots = items.filter((b) => b.kind !== 'room');
  const startGroup = async () => {
    const { id } = await api.createRoom(`${name} team`, bots.map((b) => b.id), name);
    onSelect(id);
  };
  const ungroup = async () => { onRenamed(name, null); await api.renameDepartment(name, null); };
  const menuItems: MenuItem[] = [
    ...(bots.length >= 2 ? [{ label: 'New group chat', sub: `With all ${bots.length} Bots in ${name}`, icon: 'chat_filled' as const, onSelect: () => { void startGroup(); } }] : []),
    { label: 'Rename department', icon: 'edit', onSelect: () => setRenaming(true) },
    { label: 'Ungroup', sub: 'Keeps the Bots and chats, removes the heading', icon: 'close', danger: true, separatorBefore: true, onSelect: () => { void ungroup(); } },
  ];
  return (
    <section className={`dept${folded ? ' is-folded' : ''}${isDropTarget ? ' is-drop' : ''}`} aria-label={name} {...dropProps}>
      <div className="dept__head">
        <button type="button" className="dept__toggle" onClick={onToggle} aria-expanded={!folded}>
          <Icon name={folded ? 'chev_right' : 'chev_down'} size={12} opacity={0.6} />
          <DepartmentMark size={14} />
          <span className="dept__name">{name}</span>
          <span className="dept__count">{items.length}</span>
          {folded && attention && <span className="dept__dot" aria-label="Activity inside" />}
        </button>
        <span className="dept__more-anchor">
          <button type="button" className="dept__more" onClick={() => setMenu(!menu)} aria-haspopup="menu" aria-expanded={menu} aria-label={`${name} options`} title="Department options">
            <Icon name="more" size={14} opacity={0.6} />
          </button>
          {menu && <Menu align="right" onClose={() => setMenu(false)} items={menuItems} />}
        </span>
      </div>
      {(() => { const rows = folded ? items.filter((b) => b.id === openId) : items; return rows.length > 0 && <div className="dept__rows">{rows.map(renderRow)}</div>; })()}
      {renaming && (
        <DepartmentNameModal title="Rename department" initial={name} taken={allNames} onClose={() => setRenaming(false)}
          onSave={async (to) => { onRenamed(name, to); await api.renameDepartment(name, to); }} />
      )}
    </section>
  );
}
