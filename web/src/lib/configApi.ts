import type { AppPermission, Bot, ComputerState, LibraryFile, Memory, Routine, Skill, Task, Toolkit, User } from '@shared/types';
import { ApiError } from './api';
import type { ImportBot, ImportResult, SetupItem } from '@shared/importer';
import type { SecretInfo } from '@shared/vault';
import type { SiteLogin, LoginInput } from '@shared/logins';
import type { McpServerInfo, McpServerInput } from '@shared/mcp';
import type { UsageRow } from '@shared/usage';
import type { TelegramState } from '@shared/telegram';
export type { TelegramState };
export type { UsageRow };
export type { ImportBot, ImportResult, SetupItem, SecretInfo, SiteLogin, LoginInput };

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
  return res.json() as Promise<T>;
}

export interface BotSettingsBundle {
  memories: Memory[];
  skills: Skill[];
  routines: Routine[];
  tasks: Task[];
  memory: { lastConsolidatedAt: number | null; historyChars: number; compactAtChars: number; lastCompaction: { method: string; created_at: number } | null };
}

export interface LibraryListing { status: 'ok' | 'asleep' | 'error'; path: string; files: LibraryFile[]; error?: string }

export interface ComputerDetails {
  computer: ComputerState;
  screens: { botId: string; screenId: string; lastUsedAt: number }[];
  hibernation: { idleMinutes: number; viewers: number; dryRun: boolean };
}

export type BotPatch = Partial<Pick<Bot, 'name' | 'label' | 'description' | 'instructions' | 'avatarShape' | 'avatarColor' | 'effort' | 'mode' | 'model' | 'voiceEngine' | 'geminiVoice' | 'multitask' | 'department'>>;

export type ApiStyle = 'responses' | 'chat';

export interface ProviderPreset { id: string; name: string; baseURL: string; api: ApiStyle; model: string; keyUrl?: string; keyOptional?: boolean }

export interface ProviderSettings { preset: string; baseURL: string; api: ApiStyle; model: string; vision: boolean }

export interface ProviderState {
  presets: ProviderPreset[];
  current: (ProviderSettings & { hasKey: boolean; keyHint: string; updatedAt: number }) | null;
  serverDefault: { name: string; model: string } | null;
}

/** `apiKey` left out means "keep the saved key". */
export type ProviderDraft = ProviderSettings & { apiKey?: string };

/** What each model can read (text, image, audio, video, file). A model not listed reads text only. */
export type InputMap = Record<string, string[]>;

export interface GeminiState { configured: boolean; source: 'account' | 'server' | null; keyHint: string; model: string; verifiedAt: number | null; models: string[]; voices: string[] }

export interface BackendState {
  backend: 'orgo' | 'docker';
  orgo: { available: boolean };
  /** via: 'desktop' = Docker on the user's PC through the Crewbot desktop app; 'server' = the server's own Docker. */
  docker: { ok: boolean; version?: string; error?: string; image: boolean; imageName: string; via?: 'desktop' | 'server'; device?: string };
}

export type AutoTier = 'fast' | 'standard' | 'powerful';
export interface AutoModels {
  /** What the user set ('' = not set). */
  chosen: { fast: string; powerful: string; standard: string; freeOnly: boolean; freeList: string[] | null };
  /** Guesses from the provider's model list ('' = none found). */
  guessed: { fast: string; powerful: string; standard?: string };
  /** The model each tier uses now ('' when free models only finds none). */
  models: Record<AutoTier, string>;
  /** Free chat models Auto may use with free models only; `detected` says why each found one is free. */
  free: { models: string[]; detected: Record<string, string>; listed: boolean; custom: boolean };
  last: { tier: AutoTier; reason: string; model: string; at: number } | null;
  /** Set when free models only is on and no model is free. */
  error?: string;
}

/** Model id -> why it's free. */
export type FreeMap = Record<string, string>;

/** A provider next to the main one. Its models are written "slug::model" in model choices. */
export interface ExtraProvider { id: string; name: string; slug: string; preset: string; baseURL: string; api: ApiStyle; vision: boolean; enabled: boolean; hasKey: boolean; keyHint: string; updatedAt: number }
/** `apiKey` left out keeps the saved key (only while the base URL is unchanged). */
export interface SpendLimits { enforced: boolean; dailyUsd: number | null; monthlyUsd: number | null; perTurnUsd: number | null }
export interface SpendNow { last24h: number; thisMonth: number; reserved: number }
export interface OwnPrice { model: string; inputPerM: number; outputPerM: number }
export interface ExtraProviderDraft { name: string; preset: string; baseURL: string; api: ApiStyle; vision: boolean; enabled?: boolean; apiKey?: string }

export const configApi = {
  gemini: () => req<GeminiState>('GET', '/gemini'),
  saveGemini: (p: { apiKey?: string; model?: string }) => req<GeminiState>('PUT', '/gemini', p),
  removeGemini: () => req<GeminiState>('DELETE', '/gemini'),
  telegram: () => req<TelegramState>('GET', '/telegram'),
  connectTelegram: (token: string) => req<TelegramState>('PUT', '/telegram', { token }),
  newTelegramLink: () => req<TelegramState>('POST', '/telegram/link'),
  disconnectTelegram: () => req<TelegramState>('DELETE', '/telegram'),
  computerBackend: () => req<BackendState>('GET', '/computer/backend'),
  setComputerBackend: (backend: 'orgo' | 'docker') => req<{ computer: ComputerState }>('PUT', '/computer/backend', { backend }),
  aiProvider: () => req<ProviderState>('GET', '/ai-provider'),
  saveAiProvider: (p: ProviderDraft) => req<{ current: ProviderState['current'] }>('PUT', '/ai-provider', p),
  resetAiProvider: () => req<{ current: null }>('DELETE', '/ai-provider'),
  testAiProvider: (p: ProviderDraft) => req<{ ok: boolean; ms?: number; reply?: string; error?: string }>('POST', '/ai-provider/test', p),
  autoModels: (botId?: string) => req<AutoModels>('GET', `/ai-provider/auto${botId ? `?botId=${encodeURIComponent(botId)}` : ''}`),
  setAutoModels: (r: { fast?: string; powerful?: string; standard?: string; freeOnly?: boolean; freeList?: string[] | null }) => req<{ ok: boolean }>('PUT', '/ai-provider/auto', r),
  currentModels: (refresh = false) => req<{ provider: string | null; defaultModel: string | null; models: string[]; free?: FreeMap; inputs?: InputMap; providers?: { slug: string; name: string; count: number; error?: string }[]; error?: string }>('GET', `/ai-provider/current-models${refresh ? '?refresh=1' : ''}`),
  extraProviders: () => req<{ providers: ExtraProvider[] }>('GET', '/ai-provider/extra'),
  addExtraProvider: (p: ExtraProviderDraft) => req<{ provider: ExtraProvider }>('POST', '/ai-provider/extra', p),
  updateExtraProvider: (id: string, p: Partial<ExtraProviderDraft>) => req<{ provider: ExtraProvider }>('PATCH', `/ai-provider/extra/${encodeURIComponent(id)}`, p),
  makeDefaultProvider: (id: string, model: string) => req<{ ok: boolean }>('POST', `/ai-provider/extra/${encodeURIComponent(id)}/default`, { model }),
  deleteExtraProvider: (id: string) => req<{ ok: boolean }>('DELETE', `/ai-provider/extra/${encodeURIComponent(id)}`),
  testExtraProvider: (p: ExtraProviderDraft & { id?: string }) => req<{ ok: boolean; ms?: number; models?: number; free?: number; error?: string }>('POST', '/ai-provider/extra/test', p),
  budget: () => req<{ limits: SpendLimits; spend: SpendNow; prices: OwnPrice[] }>('GET', '/ai-provider/budget'),
  setBudget: (l: SpendLimits) => req<{ limits: SpendLimits; spend: SpendNow }>('PUT', '/ai-provider/budget', l),
  setModelPrice: (model: string, inputPerM: number | null, outputPerM?: number | null) => req<{ prices: OwnPrice[] }>('PUT', '/ai-provider/budget/price', { model, inputPerM, outputPerM }),
  aiModels: (p: ProviderDraft) => req<{ models: string[]; free?: FreeMap; inputs?: InputMap; error?: string }>('POST', '/ai-provider/models', p),

  settings: (botId: string) => req<BotSettingsBundle>('GET', `/bots/${botId}/settings`),
  updateBot: (botId: string, p: BotPatch) => req<{ bot: Bot }>('PATCH', `/bots/${botId}`, p),
  deleteBot: (botId: string) => req<{ ok: true }>('DELETE', `/bots/${botId}`),
  makePrimary: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/primary`),
  fresh: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/fresh`),

  deleteMemory: (id: string) => req<{ ok: true }>('DELETE', `/memories/${id}`),

  createSkill: (botId: string, s: Pick<Skill, 'name' | 'description' | 'body'>) => req<{ skill: Skill }>('POST', `/bots/${botId}/skills`, s),
  updateSkill: (id: string, s: Partial<Pick<Skill, 'name' | 'description' | 'body'>>) => req<{ skill: Skill }>('PATCH', `/skills/${id}`, s),
  deleteSkill: (id: string) => req<{ ok: true }>('DELETE', `/skills/${id}`),

  setRoutine: (id: string, enabled: boolean) => req<{ routine: Routine }>('PATCH', `/routines/${id}`, { enabled }),
  runRoutine: (id: string) => req<{ ok: true }>('POST', `/routines/${id}/run`),
  deleteRoutine: (id: string) => req<{ ok: true }>('DELETE', `/routines/${id}`),

  tasks: () => req<{ tasks: Task[] }>('GET', '/tasks'),
  botTasks: (botId: string) => req<{ tasks: Task[] }>('GET', `/bots/${botId}/tasks`),
  updateTask: (id: string, p: { title?: string; state?: Task['state'] }) => req<{ ok: true }>('PATCH', `/tasks/${id}`, p),
  deleteTask: (id: string) => req<{ ok: true }>('DELETE', `/tasks/${id}`),
  continueTask: (id: string, text?: string) => req<{ ok: true }>('POST', `/tasks/${id}/continue`, { text }),
  stopTask: (id: string) => req<{ ok: true }>('POST', `/tasks/${id}/stop`),
  retryTask: (id: string) => req<{ ok: true }>('POST', `/tasks/${id}/retry`),
  bulkTasks: (ids: string[], action: 'done' | 'delete') => req<{ ok: true }>('POST', '/tasks/bulk', { ids, action }),

  files: (botId: string, path = '', wake = false) => req<LibraryListing>('GET', `/bots/${botId}/files?path=${encodeURIComponent(path)}${wake ? '&wake=1' : ''}`),
  downloadFile: (botId: string, path: string) => req<{ url: string }>('POST', `/bots/${botId}/files/download`, { path }),

  computerDetails: () => req<ComputerDetails>('GET', '/computer/details'),
  wake: () => req<{ computer: ComputerState }>('POST', '/computer/ensure'),
  sleep: () => req<{ computer: ComputerState }>('POST', '/computer/suspend'),
  resetScreen: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/screen/reset`),

  policies: () => req<{ policies: { tool: string; mode: string }[] }>('GET', '/policies'),
  deletePolicy: (tool: string) => req<{ ok: true }>('DELETE', `/policies/${encodeURIComponent(tool)}`),

  connectedApps: () => req<{ connectedApps?: Toolkit[]; connected: string[] }>('GET', '/apps?limit=1'),
  setAppPermission: (slug: string, permission: AppPermission) => req<{ ok: true; slug: string; permission: AppPermission }>('PUT', `/apps/${encodeURIComponent(slug)}/permission`, { permission }),
  logout: () => req<{ ok: true }>('POST', '/auth/logout'),
  // Import from Grok Bot
  grokPrompt: () => req<{ prompt: string; format: string }>('GET', '/import/grok/prompt'),
  parseGrok: (text: string) => req<{ bots: ImportBot[]; errors: string[] }>('POST', '/import/grok/parse', { text }),
  commitGrok: (bots: ImportBot[], enableRoutines: boolean) => req<{ imported: ImportResult[] }>('POST', '/import/grok/commit', { bots, enableRoutines }),
  setup: (botId?: string) => req<{ items: SetupItem[]; secrets: SecretInfo[] }>('GET', `/import/setup${botId ? `?botId=${encodeURIComponent(botId)}` : ''}`),
  setupAction: (id: string, action: 'done' | 'skip' | 'reopen' | 'ask_bot') => req<{ items: SetupItem[] }>('POST', `/import/setup/${id}`, { action }),
  secrets: (botId?: string) => req<{ secrets: SecretInfo[] }>('GET', `/import/secrets${botId ? `?botId=${encodeURIComponent(botId)}` : ''}`),
  saveSecret: (s: { botId: string | null; name: string; value: string; service?: string; note?: string; setupId?: string }) => req<{ secret: SecretInfo }>('POST', '/import/secrets', s),
  deleteSecret: (id: string) => req<{ ok: true }>('DELETE', `/import/secrets/${id}`),
  logins: () => req<{ logins: SiteLogin[] }>('GET', '/logins'),
  createLogin: (l: LoginInput) => req<{ login: SiteLogin }>('POST', '/logins', l),
  updateLogin: (id: string, l: LoginInput) => req<{ login: SiteLogin }>('PATCH', `/logins/${id}`, l),
  deleteLogin: (id: string) => req<{ ok: boolean }>('DELETE', `/logins/${id}`),
  mcpServers: () => req<{ servers: McpServerInfo[] }>('GET', '/mcp-servers'),
  createMcpServer: (s: McpServerInput) => req<{ server: McpServerInfo }>('POST', '/mcp-servers', s),
  updateMcpServer: (id: string, s: McpServerInput) => req<{ server: McpServerInfo }>('PATCH', `/mcp-servers/${id}`, s),
  deleteMcpServer: (id: string) => req<{ ok: boolean }>('DELETE', `/mcp-servers/${id}`),
  testMcpServer: (id: string) => req<{ ok: boolean; tools?: { name: string; description: string }[]; error?: string; server?: McpServerInfo }>('POST', `/mcp-servers/${id}/test`),
  usage: (weeks = 12) => req<{ rows: UsageRow[] }>('GET', `/usage?weeks=${weeks}&tzOffset=${new Date().getTimezoneOffset()}`),
  updateProfile: (p: Partial<Pick<User, 'name' | 'nickname' | 'role' | 'timezone' | 'about' | 'avatarUrl'>>) => req<{ user: User }>('PATCH', '/me', p),
};
