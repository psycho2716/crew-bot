import { db } from './db.js';
import type { AppPermission } from './types.js';

export function isAppPermission(value: unknown): value is AppPermission {
  return value === 'default' || value === 'always_allow' || value === 'ask' || value === 'blocked';
}

/**
 * Toolkit slugs already seen (the Composio catalog, or a saved app policy).
 * Action slugs are `{TOOLKIT}_{ACTION}`, and the toolkit itself may contain underscores
 * (`google_maps` → `GOOGLE_MAPS_GET_DIRECTION`). The first segment alone would be `google`.
 */
const knownToolkits = new Set<string>();

export function rememberToolkitSlugs(slugs: Iterable<string>) {
  for (const raw of slugs) {
    const key = raw.trim().toLowerCase();
    if (/^[a-z0-9_-]{1,64}$/.test(key)) knownToolkits.add(key);
  }
}

/** Saved app-policy toolkits for one user. These count even before the catalog has loaded. */
export async function savedToolkitSlugs(userId: string): Promise<string[]> {
  return (await db.prepare('SELECT toolkit FROM app_policies WHERE user_id=?').all(userId) as { toolkit: string }[]).map((r) => r.toolkit);
}

/**
 * Composio action slug → toolkit.
 * `GOOGLEDRIVE_CREATE_FILE` → `googledrive`.
 * `GOOGLE_MAPS_GET_DIRECTION` → `google_maps` when that toolkit is known or saved; otherwise the first segment.
 * The longest matching prefix wins, so `google_maps` beats `google`.
 */
export function toolkitKey(slug: string, extra: readonly string[] = []): string {
  const upper = slug.toUpperCase();
  const seen = new Set<string>(knownToolkits);
  for (const raw of extra) {
    const key = raw.trim().toLowerCase();
    if (key) seen.add(key);
  }
  let best = '';
  for (const key of seen) {
    const prefix = key.toUpperCase();
    if (upper === prefix || upper.startsWith(`${prefix}_`)) {
      if (key.length > best.length) best = key;
    }
  }
  return best || (slug.split('_')[0] ?? '').toLowerCase();
}

function storedToolkit(toolkit: string): string {
  return toolkit.trim().toLowerCase();
}

try {
  rememberToolkitSlugs((await db.prepare('SELECT DISTINCT toolkit FROM app_policies').all() as { toolkit: string }[]).map((r) => r.toolkit));
} catch { /* app_policies is created with the database; a partial setup has nothing to remember */ }

export async function appPermissionFor(userId: string, toolkit: string): Promise<AppPermission> {
  const row = await db.prepare('SELECT mode FROM app_policies WHERE user_id=? AND toolkit=?').get(userId, storedToolkit(toolkit)) as { mode: string } | undefined;
  const mode = row?.mode;
  return mode === 'always_allow' || mode === 'ask' || mode === 'blocked' ? mode : 'default';
}

/** `default` removes the row so policy resolution falls back to per-tool rules. */
export async function setAppPermission(userId: string, toolkit: string, mode: AppPermission) {
  const key = storedToolkit(toolkit);
  if (mode === 'default') {
    await db.prepare('DELETE FROM app_policies WHERE user_id=? AND toolkit=?').run(userId, key);
    return;
  }
  rememberToolkitSlugs([key]);
  await db.prepare(`INSERT INTO app_policies(user_id, toolkit, mode) VALUES (?,?,?)
    ON CONFLICT(user_id, toolkit) DO UPDATE SET mode=excluded.mode`).run(userId, key, mode);
}
