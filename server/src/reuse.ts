import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import { secretName } from './vault.js';

/**
 * Import setup asks for keys and logins each imported Bot used. Several Bots often use the same one,
 * named a little differently in each export ("Grade Access Portal" / "Grade Access Portal MCP",
 * GRADE_ACCESS_API_KEY / GRADE_ACCESS_PORTAL_API_KEY). Before asking again, look for one the user already
 * gave and reuse it: copy it (still encrypted) under the variable name this Bot expects, so its skills
 * find $NAME. A key shared with all Bots stays shared; one that belonged to another Bot is copied to this Bot.
 */

/** Words that don't tell services apart. */
const FILLER = new Set(['mcp', 'api', 'key', 'keys', 'token', 'tokens', 'login', 'logins', 'password', 'username', 'user', 'connector', 'account', 'the', 'and', 'for', 'app', 'bot', 'access', 'secret', 'credentials', 'credential', 'com', 'org', 'net', 'io', 'www', 'https', 'http', 'id']);

function words(s: string): Set<string> {
  return new Set(String(s ?? '').toLowerCase().replace(/@\S+/g, ' ').split(/[^a-z0-9]+/).filter((w) => w.length >= 2 && !FILLER.has(w)));
}

/** Same service: every distinctive word of the shorter name is in the longer one. */
export function sameService(a: string, b: string): boolean {
  const x = words(a), y = words(b);
  if (!x.size || !y.size) return false;
  const [small, big] = x.size <= y.size ? [x, y] : [y, x];
  for (const w of small) if (!big.has(w)) return false;
  // A single word ("Telegram", "Google") only matches a single word, so "Telegram" doesn't swallow "Telegram chat id".
  return small.size > 1 || big.size === 1;
}

/** The env name stem: GRADE_ACCESS_PORTAL_API_KEY -> "grade access portal". */
const stemOf = (name: string) => name.replace(/_(API_KEY|KEY|TOKEN|USERNAME|PASSWORD|LOGIN|SECRET)$/i, '').replace(/_/g, ' ');

interface SecretRow { id: string; bot_id: string | null; name: string; service: string; note: string; value_enc: string }

/** The variable names a setup step's form would save under. */
export function expectedNames(kind: string, d: any): { login: boolean; base: string; names: string[] } {
  const login = kind === 'credential' && d.kind === 'login';
  const raw = String(d.envName || `${d.service || d.name || 'SERVICE'}_${login ? 'LOGIN' : 'API_KEY'}`);
  const base = raw.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/_(LOGIN|PASSWORD|USERNAME)$/, '');
  return { login, base, names: login ? [secretName(`${base}_USERNAME`), secretName(`${base}_PASSWORD`)] : [secretName(base)] };
}

/**
 * Try to finish a pending key/login step from what the user already saved.
 * Returns where it came from (a Bot's name, or "all your Bots"), or null if nothing matches.
 */
export async function reuseForStep(userId: string, botId: string, kind: string, d: any): Promise<{ from: string; names: string[] } | null> {
  if (kind !== 'credential' && !(kind === 'app' && !d.slug)) return null;
  if (d.noReuse) return null;
  const service = String(d.service || d.name || '');
  const { login, names } = expectedNames(kind, d);
  const rows = await db.prepare('SELECT id, bot_id, name, service, note, value_enc FROM secrets WHERE user_id=?').all(userId) as SecretRow[];
  const visible = (r: SecretRow) => r.bot_id === null || r.bot_id === botId;

  // Already there under the expected names (saved by hand, or reused before)?
  if (names.every((n) => rows.some((r) => r.name === n && visible(r)))) return { from: 'already saved', names };

  // A backup key ("fallback if TYPESAFE_API_KEY is unset") isn't needed when the main key is set.
  for (const main of fallbackFor(d)) {
    if (rows.some((r) => r.name === main && visible(r))) return { from: 'not needed', names: [main] };
  }

  const matches = (r: SecretRow) => sameService(service, r.service) || sameService(service, stemOf(r.name)) || sameService(stemOf(names[0]), stemOf(r.name));
  // Prefer keys every Bot can use, then this Bot's, then another Bot's.
  const rank = (r: SecretRow) => (r.bot_id === null ? 0 : r.bot_id === botId ? 1 : 2);

  let picks: SecretRow[] | null = null;
  if (login) {
    const users = rows.filter((r) => /_USERNAME$/.test(r.name) && matches(r)).sort((a, b) => rank(a) - rank(b));
    for (const u of users) {
      const p = rows.find((r) => r.name === u.name.replace(/_USERNAME$/, '_PASSWORD') && r.bot_id === u.bot_id);
      if (p) { picks = [u, p]; break; }
    }
  } else {
    const keys = rows.filter((r) => !/_(USERNAME|PASSWORD)$/.test(r.name) && matches(r)).sort((a, b) => rank(a) - rank(b));
    if (keys[0]) picks = [keys[0]];
  }
  if (!picks) return null;

  const scope = picks[0].bot_id === null ? null : botId;
  const ins = db.prepare(`INSERT INTO secrets(id,user_id,bot_id,name,service,note,value_enc,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT DO NOTHING`);
  for (const [i, n] of names.entries()) {
    const src = picks![i];
    if (rows.some((r) => r.name === n && (r.bot_id ?? '') === (scope ?? ''))) continue;
    await ins.run(newId('sec'), userId, scope, n, src.service || service, src.note, src.value_enc, now(), now());
  }
  const owner = picks[0].bot_id ? (await db.prepare('SELECT name FROM bots WHERE id=?').get(picks[0].bot_id) as any)?.name : null;
  return { from: picks[0].bot_id === null ? 'all your Bots' : picks[0].bot_id === botId ? 'this Bot' : owner ?? 'another Bot', names };
}

/**
 * The main keys a step is only a backup for, from how the export describes it, e.g.
 * "fallback if TYPESAFE_API_KEY is unset" or "optional; only used when JEV_KEY is missing".
 */
export function fallbackFor(d: any): string[] {
  const text = `${d?.usedFor ?? ''} ${d?.note ?? ''} ${d?.why ?? ''}`;
  if (!/\b(?:fallback|fall back|backup|back-up|alternative|only (?:used )?(?:if|when))\b/i.test(text)) return [];
  const out = new Set<string>();
  for (const m of text.matchAll(/\b([A-Z][A-Z0-9]*_[A-Z0-9_]+)\b\s*(?:is\s+)?(?:unset|not set|missing|empty|absent|isn't set|is not set)/g)) out.add(m[1]);
  for (const m of text.matchAll(/\b(?:if|when|without)\s+(?:no\s+)?([A-Z][A-Z0-9]*_[A-Z0-9_]+)\b/g)) out.add(m[1]);
  return [...out];
}
