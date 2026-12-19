import type { AttachmentRef, Bot, ComputerState, LiveState, Routine, Row, Toolkit, User } from '@shared/types';

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** What a Bot share link shows before the Bot is added. */
export interface SharedBotPreview {
  name: string;
  label: string;
  description: string;
  avatarShape: string;
  avatarColor: string;
  skills: { name: string; description: string }[];
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'include',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
    throw new ApiError(res.status, msg);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

export interface TeachStatus { active: boolean; name?: string; startedAt?: number; frames?: number; notes?: number; error?: string | null }
export interface AppAccount { id: string; toolkit: string; status: string; label: string; identity: string | null; isDefault: boolean; createdAt: string }
export interface AppsResponse { apps: Toolkit[]; connected: string[]; accounts?: AppAccount[]; categories: string[]; total: number }
export interface BotAppAccounts { apps: { toolkit: string; accountId: string; own: boolean; accounts: AppAccount[] }[] }

export interface SupabaseConfig { url: string; anonKey: string }

export interface RoomMember { id: string; name: string; label: string; avatarShape: string; avatarColor: string }

export const api = {
  me: () => req<{ user: User | null; devLogin: boolean; supabase: SupabaseConfig | null }>('GET', '/auth/me'),
  /** Trade a Supabase access token for the app's session cookie. */
  supabaseSignIn: async (accessToken: string) => {
    const res = await fetch('/api/auth/supabase', { method: 'POST', credentials: 'include', headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) throw new ApiError(res.status, ((await res.json().catch(() => ({}))) as { error?: string }).error ?? res.statusText);
  },
  devLogin: (email: string, name?: string) => req<{ ok: true }>('POST', '/auth/dev', { email, name }),
  logout: () => req<{ ok: true }>('POST', '/auth/logout'),

  bots: () => req<{ bots: Bot[]; live: LiveState[] }>('GET', '/bots'),
  createBot: (b: Pick<Bot, 'name' | 'avatarShape' | 'avatarColor' | 'mode'>) => req<{ bot: Bot }>('POST', '/bots', b),
  markRead: (id: string) => req<{ ok: true }>('POST', `/bots/${id}/read`),
  rows: (id: string) => req<{ generation: number; rows: Row[] }>('GET', `/bots/${id}/rows`),
  /** Start a temporary chat with a Bot for the desktop's Call Crewbot bar (one per opening of the bar). */
  summonChat: (botId: string) => req<{ id: string }>('POST', '/summon/chats', { botId }),
  /** End a temporary chat: the server keeps what it learned on the Bot and deletes it. Survives the page closing. */
  endSummonChat: (id: string) => fetch(`/api/summon/chats/${encodeURIComponent(id)}`, { method: 'DELETE', credentials: 'include', keepalive: true }).then(() => undefined, () => undefined),
  /** A message from the desktop's summon bar, with the app and window the user was in. */
  summon: (id: string, text: string, summoned: { app?: string; title?: string }, voiceCheck?: string) =>
    req<{ row: Row }>('POST', `/bots/${id}/messages`, { text, summoned, ...(voiceCheck ? { voiceCheck } : {}) }),
  deleteMessage: (id: string, seq: number) => req<{ row: Row }>('DELETE', `/bots/${id}/messages/${seq}`),
  react: (id: string, seq: number, emoji: string) => req<{ row: Row }>('POST', `/bots/${id}/messages/${seq}/reactions`, { emoji }),
  send: (id: string, text: string, attachments?: string[], replyTo?: number, showPrivate?: boolean, voiceCheck?: string) => req<{ row: Row }>('POST', `/bots/${id}/messages`, { text, ...(attachments?.length ? { attachments } : {}), ...(replyTo ? { replyTo } : {}), ...(showPrivate ? { showPrivate } : {}), ...(voiceCheck ? { voiceCheck } : {}) }),
  /** Upload one file for the next message; resolves with its reference. */
  uploadAttachment: async (botId: string, file: File, signal?: AbortSignal): Promise<AttachmentRef> => {
    const form = new FormData();
    form.append('file', file, file.name);
    const res = await fetch(`/api/bots/${botId}/attachments`, { method: 'POST', credentials: 'include', body: form, signal });
    if (!res.ok) {
      let msg = res.status === 413 ? `${file.name} is too big` : res.statusText;
      try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
      throw new ApiError(res.status, msg);
    }
    return ((await res.json()) as { attachment: AttachmentRef }).attachment;
  },
  removeAttachment: (id: string) => req<{ ok: true }>('DELETE', `/attachments/${id}`),
  teachStatus: (botId: string) => req<TeachStatus>('GET', `/bots/${botId}/teach`),
  teachStart: (botId: string, name: string, when?: string) => req<TeachStatus>('POST', `/bots/${botId}/teach/start`, { name, when }),
  teachNote: (botId: string, text: string) => req<TeachStatus>('POST', `/bots/${botId}/teach/note`, { text }),
  teachFinish: (botId: string, when?: string) => req<{ frames: number; notes: number }>('POST', `/bots/${botId}/teach/finish`, { when }),
  teachCancel: (botId: string) => req<TeachStatus>('POST', `/bots/${botId}/teach/cancel`),
  interrupt: (id: string) => req<{ ok: true }>('POST', `/bots/${id}/interrupt`),
  fresh: (id: string) => req<{ ok: true }>('POST', `/bots/${id}/fresh`),
  shareLink: (id: string) => req<{ url: string | null }>('GET', `/bots/${id}/share`),
  shareBot: (id: string) => req<{ url: string }>('POST', `/bots/${id}/share`),
  unshareBot: (id: string) => req<{ ok: true }>('DELETE', `/bots/${id}/share`),
  sharedBot: (token: string) => req<{ bot: SharedBotPreview }>('GET', `/shared-bots/${encodeURIComponent(token)}`),
  addSharedBot: (token: string) => req<{ botId: string }>('POST', `/shared-bots/${encodeURIComponent(token)}/add`),

  approve: (approvalId: string, decision: 'allow' | 'always' | 'deny') => req<{ ok: true }>('POST', `/approvals/${approvalId}`, { decision }),
  answer: (id: string, seq: number, answer: string) => req<{ ok: true }>('POST', `/bots/${id}/cards/${seq}/answer`, { answer }),
  dismiss: (id: string, seq: number) => req<{ ok: true }>('POST', `/bots/${id}/cards/${seq}/dismiss`),
  /** Keys typed into a key card: sent once, straight to the encrypted vault. */
  saveSecretCard: (id: string, seq: number, values: Record<string, string>, shared: boolean) => req<{ ok: true }>('POST', `/bots/${id}/cards/${seq}/secret`, { values, shared }),

  routines: (id: string) => req<{ routines: Routine[] }>('GET', `/bots/${id}/routines`),
  setRoutine: (rid: string, enabled: boolean) => req<{ routine: Routine }>('PATCH', `/routines/${rid}`, { enabled }),

  computer: () => req<{ computer: ComputerState }>('GET', '/computer'),
  ensureComputer: () => req<{ computer: ComputerState }>('POST', '/computer/ensure'),

  apps: (search = '', category = '') => req<AppsResponse>('GET', `/apps?search=${encodeURIComponent(search)}&category=${encodeURIComponent(category)}`),
  connect: (slug: string, botId?: string, seq?: number, label?: string) => req<{ redirectUrl: string }>('POST', `/apps/${slug}/connect`, { botId, seq, label }),
  updateAccount: (id: string, patch: { label?: string; isDefault?: boolean }) => req<{ ok: true }>('PATCH', `/apps/accounts/${encodeURIComponent(id)}`, patch),
  removeAccount: (id: string) => req<{ ok: true }>('DELETE', `/apps/accounts/${encodeURIComponent(id)}`),
  botAppAccounts: (botId: string) => req<BotAppAccounts>('GET', `/bots/${botId}/app-accounts`),
  setBotAppAccount: (botId: string, toolkit: string, accountId: string | null) => req<{ ok: true }>('PUT', `/bots/${botId}/app-accounts`, { toolkit, accountId }),
  disconnect: (slug: string) => req<{ ok: true }>('DELETE', `/apps/${slug}`),

  roomMembers: (id: string) => req<{ members: RoomMember[] }>('GET', `/rooms/${id}/members`),
  setRoomMembers: (id: string, botIds: string[]) => req<{ ok: true; members: string[] }>('PUT', `/rooms/${id}/members`, { botIds }),
  createRoom: (name: string, botIds: string[], department?: string | null) => req<{ id: string }>('POST', '/rooms', { name, botIds, ...(department !== undefined ? { department } : {}) }),
  renameDepartment: (from: string, to: string | null) => req<{ ok: true }>('POST', '/departments/rename', { from, to }),
};

let connectPopup: Window | null = null;

/** Open a Composio redirect in a centered popup. */
export function openPopup(url: string) {
  const w = 520, h = 680;
  const left = window.screenX + (window.outerWidth - w) / 2;
  const top = window.screenY + (window.outerHeight - h) / 2;
  connectPopup = window.open(url, 'teammates-connect', `width=${w},height=${h},left=${left},top=${top}`);
  return connectPopup;
}

/** True for the "app connected" message posted by our OAuth callback page (from our popup or our own origin). */
export function isConnectedMessage(e: MessageEvent): boolean {
  if ((e.data as { type?: string } | null)?.type !== 'teammates-connected') return false;
  return e.origin === window.location.origin || (connectPopup !== null && e.source === connectPopup);
}
