import { create } from 'zustand';
import { matches, NARROW, useMedia } from './lib/media';
import { notifyFor } from './lib/notify';
import { prefGet, prefSet } from './lib/prefs';
import type { Bot, ComputerState, LiveState, Routine, Row, ServerEvent, User } from '@shared/types';
import { api, type SupabaseConfig } from './lib/api';

export type ModalKind = 'create' | 'search' | 'apps' | 'group' | null;

interface Transcript { generation: number; bySeq: Record<number, Row>; loaded: boolean }

interface State {
  user: User | null;
  devLogin: boolean;
  /** Set when the server signs people in with Supabase (Google or an email code). */
  supabase: SupabaseConfig | null;
  authChecked: boolean;

  bots: Bot[];
  live: Record<string, LiveState>;
  /** Bots with a message from this browser still on its way to the server: the chat shows they're on it. */
  sending: Record<string, boolean>;
  setSending: (botId: string, on: boolean) => void;
  selectedBotId: string | null;
  transcripts: Record<string, Transcript>;
  routines: Record<string, Routine[]>;
  computer: ComputerState | null;
  /** Bumped on every `connections` event so open views can refetch. */
  connectionsVersion: number;
  sseConnected: boolean;

  detailsOpen: boolean;
  /** Details on narrow screens, where the panel slides over the chat. Not saved, so it starts closed. */
  detailsOverlay: boolean;
  sidebarCollapsed: boolean;
  /** Phones: the Bot list slides over the chat. */
  navOpen: boolean;
  modal: ModalKind;
  viewerOpen: boolean;
  /** A "Teach a task" lesson being recorded on this Bot's computer (the viewer shows the lesson bar). */
  lesson: { botId: string; name: string; when: string; startedAt: number } | null;

  checkAuth(): Promise<void>;
  loadBots(): Promise<void>;
  selectBot(id: string): void;
  /** Show or hide the details panel; on narrow screens this is the overlay, not the saved setting. */
  showDetails(open: boolean): void;
  loadRows(id: string): Promise<void>;
  loadRoutines(id: string): Promise<void>;
  loadComputer(): Promise<void>;
  upsertRows(botId: string, generation: number, rows: Row[]): void;
  handleEvent(ev: ServerEvent): void;
  setModal(m: ModalKind): void;
  set(p: Partial<State>): void;
}

const LS_SELECTED = 'selectedBot';
const LS_DETAILS = 'detailsOpen';
const LS_SIDEBAR = 'sidebarCollapsed';
const lsGet = prefGet;
const lsSet = prefSet;

export const useStore = create<State>((set, get) => ({
  user: null,
  devLogin: false,
  supabase: null,
  authChecked: false,
  bots: [],
  live: {},
  sending: {},
  setSending: (botId, on) => set((st) => {
    const { [botId]: _gone, ...rest } = st.sending;
    return { sending: on ? { ...rest, [botId]: true } : rest };
  }),
  selectedBotId: lsGet(LS_SELECTED),
  transcripts: {},
  routines: {},
  computer: null,
  connectionsVersion: 0,
  sseConnected: false,
  detailsOpen: lsGet(LS_DETAILS) !== '0',
  detailsOverlay: false,
  sidebarCollapsed: lsGet(LS_SIDEBAR) === '1',
  navOpen: !lsGet(LS_SELECTED),
  modal: null,
  viewerOpen: false,
  lesson: null,

  async checkAuth() {
    try {
      const { user, devLogin, supabase } = await api.me();
      set({ user, devLogin, supabase: supabase ?? null, authChecked: true });
    } catch {
      set({ user: null, authChecked: true });
    }
  },

  async loadBots() {
    const { bots: listed, live } = await api.bots();
    const bots = listed.filter((b) => !isHelperBot(b));
    const liveMap: Record<string, LiveState> = {};
    for (const l of live) if (!isHelperBot({ id: l.botId })) liveMap[l.botId] = l;
    const sel = get().selectedBotId;
    const selectedBotId = sel && !isHelperBot({ id: sel }) && bots.some((b) => b.id === sel) ? sel : (bots.find((b) => b.isPrimary) ?? bots[0])?.id ?? null;
    set({ bots, live: liveMap });
    if (selectedBotId !== get().selectedBotId || !get().transcripts[selectedBotId ?? '']) {
      if (selectedBotId) get().selectBot(selectedBotId);
    }
  },

  selectBot(id) {
    set({ selectedBotId: id, navOpen: false, detailsOverlay: false });
    lsSet(LS_SELECTED, id);
    const t = get().transcripts[id];
    if (!t?.loaded) get().loadRows(id).catch(console.error);
    get().loadRoutines(id).catch(console.error);
    const bot = get().bots.find((b) => b.id === id);
    if (bot?.unread) api.markRead(id).catch(() => {});
  },

  async loadRows(id) {
    const { generation, rows } = await api.rows(id);
    const bySeq: Record<number, Row> = {};
    for (const r of rows) bySeq[r.seq] = r;
    // Merge with anything that streamed in while we were fetching.
    const prev = get().transcripts[id];
    if (prev && prev.generation === generation) {
      for (const r of Object.values(prev.bySeq)) if (!bySeq[r.seq] || bySeq[r.seq].updatedSeq < r.updatedSeq) bySeq[r.seq] = r;
    }
    set((s) => ({ transcripts: { ...s.transcripts, [id]: { generation, bySeq, loaded: true } } }));
    if (import.meta.env.DEV && new URLSearchParams(location.search).has('fixtures')) {
      import('./dev/fixtures').then((m) => m.injectFixtures());
    }
  },

  async loadRoutines(id) {
    const { routines } = await api.routines(id);
    set((s) => ({ routines: { ...s.routines, [id]: routines } }));
  },

  async loadComputer() {
    const { computer } = await api.computer();
    set({ computer });
  },

  upsertRows(botId, generation, rows) {
    set((s) => {
      const prev = s.transcripts[botId];
      if (prev && generation < prev.generation) return {};
      const base: Transcript = !prev || generation > prev.generation ? { generation, bySeq: {}, loaded: prev?.loaded ?? false } : prev;
      const bySeq = { ...base.bySeq };
      for (const r of rows) {
        const cur = bySeq[r.seq];
        if (!cur || r.updatedSeq >= cur.updatedSeq) bySeq[r.seq] = r;
      }
      return { transcripts: { ...s.transcripts, [botId]: { ...base, generation, bySeq } } };
    });
  },

  handleEvent(ev) {
    const s = get();
    const helperEvent = (ev.type === 'rows' && isHelperBot({ id: ev.botId })) || (ev.type === 'live' && isHelperBot({ id: ev.state.botId }));
    if (!helperEvent && (ev.type === 'rows' || ev.type === 'live')) {
      notifyFor(ev, { selectedBotId: s.selectedBotId, botName: (id) => s.bots.find((b) => b.id === id)?.name ?? 'Your Bot', open: (id) => get().selectBot(id) });
    }
    switch (ev.type) {
      case 'hello':
      case 'ping':
        return;
      case 'rows':
        s.upsertRows(ev.botId, ev.generation, ev.rows);
        return;
      case 'cleared':
        set((st) => ({ transcripts: { ...st.transcripts, [ev.botId]: { generation: ev.generation, bySeq: {}, loaded: true } } }));
        return;
      case 'live':
        set((st) => ({ live: { ...st.live, [ev.state.botId]: ev.state } }));
        return;
      case 'roster':
        s.loadBots().catch(console.error);
        return;
      case 'bot': {
        if (isHelperBot(ev.bot)) {
          const open = s.selectedBotId === ev.bot.id;
          const next = dropHelper(s.bots, ev.bot.id, s.selectedBotId);
          set(next);
          if (open && next.selectedBotId) get().selectBot(next.selectedBotId);
          return;
        }
        const exists = s.bots.some((b) => b.id === ev.bot.id);
        // Opening a bot marks it read; keep the open bot at 0 unread.
        if (ev.bot.id === s.selectedBotId && ev.bot.unread > 0 && document.visibilityState === 'visible') api.markRead(ev.bot.id).catch(() => {});
        set((st) => ({ bots: exists ? st.bots.map((b) => (b.id === ev.bot.id ? ev.bot : b)) : [...st.bots, ev.bot] }));
        return;
      }
      case 'bot-removed': {
        const open = s.selectedBotId === ev.botId;
        const next = dropHelper(s.bots, ev.botId, s.selectedBotId);
        set(next);
        if (open && next.selectedBotId) get().selectBot(next.selectedBotId);
        return;
      }
      case 'computer':
        set({ computer: ev.state });
        return;
      case 'routines':
        if (s.routines[ev.botId] || ev.botId === s.selectedBotId) s.loadRoutines(ev.botId).catch(console.error);
        return;
      case 'tasks':
      case 'memories':
        // Picked up by configStore.ts (Tasks view, Library/Tasks tabs, bot settings).
        window.dispatchEvent(new CustomEvent('teammates:event', { detail: ev }));
        return;
      case 'connections':
        set((st) => ({ connectionsVersion: st.connectionsVersion + 1 }));
        return;
    }
  },

  setModal(modal) { set({ modal, ...(modal ? { navOpen: false } : {}) }); },

  showDetails(open) {
    if (matches(NARROW)) set({ detailsOverlay: open, ...(open ? { navOpen: false } : {}) });
    else get().set({ detailsOpen: open });
  },

  set(p) {
    if (p.detailsOpen !== undefined) lsSet(LS_DETAILS, p.detailsOpen ? '1' : '0');
    if (p.sidebarCollapsed !== undefined) lsSet(LS_SIDEBAR, p.sidebarCollapsed ? '1' : '0');
    set(p.bots ? { ...p, bots: p.bots.filter((b) => !isHelperBot(b)) } : p);
  },
}));

/** Rows for a bot, ordered by seq. */
export function sortedRows(t: Transcript | undefined): Row[] {
  if (!t) return [];
  return Object.values(t.bySeq).sort((a, b) => a.seq - b.seq);
}

export const displayName = (b: Pick<Bot, 'name' | 'label'>) => (b.label ? `${b.name} · ${b.label}` : b.name);

/** Subagents are created with a `sub_` id. They live inside the parent chat, not in the roster. */
export const isHelperBot = (b: { id: string }) => b.id.startsWith('sub_');

function dropHelper(bots: Bot[], id: string, selectedBotId: string | null) {
  const next = bots.filter((b) => b.id !== id);
  if (selectedBotId !== id) return { bots: next, selectedBotId };
  const fallback = next.find((b) => b.isPrimary)?.id ?? next[0]?.id ?? null;
  return { bots: next, selectedBotId: fallback };
}

export function useSelectedBot(): Bot | undefined {
  return useStore((s) => s.bots.find((b) => b.id === s.selectedBotId));
}

/** Whether the details panel is showing, on this screen size. */
export function useDetailsShown(): boolean {
  const narrow = useMedia(NARROW);
  return useStore((s) => (narrow ? s.detailsOverlay : s.detailsOpen));
}
