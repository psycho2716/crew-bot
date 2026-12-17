import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import { decryptKey, encryptKey } from './providers/store.js';
import { resourceBotIds } from './agent/subagents.js';

/**
 * Keys and logins a Bot can use (API keys, tokens, usernames and passwords), encrypted at rest.
 * Bots never see the values as text: they reach the Bot's shell commands as environment variables
 * ($NAME), and any value that shows up in command output is masked before the model reads it.
 * A secret with bot_id NULL is shared by all of the user's Bots.
 */

// Schema: server/migrations.

export interface SecretInfo { id: string; botId: string | null; name: string; service: string; note: string; hint: string; updatedAt: number }

/** Environment-variable style: GITHUB_TOKEN. */
export function secretName(raw: string): string {
  const n = String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, '_$1').slice(0, 64);
  return n || 'SECRET';
}

/** Names the shell or the system relies on. A key under one of these would break or hijack the Bot's commands. */
const RESERVED_NAMES = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PWD', 'OLDPWD', 'TERM', 'LANG', 'LANGUAGE', 'DISPLAY', 'HOSTNAME', 'IFS', 'PS1', 'PS2', 'PS4',
  'ENV', 'BASH_ENV', 'CDPATH', 'TMPDIR', 'TZ', 'XAUTHORITY', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT', 'PYTHONPATH', 'PYTHONSTARTUP',
  'NODE_OPTIONS', 'NODE_PATH', 'PERL5LIB', 'RUBYLIB', 'PROMPT_COMMAND', 'SHELLOPTS', 'BASHOPTS', 'GLOBIGNORE',
]);

/** Why a key can't use this name, or null when it can. */
export function reservedSecretName(name: string): string | null {
  const n = secretName(name);
  if (RESERVED_NAMES.has(n) || n.startsWith('LC_') || n.startsWith('BASH_FUNC_')) return `${n} is used by the system; pick another name, such as MY_${n}`;
  return null;
}

const hintOf = (v: string) => (v.length <= 6 ? '••••' : `••••${v.slice(-4)}`);

/**
 * Every key of the user, for one Bot. All of the user's Bots can use all of the user's keys: a key
 * saved "for" a Bot only wins a name clash. Ordered from least to most preferred, so the last row
 * for a name wins: another Bot's, then shared, then the parent's (for a helper), then the Bot's own.
 */
async function secretRows(userId: string, botId: string): Promise<any[]> {
  const ids = await resourceBotIds(botId);
  const rank = (r: any) => (r.bot_id === ids[0] ? 3 : ids.length === 2 && r.bot_id === ids[1] ? 2 : r.bot_id == null ? 1 : 0);
  const rows = await db.prepare('SELECT * FROM secrets WHERE user_id=? ORDER BY name').all(userId) as any[];
  return rows.sort((a, b) => rank(a) - rank(b));
}

export { hintOf as secretHint };

const toSecretInfo = (r: any): SecretInfo => ({ id: r.id, botId: r.bot_id, name: r.name, service: r.service, note: r.note, hint: hintOf(decryptKey(r.value_enc)), updatedAt: r.updated_at });

export async function listSecrets(userId: string, botId?: string): Promise<SecretInfo[]> {
  if (!botId) return (await db.prepare('SELECT * FROM secrets WHERE user_id=? ORDER BY name').all(userId) as any[]).map(toSecretInfo);
  const byName = new Map<string, SecretInfo>();
  for (const r of (await secretRows(userId, botId))) byName.set(r.name, toSecretInfo(r));
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function saveSecret(userId: string, s: { botId: string | null; name: string; value: string; service?: string; note?: string }): Promise<SecretInfo> {
  const name = secretName(s.name);
  const reserved = reservedSecretName(name);
  if (reserved) throw new Error(reserved);
  const value = String(s.value ?? '');
  if (!value) throw new Error('The value is empty');
  if (value.length > 16_000) throw new Error('That value is too long');
  const existing = await db.prepare("SELECT id FROM secrets WHERE user_id=? AND COALESCE(bot_id,'')=? AND name=?").get(userId, s.botId ?? '', name) as any;
  const id = existing?.id ?? newId('sec');
  if (existing) {
    await db.prepare('UPDATE secrets SET value_enc=?, service=?, note=?, updated_at=? WHERE id=?').run(encryptKey(value), String(s.service ?? '').slice(0, 80), String(s.note ?? '').slice(0, 300), now(), id);
  } else {
    await db.prepare('INSERT INTO secrets(id,user_id,bot_id,name,service,note,value_enc,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
            .run(id, userId, s.botId, name, String(s.service ?? '').slice(0, 80), String(s.note ?? '').slice(0, 300), encryptKey(value), now(), now());
  }
  return (await listSecrets(userId)).find((x) => x.id === id)!;
}

export async function deleteSecret(userId: string, id: string): Promise<boolean> {
  return (await db.prepare('DELETE FROM secrets WHERE id=? AND user_id=?').run(id, userId)).changes > 0;
}

/** name → value for a Bot: every key of the user (its own win on a name clash, then shared ones). */
export async function secretValues(userId: string, botId: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const r of (await secretRows(userId, botId))) { const v = decryptKey(r.value_enc); if (v) out.set(r.name, v); }
  return out;
}

/** Shell prefix that exports the Bot's secrets without putting any value in plain text in the command. */
export function secretEnvPrefix(values: Map<string, string>): string {
  if (!values.size) return '';
  return [...values].map(([k, v]) => `export ${k}="$(printf %s '${Buffer.from(v, 'utf8').toString('base64')}' | base64 -d)"`).join('; ') + '; ';
}

/** Replace any secret value that appears in text with [secret NAME]. */
export function maskSecrets(text: string, values: Map<string, string>): string {
  let out = text;
  for (const [k, v] of values) {
    if (v.length < 4) continue;
    out = out.split(v).join(`[secret ${k}]`);
    const b64 = Buffer.from(v, 'utf8').toString('base64');
    if (b64.length >= 8) out = out.split(b64).join(`[secret ${k}]`);
  }
  return out;
}

/** Prompt lines naming the keys a Bot can use. Names and services only, never values. */
export async function secretPromptLines(userId: string, botId: string): Promise<string> {
  const list = await listSecrets(userId, botId);
  if (!list.length) return '';
  return list.map((s) => `- $${s.name}${s.service ? ` (${s.service}${s.note ? `: ${s.note}` : ''})` : ''}`).join('\n');
}
