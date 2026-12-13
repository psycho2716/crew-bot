import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { env } from '../env.js';
import { db } from '../db.js';
import { toUser } from '../profile.js';
import { findOrCreateUser } from '../accounts.js';
import type { User } from '../types.js';

/**
 * Supabase Auth sign-in. The apps sign in with supabase-js (Google or a 6-digit email code) and hand the access
 * token to the server once; the server checks it against the project's public signing keys and links it to a
 * Crewbot account by email. App user ids never change, so existing data needs no rewrite.
 */

const base = () => env.supabaseUrl.replace(/\/+$/, '');
export const supabaseAuthEnabled = () => !!env.supabaseUrl && !!env.supabaseAnonKey;

let keys: JWTVerifyGetKey | null = null;
function signingKeys(): JWTVerifyGetKey {
  if (!env.supabaseUrl) throw new Error('SUPABASE_URL not configured');
  keys ??= createRemoteJWKSet(new URL(`${base()}/auth/v1/.well-known/jwks.json`));
  return keys;
}
/** Tests sign their own tokens. */
export function setSupabaseKeysForTests(k: JWTVerifyGetKey | null) { keys = k; }

export interface SupabaseClaims extends JWTPayload {
  sub: string;
  email?: string;
  is_anonymous?: boolean;
  amr?: { method: string }[];
  user_metadata?: { full_name?: string; name?: string; email_verified?: boolean };
}

/** Sign-in methods that prove the person controls the email address. Passwords are off: an unconfirmed sign-up must not claim an account. */
const PROVEN = new Set(['otp', 'oauth', 'magiclink', 'email/signup', 'invite']);

export async function verifySupabaseToken(token: string): Promise<SupabaseClaims | null> {
  try {
    const { payload } = await jwtVerify(token, signingKeys(), { issuer: `${base()}/auth/v1`, audience: 'authenticated' });
    const c = payload as SupabaseClaims;
    if (!c.sub || !c.email || c.is_anonymous) return null;
    if (c.amr?.length && !c.amr.some((m) => PROVEN.has(m.method))) return null;
    return c;
  } catch {
    return null;
  }
}

/** The Crewbot account for these claims: linked before, or matched by email, or new (if sign-up is allowed). */
export async function userForClaims(claims: SupabaseClaims): Promise<User | null> {
  const linked = await db.prepare('SELECT * FROM users WHERE supabase_uid=?').get(claims.sub) as any;
  if (linked) return toUser(linked);
  const email = claims.email!.trim();
  const found = await findOrCreateUser(email, claims.user_metadata?.full_name ?? claims.user_metadata?.name);
  if (!found) return null;
  await db.prepare('UPDATE users SET supabase_uid=? WHERE id=? AND supabase_uid IS NULL').run(claims.sub, found.id);
  const row = await db.prepare('SELECT * FROM users WHERE id=?').get(found.id) as any;
  // The account is already linked to a different Supabase user: refuse rather than merge.
  if (row?.supabase_uid && row.supabase_uid !== claims.sub) return null;
  return row ? toUser(row) : null;
}

export async function userFromSupabaseToken(token: string | undefined): Promise<User | null> {
  if (!token || !supabaseAuthEnabled()) return null;
  const claims = await verifySupabaseToken(token);
  return claims ? await userForClaims(claims) : null;
}
