import { db } from './db.js';
import { findSensitive, PERSONAL_KINDS } from './privacy-detect.js';
import { maskSecrets, saveSecret, secretName, secretValues } from './vault.js';
import type { HiddenRef } from './types.js';

/**
 * Keep sensitive details in a chat message away from the AI model. Each one is saved, encrypted, in the
 * Bot's keys (or reused if it is already there) and replaced in the message by "[secret NAME]". The
 * model only ever sees the name; tools fill in the value when they run.
 * `botId` null saves them for all Bots (used for group chats).
 */
export function protectMessage(userId: string, botId: string | null, text: string): { text: string; hidden: HiddenRef[] } {
  const known = botId ? secretValues(userId, botId) : sharedValues(userId);
  const hidden: HiddenRef[] = [];
  const cuts: { s: number; e: number; name: string }[] = [];

  for (const f of findSensitive(text)) {
    let name = [...known].find(([, v]) => v === f.value)?.[0];
    if (!name) {
      name = freeName(userId, botId, f.name);
      saveSecret(userId, { botId, name, value: f.value, service: cap(f.label), note: 'Kept private from a chat message' });
      known.set(name, f.value);
    }
    for (const [s, e] of f.spans) cuts.push({ s, e, name });
    if (!hidden.some((h) => h.name === name)) hidden.push({ name, label: f.label, ...(PERSONAL_KINDS.includes(f.kind) ? { personal: true } : {}) });
  }

  let out = text;
  for (const c of cuts.sort((a, b) => b.s - a.s)) out = out.slice(0, c.s) + `[secret ${c.name}]` + out.slice(c.e);

  // Long saved values typed again anywhere (a password pasted a second time). Short ones like "85"
  // are only hidden where they were found above, so ordinary numbers aren't touched.
  for (const [name, value] of known) {
    if (value.length >= 6 && out.includes(value)) {
      out = out.split(value).join(`[secret ${name}]`);
      if (!hidden.some((h) => h.name === name)) hidden.push({ name, label: 'saved key' });
    }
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

function sharedValues(userId: string): Map<string, string> {
  // secretValues needs a Bot; an id no secret uses returns just the shared ones.
  return secretValues(userId, '__shared__');
}

function freeName(userId: string, botId: string | null, base: string): string {
  const root = secretName(base);
  const taken = new Set((db.prepare('SELECT name FROM secrets WHERE user_id=? AND (bot_id IS ? OR bot_id IS NULL)').all(userId, botId) as any[]).map((r) => r.name));
  if (!taken.has(root)) return root;
  for (let i = 2; ; i++) if (!taken.has(`${root}_${i}`)) return `${root}_${i}`;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
