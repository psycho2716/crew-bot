import { db, now } from './db.js';
import { env } from './env.js';
import { newId } from './lib/ids.js';
import { createBot } from './bots.js';

/**
 * Who may create a new account. Existing accounts can always sign in.
 * ALLOWED_EMAILS lists addresses or "@domain" entries; without it only a server on localhost accepts sign-ups.
 */
export function mayCreateAccount(email: string) {
  const e = email.trim().toLowerCase();
  if (!env.allowedEmails.length) return env.openSignup;
  return env.allowedEmails.some((a) => (a.startsWith('@') ? e.endsWith(a) : e === a));
}

/** The account for this email, created (with its Chief of Staff Bot) if it's new and allowed. Null when sign-up is refused. */
export async function findOrCreateUser(email: string, name?: string, preferId?: string) {
  const existing = await db.prepare('SELECT * FROM users WHERE lower(email)=lower(?)').get(email) as any;
  if (existing) return { id: existing.id as string, isNew: false };
  if (!mayCreateAccount(email)) return null;
  const id = preferId ?? newId('usr');
  await db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, email, name ?? email.split('@')[0], now());
  await createBot(id, { name: 'Quinn', label: 'Chief of Staff', description: 'Your first stop for anything. Sends a short update at the times you pick and hands work to your other Bots.', avatarShape: 'capsule', avatarColor: 'black', isPrimary: true });
  return { id, isNew: true };
}
