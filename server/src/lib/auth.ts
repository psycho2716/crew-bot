import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { db, now } from '../db.js';
import { env } from '../env.js';
import { token } from './ids.js';
import type { User } from '../types.js';
import { toUser } from '../profile.js';
import { userFromSupabaseToken } from './supabase-auth.js';

const COOKIE = 'teammates_session';
/** Session cookie name before the rename; still accepted so existing sign-ins survive the upgrade. */
const LEGACY_COOKIE = 'grokbot_session';
const TTL_MS = 30 * 24 * 3600 * 1000;

/** WebSocket/SSE auth ticket TTL: 5 minutes */
const TICKET_TTL_MS = 5 * 60 * 1000;

export type AuthVars = { Variables: { user: User } };

/** A new session for this user; returns its token (the cookie value). */
export async function newSessionToken(userId: string): Promise<string> {
  const t = token();
  await db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(t, userId, now(), now() + TTL_MS);
  return t;
}
export const SESSION_COOKIE = COOKIE;
export const SESSION_TTL_MS = TTL_MS;

export async function createSession(c: Context, userId: string) {
  const t = await newSessionToken(userId);
  setCookie(c, COOKIE, t, { httpOnly: true, secure: env.secureCookies, sameSite: 'Lax', path: '/', maxAge: TTL_MS / 1000 });
}

export async function destroySession(c: Context) {
  for (const name of [COOKIE, LEGACY_COOKIE]) {
    const t = getCookie(c, name);
    if (t) await db.prepare('DELETE FROM auth_sessions WHERE token=?').run(t);
    deleteCookie(c, name, { path: '/' });
  }
}

export async function userFromToken(t: string | undefined): Promise<User | null> {
  if (!t) return null;
  const r = await db
      .prepare('SELECT u.* FROM auth_sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires_at>?')
      .get(t, now()) as any;
  return r ? toUser(r) : null;
}

export async function userFromCookieHeader(cookieHeader: string | undefined): Promise<User | null> {
  const parts = cookieHeader?.split(/;\s*/) ?? [];
  for (const name of [COOKIE, LEGACY_COOKIE]) {
    const m = parts.find((p) => p.startsWith(`${name}=`));
    if (m) return await userFromToken(decodeURIComponent(m.slice(name.length + 1)));
  }
  return null;
}

/** Try cookie session first, then Supabase Bearer token. */
export async function userFromRequest(c: Context): Promise<User | null> {
  const cookieUser = await userFromToken(getCookie(c, COOKIE) ?? getCookie(c, LEGACY_COOKIE));
  if (cookieUser) return cookieUser;
  const authHeader = c.req.header('Authorization');
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
  if (bearerToken) return await userFromSupabaseToken(bearerToken);
  return null;
}

export const requireUser: MiddlewareHandler<AuthVars> = async (c, next) => {
  const u = await userFromRequest(c);
  if (!u) return c.json({ error: 'unauthenticated' }, 401);
  c.set('user', u);
  await next();
};

/** Create a short-lived ticket for WebSocket/SSE auth. Returns the ticket string. */
export async function createWsTicket(userId: string): Promise<string> {
  const ticket = token();
  await db.prepare('INSERT INTO ws_tickets(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(ticket, userId, now(), now() + TICKET_TTL_MS);
  return ticket;
}

/** Validate and consume a WebSocket/SSE auth ticket. Returns the user if valid. */
export async function userFromWsTicket(ticket: string | undefined): Promise<User | null> {
  if (!ticket) return null;
  const r = await db
      .prepare('SELECT u.* FROM ws_tickets t JOIN users u ON u.id=t.user_id WHERE t.token=? AND t.expires_at>?')
      .get(ticket, now()) as any;
  if (r) {
    await db.prepare('DELETE FROM ws_tickets WHERE token=?').run(ticket);
    return toUser(r);
  }
  return null;
}
