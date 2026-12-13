import { createHmac } from 'node:crypto';
import { Hono } from 'hono';
import { db, now } from './db.js';
import { resourceBotIds } from './agent/subagents.js';
import { newId } from './lib/ids.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { decryptKey, encryptKey } from './providers/store.js';

/**
 * Website logins: a username and password (and optionally a 2FA secret) saved for one website.
 * Values are encrypted at rest and never shown to the Bot. The Bot asks for a field to be typed
 * (fill_saved_login), and the server types it only after checking that the browser is on that website.
 */

// Schema: server/migrations.

export interface SiteLogin {
  id: string;
  botId: string | null;
  site: string;
  loginUrl: string;
  label: string;
  /** Shown to the user only, e.g. "ja••••@gmail.com". */
  usernameHint: string;
  hasTotp: boolean;
  note: string;
  lastUsedAt: number | null;
  updatedAt: number;
}

/** "https://www.GitHub.com/login" → "github.com". Returns '' for something that isn't a host. */
export function siteOf(input: string): string {
  let s = String(input ?? '').trim().toLowerCase();
  if (!s) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//.test(s)) s = `https://${s}`;
  let host = '';
  try { host = new URL(s).hostname; } catch { return ''; }
  host = host.replace(/^www\./, '').replace(/\.$/, '');
  if (!/^[a-z0-9.-]+$/.test(host) || !host.includes('.') && host !== 'localhost') return '';
  return host.slice(0, 253);
}

/** Does `host` (from the browser) belong to the saved `site`? Exact host or a subdomain of it. */
export function hostMatches(host: string, site: string): boolean {
  const h = host.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  return h === site || h.endsWith(`.${site}`);
}

function hintUser(u: string): string {
  const at = u.indexOf('@');
  const name = at > 0 ? u.slice(0, at) : u;
  const shown = name.length <= 2 ? name[0] ?? '' : name.slice(0, 2);
  return `${shown}••••${at > 0 ? u.slice(at) : ''}`;
}

const toInfo = (r: any): SiteLogin => ({
  id: r.id, botId: r.bot_id, site: r.site, loginUrl: r.login_url, label: r.label,
  usernameHint: hintUser(decryptKey(r.username_enc)), hasTotp: !!r.totp_enc, note: r.note,
  lastUsedAt: r.last_used_at ?? null, updatedAt: r.updated_at,
});

export async function listLogins(userId: string, botId?: string): Promise<SiteLogin[]> {
  if (!botId) return (await db.prepare('SELECT * FROM site_logins WHERE user_id=? ORDER BY site, label').all(userId) as any[]).map(toInfo);
  if ((await resourceBotIds(botId)).length === 1) {
    return (await db.prepare('SELECT * FROM site_logins WHERE user_id=? AND (bot_id=? OR bot_id IS NULL) ORDER BY site, label').all(userId, botId) as any[]).map(toInfo);
  }
  return (await loginRows(userId, botId)).map(toInfo);
}

/** Base32 (RFC 4648) secret from an authenticator setup key or an otpauth:// URL. */
function normalizeTotp(raw: string): string {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  if (s.startsWith('otpauth://')) {
    try { s = new URL(s).searchParams.get('secret') ?? ''; } catch { s = ''; }
  }
  s = s.replace(/[\s-]/g, '').toUpperCase().replace(/=+$/, '');
  if (!/^[A-Z2-7]{16,128}$/.test(s)) throw new Error('That 2FA key doesn’t look right. Paste the setup key (letters A–Z and digits 2–7) or the otpauth:// link.');
  return s;
}

function base32(s: string): Buffer {
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, val = 0;
  const out: number[] = [];
  for (const ch of s) {
    val = (val << 5) | alpha.indexOf(ch);
    bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

/** Current 6-digit TOTP code (RFC 6238, SHA-1, 30 s), as authenticator apps show it. */
export function totpCode(secret: string, at = Date.now()): string {
  const counter = Math.floor(at / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 2 ** 32), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const h = createHmac('sha1', base32(secret)).update(buf).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, '0');
}

export interface LoginInput {
  botId: string | null;
  site: string;
  loginUrl?: string;
  label?: string;
  username?: string;
  password?: string;
  /** '' removes a saved 2FA key; undefined keeps it. */
  totp?: string;
  note?: string;
}

const clean = (v: unknown, max: number) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

export async function saveLogin(userId: string, input: LoginInput, id?: string): Promise<SiteLogin> {
  const site = siteOf(input.site || input.loginUrl || '');
  if (!site) throw new Error('Enter the website, like github.com or https://app.example.com/login');
  let loginUrl = clean(input.loginUrl, 500);
  if (loginUrl) {
    if (!/^https?:\/\//i.test(loginUrl)) loginUrl = `https://${loginUrl}`;
    let host = '';
    try { host = new URL(loginUrl).hostname; } catch { throw new Error('The sign-in page link isn’t a valid web address'); }
    if (!hostMatches(host, site)) throw new Error(`The sign-in page must be on ${site}`);
  }
  if (input.botId && !(await db.prepare('SELECT 1 FROM bots WHERE id=? AND user_id=?').get(input.botId, userId))) throw new Error('Bot not found');
  const username = input.username === undefined ? undefined : String(input.username).trim();
  const password = input.password === undefined ? undefined : String(input.password);
  if (username !== undefined && username.length > 500) throw new Error('That username is too long');
  if (password !== undefined && password.length > 1000) throw new Error('That password is too long');
  const totp = input.totp === undefined ? undefined : normalizeTotp(input.totp);
  const t = now();

  if (id) {
    const cur = await db.prepare('SELECT * FROM site_logins WHERE id=? AND user_id=?').get(id, userId) as any;
    if (!cur) throw new Error('Login not found');
    await db.prepare(`UPDATE site_logins SET bot_id=?, site=?, login_url=?, label=?, note=?,
      username_enc=?, password_enc=?, totp_enc=?, updated_at=? WHERE id=?`).run(
            input.botId, site, loginUrl, clean(input.label, 60), clean(input.note, 300),
            username ? encryptKey(username) : cur.username_enc,
            password ? encryptKey(password) : cur.password_enc,
            totp === undefined ? cur.totp_enc : totp ? encryptKey(totp) : '',
            t, id,
          );
    return toInfo(await db.prepare('SELECT * FROM site_logins WHERE id=?').get(id));
  }
  if (!username) throw new Error('Enter the username or email');
  if (!password) throw new Error('Enter the password');
  const nid = newId('lgn');
  await db.prepare(`INSERT INTO site_logins(id,user_id,bot_id,site,login_url,label,username_enc,password_enc,totp_enc,note,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        nid, userId, input.botId, site, loginUrl, clean(input.label, 60), encryptKey(username), encryptKey(password),
        totp ? encryptKey(totp) : '', clean(input.note, 300), t, t,
      );
  return toInfo(await db.prepare('SELECT * FROM site_logins WHERE id=?').get(nid));
}

export async function deleteLogin(userId: string, id: string): Promise<boolean> {
  return (await db.prepare('DELETE FROM site_logins WHERE id=? AND user_id=?').run(id, userId)).changes > 0;
}

/** Logins this Bot may use, most specific first (its own before shared). */
async function loginRows(userId: string, botId: string): Promise<any[]> {
  const ids = await resourceBotIds(botId);
  if (ids.length === 1) {
    return await db.prepare('SELECT * FROM site_logins WHERE user_id=? AND (bot_id=? OR bot_id IS NULL) ORDER BY bot_id IS NULL, site, label').all(userId, botId) as any[];
  }
  return await db.prepare(`SELECT * FROM site_logins WHERE user_id=? AND (bot_id IS NULL OR bot_id=? OR bot_id=?)
    ORDER BY CASE WHEN bot_id IS NULL THEN 0 WHEN bot_id=? THEN 2 ELSE 1 END, site, label`).all(userId, ids[0], ids[1], ids[0]) as any[];
}

/**
 * Find the login to use on `host`. `site`/`id` narrow the choice when the Bot names one; a login only
 * matches if the browser's host belongs to its website.
 */
export async function loginForHost(userId: string, botId: string, host: string, pick?: { id?: string; label?: string }) {
  const rows = (await loginRows(userId, botId)).filter((r) => hostMatches(host, r.site));
  // The longest (most specific) site wins: accounts.example.com over example.com.
  rows.sort((a, b) => b.site.length - a.site.length);
  const chosen = pick?.id ? rows.find((r) => r.id === pick.id)
    : pick?.label ? rows.find((r) => r.label.toLowerCase() === pick.label!.toLowerCase())
    : rows[0];
  if (!chosen) return { login: null, candidates: rows.map(toInfo) };
  return {
    login: {
      info: toInfo(chosen),
      username: decryptKey(chosen.username_enc),
      password: decryptKey(chosen.password_enc),
      totp: chosen.totp_enc ? decryptKey(chosen.totp_enc) : '',
    },
    candidates: rows.map(toInfo),
  };
}

export async function markLoginUsed(id: string) {
  await db.prepare('UPDATE site_logins SET last_used_at=? WHERE id=?').run(now(), id);
}

/** Every saved username/password for this Bot, so shell output can be masked. */
export async function loginValues(userId: string, botId: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const r of (await loginRows(userId, botId))) {
    out.set(`password for ${r.site}`, decryptKey(r.password_enc));
  }
  return out;
}

/** Prompt lines: which websites have saved logins. Never values. */
export async function loginPromptLines(userId: string, botId: string): Promise<string> {
  const list = await listLogins(userId, botId);
  if (!list.length) return '';
  return list.map((l) => `- ${l.site}${l.label ? ` (“${l.label}”)` : ''}${l.loginUrl ? `, sign-in page ${l.loginUrl}` : ''}${l.hasTotp ? ', 2FA codes available' : ''}${l.note ? `. ${l.note}` : ''}`).join('\n');
}

// ---------- routes: /api/logins ----------

export const loginsApi = new Hono<AuthVars>();
loginsApi.use('*', requireUser);

loginsApi.get('/', async (c) => c.json({ logins: await listLogins(c.get('user').id) }));

loginsApi.post('/', async (c) => {
  const body = await c.req.json<LoginInput>().catch(() => ({} as LoginInput));
  try { return c.json({ login: await saveLogin(c.get('user').id, { ...body, botId: body.botId || null }) }); }
  catch (e) { return c.json({ error: (e as Error).message }, 400); }
});

loginsApi.patch('/:id', async (c) => {
  const body = await c.req.json<LoginInput>().catch(() => ({} as LoginInput));
  try { return c.json({ login: await saveLogin(c.get('user').id, { ...body, botId: body.botId || null }, c.req.param('id')) }); }
  catch (e) { return c.json({ error: (e as Error).message }, 400); }
});

loginsApi.delete('/:id', async (c) => c.json({ ok: await deleteLogin(c.get('user').id, c.req.param('id')) }));
