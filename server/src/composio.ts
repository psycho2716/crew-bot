import { Composio } from '@composio/core';
import { OpenAIResponsesProvider } from '@composio/openai';
import { db } from './db.js';
import { env } from './env.js';
import type { Toolkit } from './types.js';

export const composio = new Composio({ apiKey: env.composioKey, provider: new OpenAIResponsesProvider() });

const REST = 'https://backend.composio.dev/api/v3.1';
async function rest<T = any>(path: string): Promise<T> {
  const res = await fetch(`${REST}${path}`, { headers: { 'x-api-key': env.composioKey } });
  if (!res.ok) throw new Error(`Composio ${path}: ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

// ---------- catalog (user-independent, cached) ----------

type CatalogItem = Omit<Toolkit, 'connected'>;
let catalogCache: { at: number; items: CatalogItem[] } | null = null;

export async function catalog(): Promise<CatalogItem[]> {
  if (catalogCache && Date.now() - catalogCache.at < 3600_000) return catalogCache.items;
  const items: CatalogItem[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 3; page++) {
    const r = await rest<any>(`/toolkits?sort_by=usage&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const t of r.items ?? []) {
      items.push({
        slug: t.slug,
        name: t.name,
        logo: t.meta?.logo,
        description: t.meta?.description,
        categories: (t.meta?.categories ?? []).map((c: any) => c.name ?? c.id),
        managedAuth: (t.composio_managed_auth_schemes ?? []).length > 0,
        noAuth: !!t.no_auth,
      });
    }
    cursor = r.next_cursor;
    if (!cursor) break;
  }
  catalogCache = { at: Date.now(), items };
  return items;
}

export async function toolkitInfo(slug: string): Promise<CatalogItem | undefined> {
  return (await catalog()).find((t) => t.slug === slug);
}

// ---------- per-user connections (several accounts per app) ----------

db.exec(`
CREATE TABLE IF NOT EXISTS app_accounts (
  account_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  toolkit TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS app_defaults (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  toolkit TEXT NOT NULL,
  account_id TEXT NOT NULL,
  PRIMARY KEY (user_id, toolkit)
);
CREATE TABLE IF NOT EXISTS bot_app_accounts (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  toolkit TEXT NOT NULL,
  account_id TEXT NOT NULL,
  PRIMARY KEY (bot_id, toolkit)
);
CREATE TABLE IF NOT EXISTS composio_bot_sessions (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pin_key TEXT NOT NULL,
  session_id TEXT NOT NULL,
  PRIMARY KEY (user_id, pin_key)
);
`);

export const MAX_ACCOUNTS_PER_APP = 10;

export interface AppAccount {
  id: string;
  toolkit: string;
  status: string;
  /** What the user calls it ("Work", "Personal"); falls back to an address found on the account. */
  label: string;
  /** An email/username Composio exposes for the account, when it has one. */
  identity: string | null;
  isDefault: boolean;
  createdAt: string;
}

/** Best-effort email/username from a connected account's non-secret fields. */
function identityOf(i: any): string | null {
  const pools = [i?.state?.val, i?.data, i?.state, i?.meta];
  for (const p of pools) {
    if (!p || typeof p !== 'object') continue;
    for (const k of ['email', 'user_email', 'email_address', 'emailAddress', 'login', 'username', 'user_name', 'account_name', 'workspace_name', 'team_name', 'name']) {
      const v = p[k];
      if (typeof v === 'string' && v.trim() && v.length <= 120 && !/token|secret|bearer/i.test(k)) return v.trim();
    }
  }
  return null;
}

async function rawAccounts(userId: string, statuses?: string[]): Promise<any[]> {
  const out: any[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const r: any = await composio.connectedAccounts.list({ userIds: [userId], ...(statuses ? { statuses } : {}), limit: 100, ...(cursor ? { cursor } : {}) } as any);
    out.push(...(r.items ?? []));
    cursor = r.nextCursor ?? r.next_cursor;
    if (!cursor) break;
  }
  return out;
}

const slugOf = (i: any): string => i.toolkit?.slug ?? i.toolkitSlug ?? '';

/** Every active account the user has connected, labelled, oldest first per app, with each app's default marked. */
export async function listAccounts(userId: string): Promise<AppAccount[]> {
  const items = (await rawAccounts(userId, ['ACTIVE'])).filter((i) => slugOf(i) && !i.isDisabled);
  const labels = new Map((db.prepare('SELECT account_id, label FROM app_accounts WHERE user_id=?').all(userId) as any[]).map((r) => [r.account_id, r.label as string]));
  const defaults = new Map((db.prepare('SELECT toolkit, account_id FROM app_defaults WHERE user_id=?').all(userId) as any[]).map((r) => [r.toolkit, r.account_id as string]));
  items.sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));
  const seen = new Map<string, number>();
  const list: AppAccount[] = items.map((i) => {
    const toolkit = slugOf(i);
    const n = (seen.get(toolkit) ?? 0) + 1;
    seen.set(toolkit, n);
    const identity = identityOf(i);
    const label = labels.get(i.id) || i.alias || identity || `Account ${n}`;
    return { id: i.id, toolkit, status: i.status, label, identity, isDefault: false, createdAt: i.createdAt ?? '' };
  });
  // Default: the one the user picked, else the first connected.
  for (const t of new Set(list.map((a) => a.toolkit))) {
    const mine = list.filter((a) => a.toolkit === t);
    const pick = mine.find((a) => a.id === defaults.get(t)) ?? mine[0];
    pick.isDefault = true;
  }
  return list;
}

export async function connectedToolkits(userId: string): Promise<Set<string>> {
  const items = await rawAccounts(userId, ['ACTIVE']);
  return new Set(items.filter((i) => !i.isDisabled).map(slugOf).filter(Boolean));
}

export async function connectionsDetail(userId: string) {
  return (await rawAccounts(userId)).map((i: any) => ({ id: i.id, toolkit: slugOf(i), status: i.status }));
}

function forgetSessions(userId: string) {
  for (const k of [...sessionCache.keys()]) if (k === userId || k.startsWith(`${userId}|`)) sessionCache.delete(k);
  db.prepare('DELETE FROM composio_bot_sessions WHERE user_id=?').run(userId);
}

/** Remove every account of one app. */
export async function disconnect(userId: string, toolkit: string) {
  for (const c of await connectionsDetail(userId)) {
    if (c.toolkit === toolkit) await composio.connectedAccounts.delete(c.id);
  }
  db.prepare('DELETE FROM app_accounts WHERE user_id=? AND toolkit=?').run(userId, toolkit);
  db.prepare('DELETE FROM app_defaults WHERE user_id=? AND toolkit=?').run(userId, toolkit);
  db.prepare('DELETE FROM bot_app_accounts WHERE toolkit=? AND bot_id IN (SELECT id FROM bots WHERE user_id=?)').run(toolkit, userId);
  forgetSessions(userId);
}

/** The account if it belongs to this user (checked against Composio, not just our table). */
export async function ownAccount(userId: string, accountId: string): Promise<AppAccount | undefined> {
  return (await listAccounts(userId)).find((a) => a.id === accountId);
}

/** Remove one account of an app. */
export async function disconnectAccount(userId: string, accountId: string) {
  const acc = await ownAccount(userId, accountId);
  if (!acc) throw new Error('Account not found');
  await composio.connectedAccounts.delete(accountId);
  db.prepare('DELETE FROM app_accounts WHERE account_id=?').run(accountId);
  db.prepare('DELETE FROM app_defaults WHERE user_id=? AND account_id=?').run(userId, accountId);
  db.prepare('DELETE FROM bot_app_accounts WHERE account_id=?').run(accountId);
  forgetSessions(userId);
  return acc;
}

export function setAccountLabel(userId: string, accountId: string, toolkit: string, label: string) {
  db.prepare(`INSERT INTO app_accounts(account_id, user_id, toolkit, label, created_at) VALUES (?,?,?,?,?)
    ON CONFLICT(account_id) DO UPDATE SET label=excluded.label`).run(accountId, userId, toolkit, label, Date.now());
}

export function setDefaultAccount(userId: string, toolkit: string, accountId: string) {
  db.prepare('INSERT OR REPLACE INTO app_defaults(user_id, toolkit, account_id) VALUES (?,?,?)').run(userId, toolkit, accountId);
  forgetSessions(userId);
}

/** A Bot's own account choices: toolkit → account id (only where it differs from the default). */
export function botAccountChoices(botId: string): Record<string, string> {
  return Object.fromEntries((db.prepare('SELECT toolkit, account_id FROM bot_app_accounts WHERE bot_id=?').all(botId) as any[]).map((r) => [r.toolkit, r.account_id]));
}

export function setBotAccount(userId: string, botId: string, toolkit: string, accountId: string | null) {
  if (accountId) db.prepare('INSERT OR REPLACE INTO bot_app_accounts(bot_id, toolkit, account_id) VALUES (?,?,?)').run(botId, toolkit, accountId);
  else db.prepare('DELETE FROM bot_app_accounts WHERE bot_id=? AND toolkit=?').run(botId, toolkit);
  forgetSessions(userId);
}

/** Which account a Bot uses for each app that has more than one. */
export async function accountsForBot(userId: string, botId?: string): Promise<{ toolkit: string; account: AppAccount; others: AppAccount[] }[]> {
  const all = await listAccounts(userId);
  const choices = botId ? botAccountChoices(botId) : {};
  const out: { toolkit: string; account: AppAccount; others: AppAccount[] }[] = [];
  for (const t of new Set(all.map((a) => a.toolkit))) {
    const mine = all.filter((a) => a.toolkit === t);
    if (mine.length < 2) continue;
    const account = mine.find((a) => a.id === choices[t]) ?? mine.find((a) => a.isDefault)!;
    out.push({ toolkit: t, account, others: mine.filter((a) => a !== account) });
  }
  return out;
}

// ---------- sessions (tool router) ----------

const sessionCache = new Map<string, any>();
const MULTI = { enable: true, maxAccountsPerToolkit: MAX_ACCOUNTS_PER_APP };

/**
 * The user's Composio session. With a Bot, apps that have several accounts are pinned to the account
 * that Bot uses (its own choice, else the user's default), so its tools act on the right account.
 */
export async function sessionFor(userId: string, botId?: string): Promise<any> {
  let pins: Record<string, string> = {};
  if (botId) {
    try { pins = Object.fromEntries((await accountsForBot(userId, botId)).map((p) => [p.toolkit, p.account.id])); }
    catch { pins = {}; }
  }
  const pinKey = Object.keys(pins).sort().map((k) => `${k}=${pins[k]}`).join(',');
  const key = pinKey ? `${userId}|${pinKey}` : userId;
  const cached = sessionCache.get(key);
  if (cached) return cached;
  const row = pinKey
    ? db.prepare('SELECT session_id FROM composio_bot_sessions WHERE user_id=? AND pin_key=?').get(userId, pinKey) as any
    : db.prepare('SELECT session_id FROM composio_sessions WHERE user_id=?').get(userId) as any;
  let session: any = null;
  // Sessions made before multi-account support are replaced (they'd refuse a second account).
  if (row) {
    try { session = await composio.use(row.session_id); } catch { session = null; }
  }
  if (!session) {
    session = await composio.create(userId, { manageConnections: false, multiAccount: MULTI, ...(pinKey ? { connectedAccounts: pins } : {}) } as any);
    if (pinKey) db.prepare('INSERT OR REPLACE INTO composio_bot_sessions(user_id, pin_key, session_id) VALUES (?,?,?)').run(userId, pinKey, session.sessionId);
    else db.prepare('INSERT OR REPLACE INTO composio_sessions(user_id, session_id) VALUES (?,?)').run(userId, session.sessionId);
  }
  sessionCache.set(key, session);
  return session;
}

/** One-time upgrade: sessions created before multi-account mode are recreated with it on. */
db.exec(`CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)`);
if (!db.prepare(`SELECT 1 FROM kv WHERE k='composio_multi_account'`).get()) {
  db.exec(`DELETE FROM composio_sessions; INSERT OR REPLACE INTO kv(k, v) VALUES ('composio_multi_account', '1');`);
}

/**
 * Start a connect flow; returns the hosted Connect Link URL. `label` names the new account
 * ("Work"); connecting again while an account exists adds another one.
 */
export async function startConnect(userId: string, toolkit: string, callbackUrl: string, label?: string): Promise<{ redirectUrl: string; connectedAccountId?: string }> {
  const existing = (await listAccounts(userId).catch(() => [] as AppAccount[])).filter((a) => a.toolkit === toolkit);
  if (existing.length >= MAX_ACCOUNTS_PER_APP) throw new Error(`You can connect up to ${MAX_ACCOUNTS_PER_APP} accounts per app.`);
  const session = await sessionFor(userId);
  let req: any;
  try {
    req = await session.authorize(toolkit, { callbackUrl });
  } catch (e) {
    // Some projects still refuse a second account through the session; link it directly instead.
    const authConfigId = existing.length ? (await rawAccounts(userId, ['ACTIVE'])).find((i) => slugOf(i) === toolkit)?.authConfig?.id : undefined;
    if (!authConfigId) throw e;
    req = await (composio.connectedAccounts as any).link(userId, authConfigId, { callbackUrl, allowMultiple: true });
  }
  if (req.id) setAccountLabel(userId, req.id, toolkit, (label ?? '').trim().slice(0, 40));
  forgetSessions(userId);
  return { redirectUrl: req.redirectUrl, connectedAccountId: req.id };
}

/** OpenAI-Responses-format function tools for this user's Composio session (meta tools). */
export async function composioTools(userId: string, botId?: string): Promise<any[]> {
  try {
    const session = await sessionFor(userId, botId);
    const tools = await session.tools();
    return Array.isArray(tools) ? tools : [];
  } catch (e) {
    console.warn('[composio] tools unavailable', (e as Error).message);
    return [];
  }
}

export async function executeComposio(userId: string, name: string, args: Record<string, unknown>, botId?: string) {
  const session = await sessionFor(userId, botId);
  const r = await session.execute(name, args);
  return r as { data?: unknown; error?: unknown; resultType?: string; logId?: string };
}

/** Which inner tool slugs a Composio meta-tool call would run (for approval checks). */
export function innerToolSlugs(name: string, args: any): string[] {
  if (name === 'COMPOSIO_MULTI_EXECUTE_TOOL') {
    const list = args?.tools ?? args?.tool_calls ?? args?.actions ?? [];
    return (Array.isArray(list) ? list : []).map((t: any) => String(t.tool_slug ?? t.slug ?? t.name ?? t.tool ?? '')).filter(Boolean);
  }
  if (name.startsWith('COMPOSIO_')) return [];
  return [name];
}

const READ_RE = /_(GET|LIST|SEARCH|FETCH|FIND|READ|RETRIEVE|QUERY|LOOKUP|CHECK|DESCRIBE|VIEW|COUNT)(_|$)/;
// A read word alone isn't enough: e.g. GITHUB_CREATE_CHECK_RUN contains CHECK but writes.
const WRITE_RE = /_(CREATE|UPDATE|DELETE|REMOVE|SEND|POST|PUT|PATCH|ADD|INSERT|MOVE|COPY|UPLOAD|SET|EDIT|MODIFY|REPLY|FORWARD|INVITE|SHARE|ARCHIVE|TRASH|ENABLE|DISABLE|RUN|EXECUTE|START|STOP|CANCEL|APPROVE|MERGE|CLOSE|PUBLISH|ASSIGN|TRANSFER|PAY|REFUND|MARK)(_|$)/;
export const isReadOnlySlug = (slug: string) => READ_RE.test(slug.toUpperCase()) && !WRITE_RE.test(slug.toUpperCase());

// ---------- sign-in via Composio-managed Google (Gmail) connection ----------

export async function startGoogleLogin(provisionalUserId: string, callbackUrl: string) {
  const session = await composio.create(provisionalUserId, { manageConnections: false } as any);
  const req = await (session as any).authorize('gmail', { callbackUrl });
  return { redirectUrl: req.redirectUrl as string, connectedAccountId: req.id as string | undefined };
}

export async function googleProfile(connectedAccountId: string): Promise<{ email: string; name?: string }> {
  const r: any = await composio.tools.proxyExecute({
    endpoint: 'https://gmail.googleapis.com/gmail/v1/users/me/profile',
    method: 'GET',
    connectedAccountId,
  } as any);
  const data = r?.data ?? r;
  const email = data?.emailAddress ?? data?.email;
  if (!email) throw new Error(`Could not read Google profile: ${JSON.stringify(r).slice(0, 300)}`);
  return { email, name: undefined };
}

export async function deleteConnection(id: string) {
  try { await composio.connectedAccounts.delete(id); } catch { /* ignore */ }
}
