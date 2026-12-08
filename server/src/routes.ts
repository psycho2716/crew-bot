import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { db, now } from './db.js';
import { env } from './env.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { createSession, destroySession, requireUser, userFromCookieHeader, type AuthVars } from './lib/auth.js';
import { allLive, appendRow, clearConversation, emitBot, getBot, getBotRow, getRow, listBots, listRoutines, listRows, listTasks, toRoutine, updateRow } from './store.js';
import { isEmoji, toggleUserReaction } from './reactions.js';
import { protectMessage } from './privacy.js';
import { enqueue, interrupt, resolveApproval, withQuote } from './agent/loop.js';
import { computerState, ensureComputer, refreshComputer, suspendComputer } from './computer.js';
import { orgo } from './orgo.js';
import { claimAttachments, deleteBotAttachments } from './attachments.js';
import { accountsForBot, botAccountChoices, catalog, connectedToolkits, deleteConnection, disconnect, disconnectAccount, googleProfile, listAccounts, ownAccount, setAccountLabel, setBotAccount, setDefaultAccount, startConnect, startGoogleLogin, toolkitInfo } from './composio.js';
import { runRoutine, scheduleRoutine, unscheduleRoutine } from './routines.js';
import { deleteEventTrigger } from './triggers.js';
import { dispatchRoomMessage } from './agent/rooms.js';
import { voiceApi } from './voice.js';
import { geminiApi, geminiReady } from './gemini.js';
import type { MessageBody, ReplyRef, Toolkit } from './types.js';
import { updateProfile, type ProfilePatch } from './profile.js';
import { createBot } from './bots.js';

export const api = new Hono<AuthVars>();

/** JSON that is safe to embed inside an inline <script>: `<` can't close the tag and line separators can't break the statement. */
export function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

export { createBot } from './bots.js';

function mayCreateAccount(email: string) {
  const e = email.trim().toLowerCase();
  if (!env.allowedEmails.length) return env.openSignup;
  return env.allowedEmails.some((a) => (a.startsWith('@') ? e.endsWith(a) : e === a));
}

function findOrCreateUser(email: string, name?: string, preferId?: string) {
  const existing = db.prepare('SELECT * FROM users WHERE lower(email)=lower(?)').get(email) as any;
  if (existing) return { id: existing.id as string, isNew: false };
  if (!mayCreateAccount(email)) return null;
  const id = preferId ?? newId('usr');
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, email, name ?? email.split('@')[0], now());
  createBot(id, { name: 'Quinn', label: 'Chief of Staff', description: 'Your first stop for anything. Sends a short update at the times you pick and hands work to your other Bots.', avatarShape: 'blob', avatarColor: 'black', isPrimary: true });
  return { id, isNew: true };
}

// ---------- auth ----------

api.get('/auth/me', (c) => {
  const user = userFromCookieHeader(c.req.header('cookie'));
  return c.json({ user, devLogin: env.devLogin });
});

// Sign-in attempts are bound to the browser that started them (a short-lived cookie), so a callback URL
// can't be replayed in someone else's browser, and they expire after LOGIN_TTL_MS.
const LOGIN_COOKIE = 'login_attempt';
const LOGIN_TTL_MS = 15 * 60_000;

api.get('/auth/google/start', async (c) => {
  db.prepare('DELETE FROM login_attempts WHERE created_at < ?').run(now() - LOGIN_TTL_MS);
  const attemptId = newId('login');
  const provisional = newId('usr');
  const cb = `${env.serverUrl}/api/auth/google/callback?attempt=${attemptId}`;
  const { redirectUrl, connectedAccountId } = await startGoogleLogin(provisional, cb);
  if (!connectedAccountId) return c.redirect(`${env.appUrl}/?login=failed`);
  db.prepare('INSERT INTO login_attempts(id,provisional_user_id,connected_account_id,created_at) VALUES (?,?,?,?)').run(attemptId, provisional, connectedAccountId, now());
  setCookie(c, LOGIN_COOKIE, attemptId, { httpOnly: true, secure: env.secureCookies, sameSite: 'Lax', path: '/api/auth/google', maxAge: LOGIN_TTL_MS / 1000 });
  return c.redirect(redirectUrl);
});

api.get('/auth/google/callback', async (c) => {
  const attemptId = c.req.query('attempt') ?? '';
  const boundTo = getCookie(c, LOGIN_COOKIE);
  deleteCookie(c, LOGIN_COOKIE, { path: '/api/auth/google' });
  const attempt = boundTo === attemptId ? (db.prepare('SELECT * FROM login_attempts WHERE id=?').get(attemptId) as any) : null;
  // Only trust the connected account recorded when this attempt started, never one from the query string.
  const caId: string | undefined = attempt?.connected_account_id ?? undefined;
  const fresh = attempt && now() - attempt.created_at < LOGIN_TTL_MS;
  if (!attempt || !fresh || c.req.query('status') === 'failed' || !caId) return c.redirect(`${env.appUrl}/?login=failed`);
  const returned = c.req.query('connected_account_id');
  if (returned && returned !== caId) return c.redirect(`${env.appUrl}/?login=failed`);
  db.prepare('DELETE FROM login_attempts WHERE id=?').run(attempt.id);
  try {
    const profile = await googleProfile(caId);
    const found = findOrCreateUser(profile.email, profile.name, attempt.provisional_user_id);
    if (!found) {
      console.warn('[auth] sign-up refused (not in ALLOWED_EMAILS)');
      await deleteConnection(caId);
      return c.redirect(`${env.appUrl}/?login=failed`);
    }
    const { id, isNew } = found;
    // Existing user: the Gmail connection made for sign-in belongs to a throwaway id; remove it.
    if (!isNew && id !== attempt.provisional_user_id) await deleteConnection(caId);
    createSession(c, id);
    return c.redirect(`${env.appUrl}/`);
  } catch (e: any) {
    console.error('[auth] google callback', e);
    return c.redirect(`${env.appUrl}/?login=failed`);
  }
});

api.post('/auth/dev', async (c) => {
  if (!env.devLogin) return c.json({ error: 'disabled' }, 403);
  const { email, name } = await c.req.json<{ email: string; name?: string }>();
  if (!email?.includes('@')) return c.json({ error: 'email required' }, 400);
  const found = findOrCreateUser(email, name);
  if (!found) return c.json({ error: 'This email is not allowed to sign up (ALLOWED_EMAILS).' }, 403);
  createSession(c, found.id);
  return c.json({ ok: true });
});

api.post('/auth/logout', (c) => { destroySession(c); return c.json({ ok: true }); });

// everything below requires a session
api.use('/*', async (c, next) => {
  if (c.req.path.startsWith('/api/auth/') || c.req.path.startsWith('/api/apps/callback') || c.req.path === '/api/health') return next();
  return requireUser(c, next);
});

// ---------- profile ----------

api.patch('/me', async (c) => {
  const body = await c.req.json<ProfilePatch>().catch(() => null);
  if (!body || typeof body !== 'object') return c.json({ error: 'bad request' }, 400);
  const r = updateProfile(c.get('user').id, body);
  return 'error' in r ? c.json({ error: r.error }, 400) : c.json({ user: r.user });
});

// ---------- events (SSE) ----------

api.get('/events', (c) => {
  const user = c.get('user');
  return streamSSE(c, async (stream) => {
    const queue: string[] = [];
    let wake: (() => void) | null = null;
    const unsub = hub.subscribe(user.id, (ev) => { queue.push(JSON.stringify(ev)); wake?.(); });
    stream.onAbort(() => { unsub(); wake?.(); });
    await stream.writeSSE({ data: JSON.stringify({ type: 'hello', serverTime: now() }) });
    while (!stream.aborted) {
      if (!queue.length) {
        await Promise.race([new Promise<void>((r) => (wake = r)), new Promise((r) => setTimeout(r, 20_000))]);
        wake = null;
        if (!queue.length) { await stream.writeSSE({ data: JSON.stringify({ type: 'ping' }) }); continue; }
      }
      while (queue.length) await stream.writeSSE({ data: queue.shift()! });
    }
    unsub();
  });
});

// ---------- bots ----------

const ownBot = (userId: string, id: string) => {
  const b = getBotRow(id);
  return b && b.user_id === userId ? b : null;
};

api.get('/bots', (c) => c.json({ bots: listBots(c.get('user').id), live: allLive(c.get('user').id) }));

api.post('/bots', async (c) => {
  const body = await c.req.json();
  return c.json({ bot: createBot(c.get('user').id, body) });
});

api.patch('/bots/:id', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const p = await c.req.json();
  if (p.model !== undefined) p.model = typeof p.model === 'string' && p.model.trim() ? p.model.trim().slice(0, 200) : null;
  if (p.geminiVoice !== undefined && !/^[A-Za-z][A-Za-z0-9_-]{1,40}$/.test(String(p.geminiVoice))) return c.json({ error: 'Unknown voice' }, 400);
  if (p.voiceEngine !== undefined) {
    if (p.voiceEngine !== 'xai' && p.voiceEngine !== 'gemini' && p.voiceEngine !== 'browser') return c.json({ error: 'Unknown voice engine' }, 400);
    if (p.voiceEngine === 'gemini' && !geminiReady(c.get('user').id)) return c.json({ error: 'Set up your Gemini API key in Settings → Voice first' }, 400);
  }
  const cols: Record<string, string> = { name: 'name', label: 'label', description: 'description', instructions: 'instructions', avatarShape: 'avatar_shape', avatarColor: 'avatar_color', mode: 'mode', effort: 'effort', pinned: 'pinned', voice: 'voice', voiceSpeed: 'voice_speed', voiceLanguage: 'voice_language', model: 'model', voiceEngine: 'voice_engine', geminiVoice: 'gemini_voice' };
  for (const [k, col] of Object.entries(cols)) {
    if (p[k] !== undefined) db.prepare(`UPDATE bots SET ${col}=?, updated_at=? WHERE id=?`).run(typeof p[k] === 'boolean' ? (p[k] ? 1 : 0) : p[k], now(), b.id);
  }
  emitBot(b.id);
  return c.json({ bot: getBot(b.id) });
});

api.delete('/bots/:id', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  for (const r of listRoutines(b.id)) unscheduleRoutine(r.id);
  db.prepare('DELETE FROM screens WHERE bot_id=?').run(b.id);
  db.prepare('DELETE FROM bots WHERE id=?').run(b.id);
  deleteBotAttachments(b.id);
  hub.emit(c.get('user').id, { type: 'roster' });
  return c.json({ ok: true });
});

api.post('/bots/:id/primary', (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  db.prepare('UPDATE bots SET is_primary = (id = ?) WHERE user_id=?').run(b.id, user.id);
  hub.emit(user.id, { type: 'roster' });
  return c.json({ ok: true });
});

api.post('/bots/:id/read', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  db.prepare('UPDATE bots SET unread=0 WHERE id=?').run(b.id);
  emitBot(b.id);
  return c.json({ ok: true });
});

// ---------- conversation ----------

api.get('/bots/:id/rows', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const beforeSeq = c.req.query('beforeSeq') ? Number(c.req.query('beforeSeq')) : undefined;
  return c.json({ generation: b.generation, rows: listRows(b.id, { beforeSeq, limit: Number(c.req.query('limit') ?? 200) }) });
});

/** A short copy of message `seq` in this chat, for a reply. null if it isn't a message here. */
function replyRefFor(b: any, seq: unknown): ReplyRef | undefined {
  const n = Number(seq);
  if (!Number.isInteger(n) || n <= 0) return undefined;
  const row = getRow(b.id, n);
  const body = row?.body as MessageBody | undefined;
  if (row?.kind !== 'message' || body?.type !== 'message') return undefined;
  const files = body.attachments?.length ? `[${body.attachments.map((a) => a.name).join(', ')}]` : '';
  const full = (body.text || files).trim();
  if (!full) return undefined;
  const name = body.from?.name ?? (body.role === 'assistant' ? b.name : 'You');
  return { seq: n, role: body.role, name, text: full.length > 600 ? `${full.slice(0, 600).trimEnd()}…` : full };
}

/** Turn your emoji reaction on a message on or off. */
api.post('/bots/:id/messages/:seq/reactions', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const { emoji } = await c.req.json<{ emoji?: string }>();
  const e = String(emoji ?? '').trim();
  if (!isEmoji(e)) return c.json({ error: 'Pick an emoji' }, 400);
  const row = toggleUserReaction(b.id, Number(c.req.param('seq')), e);
  if (!row) return c.json({ error: 'That message can’t take reactions' }, 404);
  return c.json({ row });
});

api.post('/bots/:id/messages', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const { text: rawText, attachments: ids, replyTo: replySeq, showPrivate } = await c.req.json<{ text?: string; attachments?: string[]; replyTo?: number; showPrivate?: boolean }>();
  const typed = String(rawText ?? '').trim();
  const attachments = claimAttachments(c.get('user').id, b.id, ids);
  if (!typed && !attachments.length) return c.json({ error: 'empty' }, 400);
  // Passwords, keys, card numbers etc. go to the vault; the chat (and so the AI) only keeps their names.
  const { text, hidden } = showPrivate ? { text: typed, hidden: [] } : protectMessage(c.get('user').id, b.kind === 'room' ? null : b.id, typed);
  const replyTo = replyRefFor(b, replySeq);
  const row = appendRow(b.id, 'message', { type: 'message', role: 'user', text, ...(attachments.length ? { attachments } : {}), ...(replyTo ? { replyTo } : {}), ...(hidden.length ? { hidden } : {}) });
  // Group chats dispatch to their member Bots instead of running their own loop.
  if (b.kind === 'room') dispatchRoomMessage(b.id, withQuote(text, replyTo) + (attachments.length ? `
[Attached: ${attachments.map((a) => a.name).join(', ')}]` : ''), enqueue);
  // Any pending question card is answered by a free-text message.
  else enqueue(b.id, { type: 'user', text, ...(attachments.length ? { attachments } : {}), ...(replyTo ? { replyTo } : {}) });
  return c.json({ row });
});

api.post('/bots/:id/interrupt', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id);
  return c.json({ ok: true });
});

api.post('/bots/:id/fresh', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id);
  clearConversation(b.id);
  emitBot(b.id);
  return c.json({ ok: true });
});

api.post('/approvals/:id', async (c) => {
  const { decision } = await c.req.json<{ decision: 'allow' | 'always' | 'deny' }>();
  try { resolveApproval(c.get('user').id, c.req.param('id'), decision); } catch { return c.json({ error: 'not found' }, 404); }
  return c.json({ ok: true });
});

api.post('/bots/:id/cards/:seq/answer', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const row = getRow(b.id, Number(c.req.param('seq')));
  const { answer: typed } = await c.req.json<{ answer: string }>();
  if (!row || row.body.type !== 'card' || row.body.card !== 'question') return c.json({ error: 'not a question' }, 400);
  const { text: answer, hidden } = protectMessage(c.get('user').id, b.id, String(typed ?? ''));
  updateRow(b.id, row.seq, { ...row.body, status: 'answered', answer });
  appendRow(b.id, 'message', { type: 'message', role: 'user', text: answer, ...(hidden.length ? { hidden } : {}) });
  enqueue(b.id, { type: 'user', text: `[Answer to "${row.body.question}"] ${answer}` });
  return c.json({ ok: true });
});

api.post('/bots/:id/cards/:seq/dismiss', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const row = getRow(b.id, Number(c.req.param('seq')));
  if (!row || row.body.type !== 'card') return c.json({ error: 'not a card' }, 400);
  const body: any = { ...row.body, status: row.body.card === 'connect' ? 'skipped' : 'dismissed' };
  updateRow(b.id, row.seq, body);
  if (row.body.card === 'connect') enqueue(b.id, { type: 'system', text: `The user skipped connecting ${row.body.toolkitName}. Continue without it.` });
  return c.json({ ok: true });
});

// ---------- routines / tasks / memories ----------

api.get('/bots/:id/routines', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ routines: listRoutines(b.id) }) : c.json({ error: 'not found' }, 404);
});

api.patch('/routines/:id', async (c) => {
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  const { enabled } = await c.req.json<{ enabled: boolean }>();
  db.prepare('UPDATE routines SET enabled=? WHERE id=?').run(enabled ? 1 : 0, r.id);
  const next = toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(r.id));
  enabled ? scheduleRoutine(next) : unscheduleRoutine(r.id);
  hub.emit(c.get('user').id, { type: 'routines', botId: r.bot_id });
  return c.json({ routine: next });
});

api.post('/routines/:id/run', (c) => {
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  runRoutine(r.id);
  return c.json({ ok: true });
});

api.delete('/routines/:id', async (c) => {
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  unscheduleRoutine(r.id);
  await deleteEventTrigger(r.id);
  db.prepare('DELETE FROM routines WHERE id=?').run(r.id);
  hub.emit(c.get('user').id, { type: 'routines', botId: r.bot_id });
  return c.json({ ok: true });
});

api.get('/bots/:id/tasks', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ tasks: listTasks(b.id) }) : c.json({ error: 'not found' }, 404);
});

api.get('/tasks', (c) => {
  const rows = db.prepare('SELECT t.* FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE b.user_id=? ORDER BY t.updated_at DESC LIMIT 200').all(c.get('user').id) as any[];
  return c.json({ tasks: rows.map((r) => ({ id: r.id, botId: r.bot_id, title: r.title, state: r.state, note: r.note, updatedAt: r.updated_at })) });
});

api.get('/bots/:id/memories', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const rows = db.prepare('SELECT * FROM memories WHERE bot_id=? ORDER BY created_at DESC').all(b.id) as any[];
  return c.json({ memories: rows.map((m) => ({ id: m.id, botId: m.bot_id, text: m.text, createdAt: m.created_at })) });
});

api.delete('/memories/:id', (c) => {
  db.prepare('DELETE FROM memories WHERE id=? AND bot_id IN (SELECT id FROM bots WHERE user_id=?)').run(c.req.param('id'), c.get('user').id);
  return c.json({ ok: true });
});

// ---------- computer ----------

api.get('/computer', async (c) => c.json({ computer: await refreshComputer(c.get('user').id) }));

api.post('/computer/ensure', (c) => {
  const userId = c.get('user').id;
  ensureComputer(userId).catch((e) => console.warn('[computer] ensure failed', e.message));
  return c.json({ computer: computerState(userId) });
});

api.post('/computer/suspend', async (c) => {
  await suspendComputer(c.get('user').id);
  return c.json({ computer: computerState(c.get('user').id) });
});

api.get('/bots/:id/screenshot', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const comp = db.prepare("SELECT orgo_id FROM computers WHERE user_id=? AND status='running'").get(user.id) as any;
  const scr = db.prepare('SELECT screen_id FROM screens WHERE bot_id=?').get(b.id) as any;
  if (!comp?.orgo_id || !scr) return c.body(null, 204);
  try {
    const s = await orgo.screenshot(comp.orgo_id, scr.screen_id);
    const b64 = s.image.replace(/^data:[^,]+,/, '');
    return c.body(Buffer.from(b64, 'base64'), 200, { 'Content-Type': s.mime_type ?? 'image/jpeg', 'Cache-Control': 'no-store' });
  } catch {
    return c.body(null, 204);
  }
});

// ---------- apps (Composio marketplace) ----------

api.get('/apps', async (c) => {
  const user = c.get('user');
  const search = (c.req.query('search') ?? '').toLowerCase();
  const category = c.req.query('category') ?? '';
  const [all, accounts] = await Promise.all([catalog(), listAccounts(user.id).catch(() => [])]);
  const connected = new Set(accounts.map((a) => a.toolkit));
  let items: Toolkit[] = all.map((t) => ({ ...t, connected: connected.has(t.slug) }));
  if (search) items = items.filter((t) => t.name.toLowerCase().includes(search) || t.slug.includes(search) || t.description?.toLowerCase().includes(search));
  if (category) items = items.filter((t) => t.categories.some((x) => x.toLowerCase() === category.toLowerCase()));
  const categories = [...new Set(all.flatMap((t) => t.categories))].sort();
  const connectedApps = all.filter((t) => connected.has(t.slug)).map((t) => ({ ...t, connected: true }));
  return c.json({ apps: items.slice(0, Number(c.req.query('limit') ?? 120)), connected: [...connected], connectedApps, accounts, categories, total: items.length });
});

// ----- several accounts per app -----
const cleanLabel = (v: unknown) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 40);

api.patch('/apps/accounts/:id', async (c) => {
  const user = c.get('user');
  const acc = await ownAccount(user.id, c.req.param('id'));
  if (!acc) return c.json({ error: 'Account not found' }, 404);
  const body = await c.req.json<{ label?: string; isDefault?: boolean }>().catch(() => ({} as any));
  if (body.label !== undefined) {
    const label = cleanLabel(body.label);
    if (!label) return c.json({ error: 'Give the account a name' }, 400);
    setAccountLabel(user.id, acc.id, acc.toolkit, label);
  }
  if (body.isDefault === true) setDefaultAccount(user.id, acc.toolkit, acc.id);
  hub.emit(user.id, { type: 'connections' });
  return c.json({ ok: true });
});

api.delete('/apps/accounts/:id', async (c) => {
  const user = c.get('user');
  try { await disconnectAccount(user.id, c.req.param('id')); }
  catch (e) { return c.json({ error: (e as Error).message }, 404); }
  hub.emit(user.id, { type: 'connections' });
  return c.json({ ok: true });
});

/** Which account of each multi-account app this Bot uses. */
api.get('/bots/:id/app-accounts', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const [pairs, all] = await Promise.all([accountsForBot(user.id, b.id).catch(() => []), listAccounts(user.id).catch(() => [])]);
  const choices = botAccountChoices(b.id);
  return c.json({
    apps: pairs.map((p) => ({ toolkit: p.toolkit, accountId: p.account.id, own: !!choices[p.toolkit], accounts: all.filter((a) => a.toolkit === p.toolkit) })),
  });
});

api.put('/bots/:id/app-accounts', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const { toolkit, accountId } = await c.req.json<{ toolkit?: string; accountId?: string | null }>().catch(() => ({} as any));
  if (!toolkit || !/^[a-z0-9_-]{1,64}$/i.test(toolkit)) return c.json({ error: 'Bad app' }, 400);
  if (accountId) {
    const acc = await ownAccount(user.id, accountId);
    if (!acc || acc.toolkit !== toolkit) return c.json({ error: 'Account not found' }, 404);
  }
  setBotAccount(user.id, b.id, toolkit, accountId ?? null);
  return c.json({ ok: true });
});

api.post('/apps/:slug/connect', async (c) => {
  const user = c.get('user');
  const slug = c.req.param('slug');
  const { botId, seq, label } = await c.req.json<{ botId?: string; seq?: number; label?: string }>().catch(() => ({} as any));
  const cb = new URL(`${env.serverUrl}/api/apps/callback`);
  cb.searchParams.set('slug', slug);
  if (botId) cb.searchParams.set('bot', botId);
  if (seq) cb.searchParams.set('seq', String(seq));
  if (!/^[a-z0-9_-]{1,64}$/i.test(slug)) return c.json({ error: 'Bad app' }, 400);
  try {
    const r = await startConnect(user.id, slug, cb.toString(), cleanLabel(label));
    return c.json(r);
  } catch (e) {
    return c.json({ error: (e as Error).message || 'Could not start the connection' }, 400);
  }
});

api.get('/apps/callback', async (c) => {
  const userId = userFromCookieHeader(c.req.header('cookie'))?.id ?? '';
  const slug = c.req.query('slug') ?? '';
  // This route is unauthenticated and reflects `slug` into the page, so accept only toolkit-slug shapes.
  if (!/^[a-z0-9_-]{1,64}$/i.test(slug)) return c.text('Invalid app.', 400);
  const botId = c.req.query('bot');
  const seq = Number(c.req.query('seq') ?? 0);
  const ok = c.req.query('status') !== 'failed';
  const userExists = db.prepare('SELECT 1 FROM users WHERE id=?').get(userId);
  if (userExists && ok) {
    const connected = await connectedToolkits(userId).catch(() => new Set<string>());
    if (connected.has(slug)) {
      hub.emit(userId, { type: 'connections' });
      // Resume the Bot only for the pending connect card that started this flow, so a replayed or
      // forged callback URL can't start extra (paid) turns.
      const row = botId && seq && ownBot(userId, botId) ? getRow(botId, seq) : null;
      if (botId && row?.body.type === 'card' && row.body.card === 'connect' && row.body.status === 'pending' && row.body.toolkit === slug) {
        const info = await toolkitInfo(slug);
        updateRow(botId, row.seq, { ...row.body, status: 'connected' });
        enqueue(botId, { type: 'system', text: `The user connected ${info?.name ?? slug}. Continue with what you were doing.` });
      }
    }
  }
  // Data embedded in an inline <script> must not be able to close the tag, so escape `<` (and U+2028/2029).
  const payload = jsonForScript({ type: 'teammates-connected', slug, ok });
  const target = jsonForScript(new URL(env.appUrl).origin);
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  return c.html(`<!doctype html><meta charset="utf-8"><title>Connected</title><body style="font-family:system-ui;padding:40px;text-align:center">${ok ? 'Connected. You can close this window.' : 'Connection failed.'}<script>try{window.opener&&window.opener.postMessage(${payload},${target})}catch(e){};setTimeout(()=>window.close(),800)</script></body>`);
});

api.delete('/apps/:slug', async (c) => {
  await disconnect(c.get('user').id, c.req.param('slug'));
  hub.emit(c.get('user').id, { type: 'connections' });
  return c.json({ ok: true });
});

api.get('/policies', (c) => c.json({ policies: db.prepare('SELECT tool, mode FROM policies WHERE user_id=?').all(c.get('user').id) }));
api.delete('/policies/:tool', (c) => {
  db.prepare('DELETE FROM policies WHERE user_id=? AND tool=?').run(c.get('user').id, c.req.param('tool'));
  return c.json({ ok: true });
});

api.route('/voice', voiceApi);
api.route('/gemini', geminiApi);
