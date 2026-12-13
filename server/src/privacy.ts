import { db } from './db.js';
import { findSensitive, linkSpans, PERSONAL_KINDS } from './privacy-detect.js';
import { maskSecrets, saveSecret, secretName, secretValues } from './vault.js';
import type { HiddenRef } from './types.js';

/**
 * Keep sensitive details in a chat message away from the AI model. Each one is saved, encrypted, in the
 * Bot's keys (or reused if it is already there) and replaced in the message by "[secret NAME]". The
 * model only ever sees the name; tools fill in the value when they run.
 * `botId` null saves them for all Bots (used for group chats).
 */
export async function protectMessage(userId: string, botId: string | null, text: string): Promise<{ text: string; hidden: HiddenRef[] }> {
  const known = botId ? (await secretValues(userId, botId)) : (await sharedValues(userId));
  const hidden: HiddenRef[] = [];
  const cuts: { s: number; e: number; name: string }[] = [];

  for (const f of findSensitive(text)) {
    let name = [...known].find(([, v]) => v === f.value)?.[0];
    if (!name) {
      name = await freeName(userId, botId, f.name);
      await saveSecret(userId, { botId, name, value: f.value, service: cap(f.label), note: 'Kept private from a chat message' });
      known.set(name, f.value);
    }
    for (const [s, e] of f.spans) cuts.push({ s, e, name });
    if (!hidden.some((h) => h.name === name)) hidden.push({ name, label: f.label, ...(PERSONAL_KINDS.includes(f.kind) ? { personal: true } : {}) });
  }

  let out = text;
  for (const c of cuts.sort((a, b) => b.s - a.s)) out = out.slice(0, c.s) + `[secret ${c.name}]` + out.slice(c.e);

  // Long saved values typed again anywhere (a password pasted a second time). Short ones like "85"
  // are only hidden where they were found above, so ordinary numbers aren't touched.
  // Links are left whole: a saved value that also appears in a link (a Drive ID) stays readable there.
  for (const [name, value] of known) {
    if (value.length < 6 || !out.includes(value)) continue;
    const links = linkSpans(out);
    let next = '';
    let from = 0;
    let replaced = false;
    for (let at = out.indexOf(value); at >= 0; at = out.indexOf(value, at + value.length)) {
      if (links.some(([a, b]) => at < b && at + value.length > a)) continue;
      next += out.slice(from, at) + `[secret ${name}]`;
      from = at + value.length;
      replaced = true;
    }
    if (!replaced) continue;
    out = next + out.slice(from);
    if (!hidden.some((h) => h.name === name)) hidden.push({ name, label: 'saved key' });
  }
  return { text: out, hidden };
}

const TOKEN = /\[secret ([A-Z_][A-Z0-9_]*)\]|\$\{([A-Z_][A-Z0-9_]*)\}|\$([A-Z_][A-Z0-9_]*)/g;

/** Put the real values back for a tool that types or sends them: "$NAME" or "[secret NAME]" → value. */
export function fillSecrets(text: string, values: Map<string, string>): { text: string; used: string[] } {
  const used: string[] = [];
  const out = text.replace(TOKEN, (m, a, b, c) => {
    const name = a ?? b ?? c;
    const v = values.get(name);
    if (v === undefined) return m;
    if (!used.includes(name)) used.push(name);
    return v;
  });
  return { text: out, used };
}

/** fillSecrets through every string in a tool's arguments (for app actions like sending an email). */
export function fillSecretsDeep<T>(args: T, values: Map<string, string>): { args: T; used: string[] } {
  const used = new Set<string>();
  const walk = (x: any): any => {
    if (typeof x === 'string') { const r = fillSecrets(x, values); r.used.forEach((n) => used.add(n)); return r.text; }
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, walk(v)]));
    return x;
  };
  return { args: walk(args), used: [...used] };
}

/** Hide values again in what a tool sends back to the model. Short values (like "85") are left alone. */
export function hideSecrets(text: string, values: Map<string, string>): string {
  return maskSecrets(text, values);
}

async function sharedValues(userId: string): Promise<Map<string, string>> {
  // secretValues needs a Bot; an id no secret uses returns just the shared ones.
  return await secretValues(userId, '__shared__');
}

async function freeName(userId: string, botId: string | null, base: string): Promise<string> {
  const root = secretName(base);
  const taken = new Set((await db.prepare('SELECT name FROM secrets WHERE user_id=? AND (bot_id IS NOT DISTINCT FROM ? OR bot_id IS NULL)').all(userId, botId) as any[]).map((r) => r.name));
  if (!taken.has(root)) return root;
  for (let i = 2; ; i++) if (!taken.has(`${root}_${i}`)) return `${root}_${i}`;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
