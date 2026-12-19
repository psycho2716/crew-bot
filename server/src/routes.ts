import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { db, now } from './db.js';
import { env } from './env.js';
import { screenTicketUrl } from './vnc.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { addSharedBot, shareBot, sharedBotPreview, shareToken, unshareBot } from './share.js';
import { createSession, destroySession, requireUser, userFromCookieHeader, userFromRequest, createWsTicket, type AuthVars } from './lib/auth.js';
import { allLive, clearConversation, emitBot, getBot, getBotRow, getRow, listBots, listRoutines, listRows, listTasks, toRoutine, updateRow } from './store.js';
import { deleteMessage, isEmoji, toggleUserReaction } from './reactions.js';
import { deliverUserMessage, answerQuestionCard, saveSecretCard } from './messages.js';
import { helperOf } from './agent/subagents.js';
import { createSummonChat, endSummonChat, summonChatOf } from './agent/summon-chat.js';
import { enqueue, interrupt, resolveApproval, summonContext } from './agent/loop.js';
import { computerState, ensureComputer, refreshComputer, suspendComputer } from './computer.js';
import { orgo } from './orgo.js';
import { claimAttachments, deleteBotAttachments } from './attachments.js';
import { accountsForBot, botAccountChoices, catalog, connectedToolkits, deleteConnection, disconnect, disconnectAccount, googleProfile, listAccounts, ownAccount, setAccountLabel, setBotAccount, setDefaultAccount, startConnect, startGoogleLogin, toolkitInfo } from './composio.js';
import { runRoutine, scheduleRoutine, unscheduleRoutine } from './routines.js';
import { deleteEventTrigger } from './triggers.js';
import { voiceApi } from './voice.js';
import { geminiApi, geminiReady } from './gemini.js';
import { takeCheck, voiceprintApi } from './voiceprint.js';
import { telegramApi } from './telegram.js';
import { appPermissionFor, isAppPermission, setAppPermission } from './app-permissions.js';
import type { Toolkit } from './types.js';
import { updateProfile, type ProfilePatch } from './profile.js';
import { createBot } from './bots.js';
import { findOrCreateUser } from './accounts.js';
import { supabaseAuthEnabled, userForClaims, verifySupabaseToken } from './lib/supabase-auth.js';

export const api = new Hono<AuthVars>();

/** JSON that is safe to embed inside an inline <script>: `<` can't close the tag and line separators can't break the statement. */
export function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

export { createBot } from './bots.js';

/** A department name from the client: trimmed, spaces collapsed; '' or null clears it. undefined = invalid. */
export function cleanDepartment(v: unknown): string | null | undefined {
  if (v === null) return null;
  if (typeof v !== 'string') return undefined;
  const d = v.replace(/\s+/g, ' ').trim();
  if (!d) return null;
  return d.length <= 40 ? d : undefined;
}

// ---------- auth ----------

api.get('/auth/me', async (c) => {
  const user = await userFromCookieHeader(c.req.header('cookie'));
  // The anon key is public by design (it ships in every Supabase client); the tables it could reach are locked by RLS.
  const supabase = supabaseAuthEnabled() ? { url: env.supabaseUrl.replace(/\/+$/, ''), anonKey: env.supabaseAnonKey } : null;
  return c.json({ user, devLogin: env.devLogin, supabase });
});

// Supabase sign-in: the app signs in with supabase-js, then trades its access token for the usual session cookie here,
// so live events, the screen viewer, voice and attachment links keep working unchanged.
api.post('/auth/supabase', async (c) => {
  if (!supabaseAuthEnabled()) return c.json({ error: 'Supabase sign-in isn’t set up on this server' }, 404);
  const h = c.req.header('Authorization');
  const claims = h?.startsWith('Bearer ') ? await verifySupabaseToken(h.slice(7)) : null;
  if (!claims) return c.json({ error: 'Sign-in expired. Try again.' }, 401);
  const user = await userForClaims(claims);
  if (!user) return c.json({ error: 'This account can’t sign in here. Ask the owner to add your email.' }, 403);
  await createSession(c, user.id);
  return c.json({ ok: true });
});

// Sign-in attempts are bound to the browser that started them (a short-lived cookie), so a callback URL
// can't be replayed in someone else's browser, and they expire after LOGIN_TTL_MS.
const LOGIN_COOKIE = 'login_attempt';
const LOGIN_TTL_MS = 15 * 60_000;

api.get('/auth/google/start', async (c) => {
  await db.prepare('DELETE FROM login_attempts WHERE created_at < ?').run(now() - LOGIN_TTL_MS);
  const attemptId = newId('login');
  const provisional = newId('usr');
  const cb = `${env.serverUrl}/api/auth/google/callback?attempt=${attemptId}`;
  const { redirectUrl, connectedAccountId } = await startGoogleLogin(provisional, cb);
  if (!connectedAccountId) return c.redirect(`${env.appUrl}/?login=failed`);
  await db.prepare('INSERT INTO login_attempts(id,provisional_user_id,connected_account_id,created_at) VALUES (?,?,?,?)').run(attemptId, provisional, connectedAccountId, now());
  setCookie(c, LOGIN_COOKIE, attemptId, { httpOnly: true, secure: env.secureCookies, sameSite: 'Lax', path: '/api/auth/google', maxAge: LOGIN_TTL_MS / 1000 });
  return c.redirect(redirectUrl);
});

api.get('/auth/google/callback', async (c) => {
  const attemptId = c.req.query('attempt') ?? '';
  const boundTo = getCookie(c, LOGIN_COOKIE);
  deleteCookie(c, LOGIN_COOKIE, { path: '/api/auth/google' });
  const attempt = boundTo === attemptId ? (await db.prepare('SELECT * FROM login_attempts WHERE id=?').get(attemptId) as any) : null;
  // Only trust the connected account recorded when this attempt started, never one from the query string.
  const caId: string | undefined = attempt?.connected_account_id ?? undefined;
  const fresh = attempt && now() - attempt.created_at < LOGIN_TTL_MS;
  if (!attempt || !fresh || c.req.query('status') === 'failed' || !caId) return c.redirect(`${env.appUrl}/?login=failed`);
  const returned = c.req.query('connected_account_id');
  if (returned && returned !== caId) return c.redirect(`${env.appUrl}/?login=failed`);
  await db.prepare('DELETE FROM login_attempts WHERE id=?').run(attempt.id);
  try {
    const profile = await googleProfile(caId);
    const found = await findOrCreateUser(profile.email, profile.name, attempt.provisional_user_id);
    if (!found) {
      console.warn('[auth] sign-up refused (not in ALLOWED_EMAILS)');
      await deleteConnection(caId);
      return c.redirect(`${env.appUrl}/?login=failed`);
    }
    const { id, isNew } = found;
    // Existing user: the Gmail connection made for sign-in belongs to a throwaway id; remove it.
    if (!isNew && id !== attempt.provisional_user_id) await deleteConnection(caId);
    await createSession(c, id);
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
  const found = await findOrCreateUser(email, name);
  if (!found) return c.json({ error: 'This email is not allowed to sign up (ALLOWED_EMAILS).' }, 403);
  await createSession(c, found.id);
  return c.json({ ok: true });
});

api.post('/auth/ws-ticket', async (c) => {
  const user = await userFromRequest(c);
  if (!user) return c.json({ error: 'unauthenticated' }, 401);
  const ticket = await createWsTicket(user.id);
  return c.json({ ticket });
});

api.post('/auth/logout', async (c) => { await destroySession(c); return c.json({ ok: true }); });

// everything below requires a session
api.use('/*', async (c, next) => {
  // c.req.path is the full path (/api/...) even inside this mounted router.
  if (c.req.path.startsWith('/api/auth/') || c.req.path.startsWith('/api/apps/callback') || c.req.path === '/api/health') return next();
  // A share link's preview is readable before signing in; adding the Bot needs an account.
  if (c.req.method === 'GET' && /^\/api\/shared-bots\/[^/]+$/.test(c.req.path)) return next();
  return requireUser(c, next);
});

// ---------- profile ----------

api.patch('/me', async (c) => {
  const body = await c.req.json<ProfilePatch>().catch(() => null);
  if (!body || typeof body !== 'object') return c.json({ error: 'bad request' }, 400);
  const r = await updateProfile(c.get('user').id, body);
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

const ownBot = async (userId: string, id: string) => {
  const b = await getBotRow(id);
  return b && b.user_id === userId ? b : null;
};

// ---------- sharing a Bot ----------

/** A share link opens the web app at /share/<token>. */
const shareUrl = (t: string | null) => (t ? `${env.appUrl}/share/${t}` : null);

api.get('/bots/:id/share', async (c) => c.json({ url: shareUrl(await shareToken(c.get('user').id, c.req.param('id'))) }));

api.post('/bots/:id/share', async (c) => {
  const t = await shareBot(c.get('user').id, c.req.param('id'));
  return t ? c.json({ url: shareUrl(t) }) : c.json({ error: 'This Bot can’t be shared' }, 404);
});

api.delete('/bots/:id/share', async (c) => {
  await unshareBot(c.get('user').id, c.req.param('id'));
  return c.json({ ok: true });
});

api.get('/shared-bots/:token', async (c) => {
  const bot = await sharedBotPreview(c.req.param('token'));
  return bot ? c.json({ bot }) : c.json({ error: 'This share link no longer works' }, 404);
});

api.post('/shared-bots/:token/add', async (c) => {
  const r = await addSharedBot(c.get('user').id, c.req.param('token'));
  return r.ok ? c.json({ botId: r.botId }) : c.json({ error: r.error }, r.status);
});

api.get('/bots', async (c) => c.json({ bots: await listBots(c.get('user').id), live: await allLive(c.get('user').id) }));

api.post('/bots', async (c) => {
  const body = await c.req.json();
  return c.json({ bot: await createBot(c.get('user').id, body) });
});

api.patch('/bots/:id', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const p = await c.req.json();
  if (p.model !== undefined) p.model = typeof p.model === 'string' && p.model.trim() ? p.model.trim().slice(0, 200) : null;
  if (p.geminiVoice !== undefined && !/^[A-Za-z][A-Za-z0-9_-]{1,40}$/.test(String(p.geminiVoice))) return c.json({ error: 'Unknown voice' }, 400);
  if (p.voiceEngine !== undefined) {
    if (p.voiceEngine !== 'xai' && p.voiceEngine !== 'gemini' && p.voiceEngine !== 'browser') return c.json({ error: 'Unknown voice engine' }, 400);
    if (p.voiceEngine === 'gemini' && !(await geminiReady(c.get('user').id))) return c.json({ error: 'Set up your Gemini API key in Settings → Voice first' }, 400);
  }
  if (p.multitask !== undefined) p.multitask = !!p.multitask;
  if (p.department !== undefined) {
    const d = cleanDepartment(p.department);
    if (d === undefined) return c.json({ error: 'Department names are up to 40 characters' }, 400);
    p.department = d;
  }
  const cols: Record<string, string> = { name: 'name', label: 'label', description: 'description', instructions: 'instructions', avatarShape: 'avatar_shape', avatarColor: 'avatar_color', mode: 'mode', effort: 'effort', pinned: 'pinned', voice: 'voice', voiceSpeed: 'voice_speed', voiceLanguage: 'voice_language', model: 'model', voiceEngine: 'voice_engine', geminiVoice: 'gemini_voice', multitask: 'multitask', department: 'department' };
  for (const [k, col] of Object.entries(cols)) {
    if (p[k] !== undefined) await db.prepare(`UPDATE bots SET ${col}=?, updated_at=? WHERE id=?`).run(typeof p[k] === 'boolean' ? (p[k] ? 1 : 0) : p[k], now(), b.id);
  }
  await emitBot(b.id);
  return c.json({ bot: await getBot(b.id) });
});

api.delete('/bots/:id', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  for (const r of (await listRoutines(b.id))) await unscheduleRoutine(r.id);
  await db.prepare('DELETE FROM screens WHERE bot_id=?').run(b.id);
  await db.prepare('DELETE FROM bots WHERE id=?').run(b.id);
  deleteBotAttachments(b.id);
  hub.emit(c.get('user').id, { type: 'roster' });
  return c.json({ ok: true });
});

// Rename a department for every Bot in it, or ungroup it (to: null).
api.post('/departments/rename', async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const from = cleanDepartment(body.from);
  const to = cleanDepartment(body.to);
  if (!from || to === undefined) return c.json({ error: 'Department names are up to 40 characters' }, 400);
  await db.prepare('UPDATE bots SET department=?, updated_at=? WHERE user_id=? AND department=?').run(to, now(), user.id, from);
  hub.emit(user.id, { type: 'roster' });
  return c.json({ ok: true });
});

api.post('/bots/:id/primary', async (c) => {
  const user = c.get('user');
  const b = await ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  await db.prepare('UPDATE bots SET is_primary = (id = ?) WHERE user_id=?').run(b.id, user.id);
  hub.emit(user.id, { type: 'roster' });
  return c.json({ ok: true });
});

api.post('/bots/:id/read', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  await db.prepare('UPDATE bots SET unread=0 WHERE id=?').run(b.id);
  await emitBot(b.id);
  return c.json({ ok: true });
});

// ---------- conversation ----------

api.get('/bots/:id/rows', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const beforeSeq = c.req.query('beforeSeq') ? Number(c.req.query('beforeSeq')) : undefined;
  return c.json({ generation: b.generation, rows: await listRows(b.id, { beforeSeq, limit: Number(c.req.query('limit') ?? 200) }) });
});

/** Turn your emoji reaction on a message on or off. */
api.post('/bots/:id/messages/:seq/reactions', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const { emoji } = await c.req.json<{ emoji?: string }>();
  const e = String(emoji ?? '').trim();
  if (!isEmoji(e)) return c.json({ error: 'Pick an emoji' }, 400);
  const row = await toggleUserReaction(b.id, Number(c.req.param('seq')), e);
  if (!row) return c.json({ error: 'That message can’t take reactions' }, 404);
  return c.json({ row });
});

/** Delete one message from the chat (yours or the Bot's). A reply still being written can't be deleted. */
api.delete('/bots/:id/messages/:seq', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const seq = Number(c.req.param('seq'));
  if (!Number.isInteger(seq) || seq < 1) return c.json({ error: 'not found' }, 404);
  const row = await deleteMessage(b.id, seq);
  if (!row) return c.json({ error: 'That message can’t be deleted' }, 404);
  return c.json({ row });
});

api.post('/bots/:id/messages', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const { text: rawText, attachments: ids, replyTo: replySeq, showPrivate, voiceCheck, summoned: rawSummon } = await c.req.json<{ text?: string; attachments?: string[]; replyTo?: number; showPrivate?: boolean; voiceCheck?: string; summoned?: unknown }>();
  const typed = String(rawText ?? '').trim();
  const attachments = await claimAttachments(c.get('user').id, b.id, ids);
  if (!typed && !attachments.length) return c.json({ error: 'empty' }, 400);
  // Only a check the server made and kept counts; the client sends just its one-time id.
  const speaker = takeCheck(c.get('user').id, voiceCheck);
  const summoned = summonContext(rawSummon);
  const { row } = await deliverUserMessage(c.get('user').id, b, { text: typed, attachments, replySeq, showPrivate, channel: 'web', speaker, ...(summoned ? { summoned } : {}) });
  return c.json({ row });
});

// ---------- Call Crewbot temporary chats (the desktop bar's typed requests) ----------

/** Start a temporary chat with one of the user's Bots; the bar sends its typed requests there. */
api.post('/summon/chats', async (c) => {
  const { botId } = await c.req.json<{ botId?: string }>().catch(() => ({} as { botId?: string }));
  const chat = await createSummonChat(c.get('user').id, String(botId ?? ''));
  if (!chat) return c.json({ error: 'not found' }, 404);
  return c.json(chat);
});

/** The bar closed: end its temporary chat. Saving what it learned runs after the reply. */
api.delete('/summon/chats/:id', async (c) => {
  const userId = c.get('user').id;
  const id = c.req.param('id');
  if (!(await summonChatOf(userId, id))) return c.json({ error: 'not found' }, 404);
  void endSummonChat(userId, id).catch((e) => console.warn('[summon-chat] end failed', e?.message ?? e));
  return c.json({ ok: true });
});

api.post('/bots/:id/interrupt', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id);
  return c.json({ ok: true });
});

api.post('/bots/:id/fresh', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id);
  await clearConversation(b.id);
  await emitBot(b.id);
  return c.json({ ok: true });
});

api.post('/approvals/:id', async (c) => {
  const { decision } = await c.req.json<{ decision: 'allow' | 'always' | 'deny' }>();
  try { await resolveApproval(c.get('user').id, c.req.param('id'), decision); } catch { return c.json({ error: 'not found' }, 404); }
  return c.json({ ok: true });
});

api.post('/bots/:id/cards/:seq/answer', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const { answer: typed } = await c.req.json<{ answer: string }>();
  if (!(await answerQuestionCard(c.get('user').id, b, Number(c.req.param('seq')), String(typed ?? '')))) return c.json({ error: 'not a question' }, 400);
  return c.json({ ok: true });
});

// Keys typed into a key card. The body holds secret values: never log it or echo it back.
api.post('/bots/:id/cards/:seq/secret', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const input = await c.req.json<{ values?: Record<string, string>; shared?: boolean }>().catch(() => ({}));
  let error: string | null;
  try { error = await saveSecretCard(c.get('user').id, b, Number(c.req.param('seq')), input); } catch (e) { error = (e as Error).message || 'Could not save the key'; }
  if (error) return c.json({ error }, 400);
  return c.json({ ok: true });
});

api.post('/bots/:id/cards/:seq/dismiss', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const row = await getRow(b.id, Number(c.req.param('seq')));
  if (!row || row.body.type !== 'card') return c.json({ error: 'not a card' }, 400);
  if (row.body.card === 'secret' && row.body.status !== 'pending') return c.json({ error: 'This card was already used' }, 400);
  const body: any = { ...row.body, status: row.body.card === 'connect' ? 'skipped' : 'dismissed' };
  await updateRow(b.id, row.seq, body);
  const child = 'forBotId' in row.body ? row.body.forBotId : undefined;
  const target = child && child !== b.id && (await helperOf(b.id, child)) ? child : b.id;
  if (row.body.card === 'connect') enqueue(target, { type: 'system', text: `The user skipped connecting ${row.body.toolkitName}. Continue without it.` });
  else if (row.body.card === 'secret') enqueue(target, { type: 'user', text: `[The user skipped entering the keys for ${row.body.service}. Don't ask for them in the chat; continue without them or say what can't be done.]` });
  else if (row.body.card === 'question' && target !== b.id) enqueue(target, { type: 'user', text: `[The user skipped the question "${row.body.question}". Continue without an answer.]` });
  return c.json({ ok: true });
});

// ---------- routines / tasks / memories ----------

api.get('/bots/:id/routines', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ routines: await listRoutines(b.id) }) : c.json({ error: 'not found' }, 404);
});

api.patch('/routines/:id', async (c) => {
  const r = await db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  const { enabled } = await c.req.json<{ enabled: boolean }>();
  await db.prepare('UPDATE routines SET enabled=? WHERE id=?').run(enabled ? 1 : 0, r.id);
  const next = toRoutine(await db.prepare('SELECT * FROM routines WHERE id=?').get(r.id));
  enabled ? (await scheduleRoutine(next)) : (await unscheduleRoutine(r.id));
  hub.emit(c.get('user').id, { type: 'routines', botId: r.bot_id });
  return c.json({ routine: next });
});

api.post('/routines/:id/run', async (c) => {
  const r = await db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  await runRoutine(r.id);
  return c.json({ ok: true });
});

api.delete('/routines/:id', async (c) => {
  const r = await db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  await unscheduleRoutine(r.id);
  await deleteEventTrigger(r.id);
  await db.prepare('DELETE FROM routines WHERE id=?').run(r.id);
  hub.emit(c.get('user').id, { type: 'routines', botId: r.bot_id });
  return c.json({ ok: true });
});

api.get('/bots/:id/tasks', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ tasks: await listTasks(b.id) }) : c.json({ error: 'not found' }, 404);
});

api.get('/tasks', async (c) => {
  const rows = await db.prepare('SELECT t.* FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE b.user_id=? AND COALESCE(b.hidden,0)=0 ORDER BY t.updated_at DESC LIMIT 200').all(c.get('user').id) as any[];
  return c.json({ tasks: rows.map((r) => ({ id: r.id, botId: r.bot_id, title: r.title, state: r.state, note: r.note, updatedAt: r.updated_at })) });
});

// ---------- managing tasks from the Tasks page ----------

/** A task of this user's Bots, with its Bot. */
async function ownTask(userId: string, id: string): Promise<{ task: any; bot: any } | null> {
  const task = await db.prepare('SELECT t.* FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE t.id=? AND b.user_id=?').get(id, userId) as any;
  if (!task) return null;
  return { task, bot: await getBotRow(task.bot_id) };
}

/** Rename, or set the state (done / reopen). */
api.patch('/tasks/:id', async (c) => {
  const userId = c.get('user').id;
  const own = await ownTask(userId, c.req.param('id'));
  if (!own) return c.json({ error: 'not found' }, 404);
  const b = await c.req.json<{ title?: string; state?: string; note?: string }>().catch(() => ({} as any));
  const title = typeof b.title === 'string' ? b.title.replace(/\s+/g, ' ').trim().slice(0, 200) : null;
  if (title === '') return c.json({ error: 'The title is empty' }, 400);
  const state = b.state === 'done' || b.state === 'working' || b.state === 'needs_input' ? b.state : null;
  const note = state === 'done' && own.task.state !== 'done' ? 'Marked done by you' : state && state !== 'done' && own.task.state === 'done' ? 'Reopened by you' : null;
  await db.prepare('UPDATE tasks SET title=COALESCE(?, title), state=COALESCE(?, state), note=COALESCE(?, note), updated_at=? WHERE id=?').run(title, state, typeof b.note === 'string' ? b.note.slice(0, 200) : note, now(), own.task.id);
  hub.emit(userId, { type: 'tasks', botId: own.task.bot_id });
  return c.json({ ok: true });
});

api.delete('/tasks/:id', async (c) => {
  const userId = c.get('user').id;
  const own = await ownTask(userId, c.req.param('id'));
  if (!own) return c.json({ error: 'not found' }, 404);
  await db.prepare('DELETE FROM tasks WHERE id=?').run(own.task.id);
  hub.emit(userId, { type: 'tasks', botId: own.task.bot_id });
  return c.json({ ok: true });
});

/** Ask the Bot to pick the task up again: a message from the user in its chat. */
api.post('/tasks/:id/continue', async (c) => {
  const userId = c.get('user').id;
  const own = await ownTask(userId, c.req.param('id'));
  if (!own?.bot) return c.json({ error: 'not found' }, 404);
  const extra = String((await c.req.json<{ text?: string }>().catch(() => ({} as any))).text ?? '').trim().slice(0, 2000);
  const text = `Please continue this task: "${own.task.title}"${extra ? `\n${extra}` : ''}`;
  await deliverUserMessage(userId, own.bot, { text, channel: 'web' });
  return c.json({ ok: true });
});

/** Try a failed task again: the same request goes back to its Bot, and the failed entry is replaced by the new attempt. */
api.post('/tasks/:id/retry', async (c) => {
  const userId = c.get('user').id;
  const own = await ownTask(userId, c.req.param('id'));
  if (!own?.bot) return c.json({ error: 'not found' }, 404);
  if (own.task.state !== 'failed') return c.json({ error: 'Only a failed task can be tried again' }, 400);
  await db.prepare('DELETE FROM tasks WHERE id=?').run(own.task.id);
  hub.emit(userId, { type: 'tasks', botId: own.task.bot_id });
  // The full request is already in the Bot's history; the title names which one.
  await deliverUserMessage(userId, own.bot, { text: `Please try this again, it failed last time: "${own.task.title}"`, channel: 'web' });
  return c.json({ ok: true });
});

/** Stop work on a task: interrupt the Bot if it is on it, and close the task. */
api.post('/tasks/:id/stop', async (c) => {
  const userId = c.get('user').id;
  const own = await ownTask(userId, c.req.param('id'));
  if (!own) return c.json({ error: 'not found' }, 404);
  if (own.task.state === 'working') interrupt(own.task.bot_id);
  await db.prepare("UPDATE tasks SET state='done', note='Stopped by you', updated_at=? WHERE id=?").run(now(), own.task.id);
  hub.emit(userId, { type: 'tasks', botId: own.task.bot_id });
  return c.json({ ok: true });
});

/** Several tasks at once: mark done or delete. */
api.post('/tasks/bulk', async (c) => {
  const userId = c.get('user').id;
  const b = await c.req.json<{ ids?: string[]; action?: string }>().catch(() => ({} as any));
  const ids = (Array.isArray(b.ids) ? b.ids : []).map(String).slice(0, 500);
  if (b.action !== 'done' && b.action !== 'delete') return c.json({ error: 'action must be done or delete' }, 400);
  const bots = new Set<string>();
  for (const id of ids) {
    const own = await ownTask(userId, id);
    if (!own) continue;
    if (b.action === 'delete') await db.prepare('DELETE FROM tasks WHERE id=?').run(id);
    else if (own.task.state !== 'done') await db.prepare("UPDATE tasks SET state='done', note='Marked done by you', updated_at=? WHERE id=?").run(now(), id);
    bots.add(own.task.bot_id);
  }
  for (const botId of bots) hub.emit(userId, { type: 'tasks', botId });
  return c.json({ ok: true, changed: bots.size ? ids.length : 0 });
});

api.get('/bots/:id/memories', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const rows = await db.prepare('SELECT * FROM memories WHERE bot_id=? ORDER BY created_at DESC').all(b.id) as any[];
  return c.json({ memories: rows.map((m) => ({ id: m.id, botId: m.bot_id, text: m.text, createdAt: m.created_at })) });
});

api.delete('/memories/:id', async (c) => {
  await db.prepare('DELETE FROM memories WHERE id=? AND bot_id IN (SELECT id FROM bots WHERE user_id=?)').run(c.req.param('id'), c.get('user').id);
  return c.json({ ok: true });
});

// ---------- computer ----------

api.get('/computer', async (c) => c.json({ computer: await refreshComputer(c.get('user').id) }));

api.post('/computer/ensure', async (c) => {
  const userId = c.get('user').id;
  ensureComputer(userId).catch((e) => console.warn('[computer] ensure failed', e.message));
  return c.json({ computer: await computerState(userId) });
});

api.post('/computer/suspend', async (c) => {
  await suspendComputer(c.get('user').id);
  return c.json({ computer: await computerState(c.get('user').id) });
});

/** A one-time address for the live screen socket (see screenTicketUrl in vnc.ts). */
api.post('/bots/:id/screen-ticket', async (c) => {
  const user = c.get('user');
  const b = await ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const mode = c.req.query('mode') === 'control' ? 'control' : 'watch';
  return c.json({ url: screenTicketUrl(user.id, b.id, mode) });
});

api.get('/bots/:id/screenshot', async (c) => {
  const user = c.get('user');
  const b = await ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const comp = await db.prepare("SELECT orgo_id FROM computers WHERE user_id=? AND status='running'").get(user.id) as any;
  const scr = await db.prepare('SELECT screen_id FROM screens WHERE bot_id=?').get(b.id) as any;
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
  const connectedApps = await Promise.all(all.filter((t) => connected.has(t.slug)).map(async (t) => ({ ...t, connected: true, permission: await appPermissionFor(user.id, t.slug) })));
  return c.json({ apps: items.slice(0, Number(c.req.query('limit') ?? 120)), connected: [...connected], connectedApps, accounts, categories, total: items.length });
});

api.put('/apps/:slug/permission', async (c) => {
  const slug = c.req.param('slug').toLowerCase();
  if (!/^[a-z0-9_-]{1,64}$/.test(slug)) return c.json({ error: 'Bad app' }, 400);
  const body = await c.req.json<{ permission?: unknown }>().catch(() => ({ permission: undefined }));
  if (!isAppPermission(body.permission)) return c.json({ error: 'Bad permission' }, 400);
  await setAppPermission(c.get('user').id, slug, body.permission);
  return c.json({ ok: true, slug, permission: body.permission });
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
    await setAccountLabel(user.id, acc.id, acc.toolkit, label);
  }
  if (body.isDefault === true) await setDefaultAccount(user.id, acc.toolkit, acc.id);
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
  const b = await ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const [pairs, all] = await Promise.all([accountsForBot(user.id, b.id).catch(() => []), listAccounts(user.id).catch(() => [])]);
  const choices = await botAccountChoices(b.id);
  return c.json({
    apps: pairs.map((p) => ({ toolkit: p.toolkit, accountId: p.account.id, own: !!choices[p.toolkit], accounts: all.filter((a) => a.toolkit === p.toolkit) })),
  });
});

api.put('/bots/:id/app-accounts', async (c) => {
  const user = c.get('user');
  const b = await ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const { toolkit, accountId } = await c.req.json<{ toolkit?: string; accountId?: string | null }>().catch(() => ({} as any));
  if (!toolkit || !/^[a-z0-9_-]{1,64}$/i.test(toolkit)) return c.json({ error: 'Bad app' }, 400);
  if (accountId) {
    const acc = await ownAccount(user.id, accountId);
    if (!acc || acc.toolkit !== toolkit) return c.json({ error: 'Account not found' }, 404);
  }
  await setBotAccount(user.id, b.id, toolkit, accountId ?? null);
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
  const userId = (await userFromCookieHeader(c.req.header('cookie')))?.id ?? '';
  const slug = c.req.query('slug') ?? '';
  // This route is unauthenticated and reflects `slug` into the page, so accept only toolkit-slug shapes.
  if (!/^[a-z0-9_-]{1,64}$/i.test(slug)) return c.text('Invalid app.', 400);
  const botId = c.req.query('bot');
  const seq = Number(c.req.query('seq') ?? 0);
  const ok = c.req.query('status') !== 'failed';
  const userExists = await db.prepare('SELECT 1 FROM users WHERE id=?').get(userId);
  if (userExists && ok) {
    const connected = await connectedToolkits(userId).catch(() => new Set<string>());
    if (connected.has(slug)) {
      hub.emit(userId, { type: 'connections' });
      // Resume the Bot only for the pending connect card that started this flow, so a replayed or
      // forged callback URL can't start extra (paid) turns.
      const row = botId && seq && (await ownBot(userId, botId)) ? (await getRow(botId, seq)) : null;
      if (botId && row?.body.type === 'card' && row.body.card === 'connect' && row.body.status === 'pending' && row.body.toolkit === slug) {
        const info = await toolkitInfo(slug);
        await updateRow(botId, row.seq, { ...row.body, status: 'connected' });
        const child = row.body.forBotId;
        const target = child && (await helperOf(botId, child)) ? child : botId;
        enqueue(target, { type: 'system', text: `The user connected ${info?.name ?? slug}. Continue with what you were doing.` });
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

api.get('/policies', async (c) => c.json({ policies: await db.prepare('SELECT tool, mode FROM policies WHERE user_id=?').all(c.get('user').id) }));
api.delete('/policies/:tool', async (c) => {
  await db.prepare('DELETE FROM policies WHERE user_id=? AND tool=?').run(c.get('user').id, c.req.param('tool'));
  return c.json({ ok: true });
});

api.route('/voice', voiceApi);
api.route('/gemini', geminiApi);
api.route('/voiceprint', voiceprintApi);
api.route('/telegram', telegramApi);
