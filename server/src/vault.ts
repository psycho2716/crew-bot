import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import { decryptKey, encryptKey } from './providers/store.js';

/**
 * Keys and logins a Bot can use (API keys, tokens, usernames and passwords), encrypted at rest.
 * Bots never see the values as text: they reach the Bot's shell commands as environment variables
 * ($NAME), and any value that shows up in command output is masked before the model reads it.
 * A secret with bot_id NULL is shared by all of the user's Bots.
 */

db.exec(`
CREATE TABLE IF NOT EXISTS secrets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT REFERENCES bots(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  service TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  value_enc TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS secrets_scope_name ON secrets(user_id, COALESCE(bot_id, ''), name);
`);

export interface SecretInfo { id: string; botId: string | null; name: string; service: string; note: string; hint: string; updatedAt: number }

/** Environment-variable style: GITHUB_TOKEN. */
export function secretName(raw: string): string {
  const n = String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, '_$1').slice(0, 64);
  return n || 'SECRET';
}

const hintOf = (v: string) => (v.length <= 6 ? '••••' : `••••${v.slice(-4)}`);

export function listSecrets(userId: string, botId?: string): SecretInfo[] {
  const rows = (botId
    ? db.prepare('SELECT * FROM secrets WHERE user_id=? AND (bot_id=? OR bot_id IS NULL) ORDER BY name').all(userId, botId)
    : db.prepare('SELECT * FROM secrets WHERE user_id=? ORDER BY name').all(userId)) as any[];
  return rows.map((r) => ({ id: r.id, botId: r.bot_id, name: r.name, service: r.service, note: r.note, hint: hintOf(decryptKey(r.value_enc)), updatedAt: r.updated_at }));
}

export function saveSecret(userId: string, s: { botId: string | null; name: string; value: string; service?: string; note?: string }): SecretInfo {
  const name = secretName(s.name);
  const value = String(s.value ?? '');
  if (!value) throw new Error('The value is empty');
  if (value.length > 16_000) throw new Error('That value is too long');
  const existing = db.prepare("SELECT id FROM secrets WHERE user_id=? AND COALESCE(bot_id,'')=? AND name=?").get(userId, s.botId ?? '', name) as any;
  const id = existing?.id ?? newId('sec');
  if (existing) {
    db.prepare('UPDATE secrets SET value_enc=?, service=?, note=?, updated_at=? WHERE id=?').run(encryptKey(value), String(s.service ?? '').slice(0, 80), String(s.note ?? '').slice(0, 300), now(), id);
  } else {
    db.prepare('INSERT INTO secrets(id,user_id,bot_id,name,service,note,value_enc,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, userId, s.botId, name, String(s.service ?? '').slice(0, 80), String(s.note ?? '').slice(0, 300), encryptKey(value), now(), now());
  }
  return listSecrets(userId).find((x) => x.id === id)!;
}

export function deleteSecret(userId: string, id: string): boolean {
  return db.prepare('DELETE FROM secrets WHERE id=? AND user_id=?').run(id, userId).changes > 0;
}

/** name → value for a Bot: its own secrets plus shared ones (its own win on a name clash). */
export function secretValues(userId: string, botId: string): Map<string, string> {
  const rows = db.prepare('SELECT name, bot_id, value_enc FROM secrets WHERE user_id=? AND (bot_id=? OR bot_id IS NULL) ORDER BY bot_id IS NULL DESC').all(userId, botId) as any[];
  const out = new Map<string, string>();
  for (const r of rows) { const v = decryptKey(r.value_enc); if (v) out.set(r.name, v); }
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
export function secretPromptLines(userId: string, botId: string): string {
  const list = listSecrets(userId, botId);
  if (!list.length) return '';
  return list.map((s) => `- $${s.name}${s.service ? ` (${s.service}${s.note ? `: ${s.note}` : ''})` : ''}`).join('\n');
}
