import crypto from 'node:crypto';
import { Hono } from 'hono';
import { db, now } from './db.js';
import { env } from './env.js';
import { newSessionToken, requireUser, SESSION_COOKIE, SESSION_TTL_MS, type AuthVars } from './lib/auth.js';

/**
 * Desktop app sign-in through the system browser (Google refuses sign-in inside embedded app windows):
 *   1. the app calls /start and opens the returned URL in the browser;
 *   2. the person signs in there and approves "this desktop app" (/approve);
 *   3. the app, polling /claim with the secret only it holds, gets a session for its own window.
 */
export const desktopAuthApi = new Hono<AuthVars>();

const TTL_MS = 10 * 60_000;
const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const clean = () => db.prepare('DELETE FROM desktop_logins WHERE created_at < ?').run(now() - TTL_MS);

desktopAuthApi.post('/start', async (c) => {
  await clean();
  const body = await c.req.json<{ device?: string }>().catch(() => ({} as { device?: string }));
  const device = String(body.device ?? 'Windows PC').replace(/[^\p{L}\p{N} ._'()-]/gu, '').slice(0, 60) || 'Windows PC';
  const code = crypto.randomBytes(9).toString('base64url');
  const secret = crypto.randomBytes(32).toString('base64url');
  await db.prepare('INSERT INTO desktop_logins(code, secret_hash, device, created_at) VALUES (?,?,?,?)').run(code, hash(secret), device, now());
  return c.json({ code, secret, url: `${env.appUrl.replace(/\/+$/, '')}/?desktop=${encodeURIComponent(code)}`, expiresInMs: TTL_MS });
});

/** What the browser shows before approving: which device is asking. */
desktopAuthApi.get('/pending/:code', requireUser, async (c) => {
  const r = await db.prepare('SELECT device, user_id, created_at FROM desktop_logins WHERE code=?').get(c.req.param('code')) as any;
  if (!r || now() - r.created_at > TTL_MS) return c.json({ error: 'This desktop sign-in expired. Start it again from the app.' }, 404);
  return c.json({ device: r.device, approved: !!r.user_id });
});

desktopAuthApi.post('/approve', requireUser, async (c) => {
  const { code } = await c.req.json<{ code?: string }>().catch(() => ({} as { code?: string }));
  const r = await db.prepare('UPDATE desktop_logins SET user_id=? WHERE code=? AND user_id IS NULL AND created_at > ?').run(c.get('user').id, String(code ?? ''), now() - TTL_MS);
  if (!r.changes) return c.json({ error: 'This desktop sign-in expired. Start it again from the app.' }, 404);
  return c.json({ ok: true });
});

desktopAuthApi.post('/claim', async (c) => {
  const { code, secret } = await c.req.json<{ code?: string; secret?: string }>().catch(() => ({} as { code?: string; secret?: string }));
  const r = await db.prepare('SELECT * FROM desktop_logins WHERE code=?').get(String(code ?? '')) as any;
  if (!r || now() - r.created_at > TTL_MS) return c.json({ error: 'expired' }, 410);
  const a = Buffer.from(r.secret_hash), b = Buffer.from(hash(String(secret ?? '')));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return c.json({ error: 'expired' }, 410);
  if (!r.user_id) return c.json({ pending: true }, 202);
  await db.prepare('DELETE FROM desktop_logins WHERE code=?').run(r.code);
  return c.json({ cookie: { name: SESSION_COOKIE, value: await newSessionToken(r.user_id), maxAgeSec: SESSION_TTL_MS / 1000 } });
});
