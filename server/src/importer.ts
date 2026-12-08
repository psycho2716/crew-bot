import { Hono } from 'hono';
import { Cron } from 'croner';
import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { appendRow, emitBot, toRoutine } from './store.js';
import { createBot } from './routes.js';
import { enqueue } from './agent/loop.js';
import { scheduleRoutine } from './routines.js';
import { catalog, connectedToolkits } from './composio.js';
import { providerFor } from './providers/store.js';
import { completeText } from './providers/adapt.js';
import { getUser, validTimezone } from './profile.js';
import { deleteSecret, listSecrets, saveSecret, secretName } from './vault.js';
import { reuseForStep, sameService } from './reuse.js';

/**
 * Import Bots from xAI's Grok Bot app. Grok Bot has no export, so each Bot describes itself: the user pastes
 * EXPORT_PROMPT into the Bot's chat and copies back one JSON block. That reply is parsed leniently here
 * (or converted by the user's AI provider when the Bot answered in prose), scrubbed of anything that looks
 * like a secret, previewed, and imported. Things that can't move automatically (app logins, API keys,
 * event-triggered routines, files) become a per-Bot setup checklist the user works through afterwards.
 */

export const EXPORT_FORMAT = 'grok-bot-export/1';

export const EXPORT_PROMPT = `I'm moving you to another app and need a complete, exact copy of your setup. Don't change anything on your side; just describe yourself.

Reply with ONE \`\`\`json code block and nothing else, in exactly this shape:

{
  "format": "${EXPORT_FORMAT}",
  "bot": {
    "name": "your name",
    "job": "your job title / role in a few words",
    "description": "one or two sentences on what you do",
    "instructions": "your standing instructions, word for word, complete",
    "personality": "your tone and style, if set",
    "thinkingEffort": "low | medium | high",
    "isPrimary": true or false,
    "avatar": { "shape": "", "color": "" }
  },
  "skills": [ { "name": "", "description": "", "body": "the FULL text of the skill, word for word", "shared": true or false } ],
  "memories": [ { "text": "one fact you remember about me or your job", "date": "YYYY-MM-DD if known" } ],
  "workLog": [ { "date": "YYYY-MM-DD", "summary": "what you worked on" } ],
  "routines": [ {
    "name": "", "prompt": "exactly what you do each time it runs",
    "trigger": "schedule or event",
    "cron": "5-field cron for schedules, e.g. 0 8 * * 1-5",
    "timezone": "IANA zone, e.g. America/New_York",
    "eventSource": "for event routines: Gmail, Slack, GitHub, webhook, ...",
    "eventDescription": "for event routines: what triggers it",
    "enabled": true or false
  } ],
  "apps": [ { "name": "connected app", "account": "which account (email/workspace), if known", "usedFor": "what you use it for" } ],
  "credentials": [ { "service": "service that needs a key or login", "kind": "api_key | login | token | other", "usedFor": "which skill or routine needs it", "envName": "suggested variable name, e.g. NOTION_API_KEY" } ],
  "files": [ { "path": "important file on your computer", "description": "" } ],
  "notes": "anything else about how you work that isn't covered above"
}

Rules:
- Be complete: include EVERY skill (full text), EVERY memory, EVERY routine and EVERY connected app. Don't summarise skills or instructions.
- NEVER include passwords, API keys, tokens or other secret values. Only name what is needed in "credentials".
- Use [] for empty lists and "" for unknown text. Valid JSON only: double quotes, no comments, no trailing commas.`;

// ---------- normalized shape ----------

export interface ImportRoutine {
  name: string; prompt: string; kind: 'schedule' | 'event';
  cron: string; timezone: string; eventSource: string; eventDescription: string; enabled: boolean;
  /** Why a schedule can't be used as-is (it becomes a setup step instead). */
  problem: string;
}
export interface ImportApp { name: string; account: string; usedFor: string; slug: string | null; logo: string | null }
export interface ImportCredential { service: string; kind: 'api_key' | 'login' | 'token' | 'other'; usedFor: string; envName: string }
export interface ImportBot {
  key: string;
  name: string; job: string; description: string; instructions: string; personality: string;
  effort: 'low' | 'medium' | 'high' | 'xhigh'; isPrimary: boolean; avatarShape: string; avatarColor: string;
  skills: { name: string; description: string; body: string }[];
  memories: { text: string; date: string }[];
  workLog: { date: string; text: string }[];
  routines: ImportRoutine[];
  apps: ImportApp[];
  credentials: ImportCredential[];
  files: { path: string; description: string }[];
  notes: string;
  warnings: string[];
}

// ---------- parsing ----------

/** Pull JSON values out of pasted text: ```json blocks first, otherwise every balanced top-level {...} / [...]. */
export function extractJsonChunks(text: string): string[] {
  const fenced = [...text.matchAll(/```(?:json|JSON)?\s*\n([\s\S]*?)```/g)].map((m) => m[1].trim()).filter((s) => /^[[{]/.test(s));
  if (fenced.length) return fenced;
  return bracketChunks(text);
}

/** Parse each chunk; `failed` = some chunk wasn't valid JSON. */
function readChunks(chunks: string[]): { raws: any[]; errors: string[]; failed: boolean } {
  const raws: any[] = [];
  const errors: string[] = [];
  for (const [i, chunk] of chunks.entries()) {
    try { raws.push(...botsIn(lenientParse(chunk))); }
    catch (e) { errors.push(`Block ${i + 1} isn’t valid JSON (${(e as Error).message.slice(0, 80)}). Ask the Bot to send it again as one json code block.`); }
  }
  return { raws, errors, failed: errors.length > 0 };
}

/** Top-level {…} / […] blocks found by matching brackets (strings are skipped). */
function bracketChunks(text: string): string[] {
  const out: string[] = [];
  let depth = 0, start = -1, inStr = false, esc = false, open = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') { if (depth > 0) inStr = true; continue; }
    if (depth === 0 && (ch === '{' || ch === '[')) { start = i; open = ch; depth = 1; continue; }
    if (depth > 0) {
      if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') { depth--; if (depth === 0) { const chunk = text.slice(start, i + 1); if (open === '{' || chunk.includes('{')) out.push(chunk); } }
    }
  }
  return out.filter((c) => c.length > 20);
}

/** JSON.parse that forgives what chat models typically get wrong. */
export function lenientParse(s: string): unknown {
  try { return JSON.parse(s); } catch { /* try fixes */ }
  const fixed = s
    .replace(/[“”]/g, '"').replace(/[‘’]/g, "'")
    .replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/,\s*([}\]])/g, '$1')
    .replace(/:\s*(true|false)\s+or\s+(true|false)/g, ': $1');
  return JSON.parse(fixed);
}

// Things that look like secrets. Values are removed before anything is stored or shown.
const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:sk|xai|pk|rk|sk-proj|sk-ant)-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g, /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, /\bntn_[A-Za-z0-9]{20,}/g, /\bsecret_[A-Za-z0-9]{24,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
];
const LABELLED_SECRET = /\b(password|passwd|pwd|passcode|api[ _-]?key|secret|token|bearer)\b(\s*(?:is|=|:)\s*)["'`]?([^\s"'`,;]{6,})/gi;

export function scrubSecrets(text: string): { text: string; found: number } {
  let found = 0;
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, () => { found++; return '[removed secret]'; });
  out = out.replace(LABELLED_SECRET, (m, label: string, sep: string, value: string) => {
    if (/^\$|^\[removed|^<|^your|^\{\{|^env|^process\./i.test(value) || /^[A-Z0-9_]+$/.test(value)) return m; // a placeholder or a variable name, not a value
    found++;
    return `${label}${sep}[removed secret]`;
  });
  return { text: out, found };
}

const SHAPES = ['blob', 'pebble', 'bean', 'egg', 'squircle', 'tablet', 'capsule', 'cylinder', 'hex', 'gem', 'crystal', 'wedge', 'shield', 'dome', 'arch', 'cloud', 'teardrop', 'leaf', 'square', 'sparkle', 'clover', 'flower', 'heart', 'house', 'star'];
const COLORS = ['black', 'brown', 'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'violet', 'magenta', 'gray'];

const str = (v: unknown, max = 20_000) => (typeof v === 'string' ? v : v == null ? '' : typeof v === 'object' ? '' : String(v)).trim().slice(0, max);
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : []);
const pick = (o: any, ...keys: string[]) => { for (const k of keys) if (o?.[k] != null && o[k] !== '') return o[k]; return undefined; };
const isoDate = (v: unknown) => { const s = str(v, 40); const d = s ? new Date(s) : null; return d && !isNaN(+d) ? d.toISOString().slice(0, 10) : ''; };

/** Turn one parsed export (any reasonable variant of the format) into an ImportBot. */
export function normalizeBot(raw: any, defaultTz: string): ImportBot {
  const b = raw?.bot && typeof raw.bot === 'object' ? { ...raw, ...raw.bot } : raw ?? {};
  const warnings: string[] = [];
  let scrubbed = 0;
  const clean = (v: unknown, max = 20_000) => { const r = scrubSecrets(str(v, max)); scrubbed += r.found; return r.text; };

  const effortRaw = str(pick(b, 'thinkingEffort', 'effort', 'reasoning')).toLowerCase();
  const effort = (['low', 'medium', 'high', 'xhigh'].includes(effortRaw) ? effortRaw : effortRaw.includes('max') || effortRaw.includes('extra') ? 'xhigh' : 'medium') as ImportBot['effort'];
  const avatar = b.avatar ?? {};

  const skills: ImportBot['skills'] = [];
  for (const s of arr(pick(raw, 'skills') ?? b.skills)) {
    const name = clean(typeof s === 'string' ? s.split('\n')[0] : pick(s, 'name', 'title'), 80) || `Skill ${skills.length + 1}`;
    const body = clean(typeof s === 'string' ? s : pick(s, 'body', 'content', 'text', 'instructions', 'steps'), 40_000);
    if (!body) { warnings.push(`Skill “${name}” came without its text, so it was left out. Ask the Bot for its full text.`); continue; }
    if (skills.some((x) => x.name.toLowerCase() === name.toLowerCase())) continue;
    skills.push({ name, description: clean(typeof s === 'object' ? pick(s, 'description', 'summary') : '', 300), body });
  }

  const memories = arr(pick(raw, 'memories', 'memory') ?? b.memories)
    .map((m) => ({ text: clean(typeof m === 'string' ? m : pick(m, 'text', 'memory', 'fact', 'content'), 2000), date: typeof m === 'object' ? isoDate(pick(m, 'date', 'createdAt', 'when')) : '' }))
    .filter((m) => m.text);

  const workLog = arr(pick(raw, 'workLog', 'worklog', 'log', 'history') ?? b.workLog)
    .map((w) => ({ date: typeof w === 'object' ? isoDate(pick(w, 'date', 'when')) : '', text: clean(typeof w === 'string' ? w : pick(w, 'summary', 'text', 'what'), 2000) }))
    .filter((w) => w.text);

  const routines: ImportRoutine[] = arr(pick(raw, 'routines', 'schedules') ?? b.routines).map((r, i) => {
    const triggerRaw = str(pick(r, 'trigger', 'type', 'kind')).toLowerCase();
    const cron = str(pick(r, 'cron', 'schedule', 'when'), 120);
    const eventSource = clean(pick(r, 'eventSource', 'source', 'app'), 80);
    const kind: ImportRoutine['kind'] = triggerRaw.includes('event') || (!!eventSource && !triggerRaw.includes('schedule')) ? 'event' : 'schedule';
    let tz = str(pick(r, 'timezone', 'timeZone', 'tz'), 64) || defaultTz;
    if (!validTimezone(tz)) { warnings.push(`Routine “${str(r?.name) || i + 1}” had an unknown time zone (${tz}); using ${defaultTz}.`); tz = defaultTz; }
    let problem = '';
    if (kind === 'schedule') {
      if (!cron) problem = 'No schedule was given.';
      else try { new Cron(cron, { paused: true, timezone: tz }); } catch { problem = `“${cron}” isn’t a cron schedule this app can run.`; }
    }
    return {
      name: clean(pick(r, 'name', 'title'), 80) || `Routine ${i + 1}`,
      prompt: clean(pick(r, 'prompt', 'action', 'instructions', 'what', 'description'), 8000),
      kind, cron, timezone: tz, eventSource,
      eventDescription: clean(pick(r, 'eventDescription', 'event', 'triggerDescription', 'condition'), 500),
      enabled: r?.enabled !== false, problem,
    };
  }).filter((r) => r.prompt || r.kind === 'event');

  const apps: ImportApp[] = [];
  for (const a of arr(pick(raw, 'apps', 'connectedApps', 'connectors', 'integrations') ?? b.apps)) {
    const name = clean(typeof a === 'string' ? a : pick(a, 'name', 'app', 'service'), 80);
    if (!name || apps.some((x) => x.name.toLowerCase() === name.toLowerCase())) continue;
    apps.push({ name, account: clean(typeof a === 'object' ? pick(a, 'account', 'email', 'workspace') : '', 120), usedFor: clean(typeof a === 'object' ? pick(a, 'usedFor', 'purpose', 'use') : '', 300), slug: null, logo: null });
  }

  const credentials: ImportCredential[] = [];
  for (const c of arr(pick(raw, 'credentials', 'secrets', 'keys', 'logins') ?? b.credentials)) {
    const service = clean(typeof c === 'string' ? c : pick(c, 'service', 'name', 'for'), 80);
    if (!service) continue;
    const kindRaw = str(typeof c === 'object' ? pick(c, 'kind', 'type') : '').toLowerCase();
    const kind: ImportCredential['kind'] = kindRaw.includes('login') || kindRaw.includes('password') ? 'login' : kindRaw.includes('token') ? 'token' : kindRaw.includes('key') || !kindRaw ? 'api_key' : 'other';
    const envName = secretName(str(typeof c === 'object' ? pick(c, 'envName', 'env', 'variable') : '') || `${service}_${kind === 'login' ? 'LOGIN' : kind === 'token' ? 'TOKEN' : 'API_KEY'}`);
    if (credentials.some((x) => x.envName === envName)) continue;
    credentials.push({ service, kind, usedFor: clean(typeof c === 'object' ? pick(c, 'usedFor', 'purpose') : '', 300), envName });
  }
  if (scrubbed) {
    warnings.push(`Removed ${scrubbed} value${scrubbed === 1 ? '' : 's'} that looked like a password or key. Keys are never imported; you can add them in the setup steps.`);
    if (!credentials.length) credentials.push({ service: 'Key that was removed from the export', kind: 'other', usedFor: 'Look for “[removed secret]” in the skills or instructions', envName: 'IMPORTED_SECRET' });
  }

  const files = arr(pick(raw, 'files', 'library') ?? b.files)
    .map((f) => ({ path: clean(typeof f === 'string' ? f : pick(f, 'path', 'name', 'file'), 400), description: clean(typeof f === 'object' ? pick(f, 'description', 'about') : '', 300) }))
    .filter((f) => f.path);

  const name = clean(pick(b, 'name', 'botName'), 60) || 'Imported Bot';
  if (!str(pick(b, 'instructions', 'standingInstructions', 'systemPrompt', 'prompt'))) warnings.push('No standing instructions came through. If the Bot has some, ask it again for them word for word.');

  return {
    key: newId('imp'),
    name,
    job: clean(pick(b, 'job', 'role', 'label', 'title'), 80),
    description: clean(pick(b, 'description', 'about', 'summary'), 600),
    instructions: clean(pick(b, 'instructions', 'standingInstructions', 'systemPrompt', 'prompt'), 30_000),
    personality: clean(pick(b, 'personality', 'tone', 'style'), 4000),
    effort,
    isPrimary: b.isPrimary === true,
    avatarShape: [str(avatar.shape), str(b.avatarShape)].map((x) => x.toLowerCase()).find((x) => SHAPES.includes(x)) ?? '',
    avatarColor: [str(avatar.color), str(b.avatarColor)].map((x) => x.toLowerCase()).find((x) => COLORS.includes(x)) ?? '',
    skills, memories, workLog, routines, apps, credentials, files,
    notes: clean(pick(raw, 'notes', 'other') ?? b.notes, 8000),
    warnings,
  };
}

/** Exports usually hold one Bot; accept {bots:[...]} and arrays too. */
function botsIn(value: unknown): any[] {
  if (Array.isArray(value)) return value.flatMap(botsIn);
  if (value && typeof value === 'object') {
    const v = value as any;
    if (Array.isArray(v.bots)) return v.bots;
    if (v.bot || v.name || v.instructions || v.skills) return [v];
  }
  return [];
}

const CONVERT_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['bots'],
  properties: { bots: { type: 'array', items: { type: 'object' } } },
};

/** Parse whatever the user pasted. Prose replies (no JSON) are converted by the user's AI provider. */
export async function parseExports(userId: string, text: string): Promise<{ bots: ImportBot[]; errors: string[] }> {
  const errors: string[] = [];
  const tz = getUser(userId)?.timezone || 'UTC';
  let raws: any[] = [];
  // A whole export file (or a pasted one without fences) is read as-is: its skills often contain ``` fences.
  const whole = text.trim();
  if (/^[[{]/.test(whole)) { try { raws = botsIn(JSON.parse(whole)); } catch { /* not one JSON document */ } }
  if (!raws.length) {
    const fromFences = readChunks(extractJsonChunks(text));
    // Fences inside the JSON (code in skills) split it into pieces that don't parse: match brackets instead.
    const fromBrackets = fromFences.failed ? readChunks(bracketChunks(text)) : null;
    const best = fromBrackets && fromBrackets.raws.length > fromFences.raws.length ? fromBrackets : fromFences;
    raws = best.raws;
    errors.push(...best.errors);
  }
  if (!raws.length && text.trim().length > 40) {
    // The Bot answered in plain text: let the user's model map it onto the export format.
    try {
      const out = await completeText(
        providerFor(userId),
        `Convert a Grok Bot's description of itself into JSON for import. Output {"bots":[...]} where each item follows this format exactly:\n${EXPORT_PROMPT.slice(EXPORT_PROMPT.indexOf('{'), EXPORT_PROMPT.indexOf('Rules:'))}\nCopy instructions and skill text word for word; never invent anything that isn't in the text. Never include secret values.`,
        text.slice(0, 60_000),
        { json: { name: 'grok_bot_import', schema: CONVERT_SCHEMA }, timeoutMs: 120_000 },
      );
      raws.push(...botsIn(lenientParse(out)));
      if (raws.length) errors.push('No JSON was found, so the text was converted with your AI provider. Check the preview carefully.');
    } catch (e) {
      const msg = /timed? ?out/i.test(String((e as Error)?.message ?? e)) ? 'your AI provider took too long to convert it' : (e as Error).message.slice(0, 160);
      errors.push(`Couldn’t read that as a Bot export: ${msg}. Ask the Bot to send its setup again as one json code block.`);
    }
  }
  const bots = raws.map((r) => normalizeBot(r, tz));
  await matchApps(bots);
  return { bots, errors };
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Link app names to connectors in the catalog, so setup can offer a one-click Connect. */
async function matchApps(bots: ImportBot[]) {
  if (!bots.some((b) => b.apps.length)) return;
  let items: { slug: string; name: string; logo?: string | null }[] = [];
  try { items = await catalog() as any; } catch { return; }
  const bySlug = new Map(items.map((t) => [norm(t.slug), t]));
  const byName = new Map(items.map((t) => [norm(t.name), t]));
  const ALIASES: Record<string, string> = { googlecalendar: 'googlecalendar', gcal: 'googlecalendar', calendar: 'googlecalendar', gdrive: 'googledrive', drive: 'googledrive', outlookmail: 'outlook', microsoftoutlook: 'outlook', teams: 'microsoftteams', x: 'twitter' };
  for (const b of bots) for (const a of b.apps) {
    const n = norm(a.name);
    const t = byName.get(n) ?? bySlug.get(n) ?? bySlug.get(ALIASES[n] ?? '') ?? byName.get(ALIASES[n] ?? '')
      ?? items.find((x) => n.length > 3 && (norm(x.name).startsWith(n) || n.startsWith(norm(x.name)) && norm(x.name).length > 3));
    if (t) { a.slug = t.slug; a.logo = (t as any).logo ?? null; }
  }
}

// ---------- setup checklist ----------

db.exec(`
CREATE TABLE IF NOT EXISTS import_setup (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  sort INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS import_setup_bot ON import_setup(bot_id, status);
`);

export type SetupKind = 'app' | 'credential' | 'routine_event' | 'routine_fix' | 'file' | 'note';
export interface SetupItem { id: string; botId: string; kind: SetupKind; title: string; detail: any; status: 'pending' | 'done' | 'skipped' }

function addSetup(userId: string, botId: string, kind: SetupKind, title: string, detail: object, sort: number) {
  db.prepare('INSERT INTO import_setup(id,user_id,bot_id,kind,title,detail,sort,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(newId('setup'), userId, botId, kind, title.slice(0, 200), JSON.stringify(detail), sort, now(), now());
}

const toItem = (r: any): SetupItem => ({ id: r.id, botId: r.bot_id, kind: r.kind, title: r.title, detail: JSON.parse(r.detail || '{}'), status: r.status });

export async function setupItems(userId: string, botId?: string): Promise<SetupItem[]> {
  const rows = (botId
    ? db.prepare('SELECT * FROM import_setup WHERE user_id=? AND bot_id=? ORDER BY sort, created_at').all(userId, botId)
    : db.prepare('SELECT * FROM import_setup WHERE user_id=? ORDER BY bot_id, sort, created_at').all(userId)) as any[];
  const items = rows.map(toItem);
  reuseSaved(userId, items);
  // App steps finish themselves once the app is connected (here or anywhere else in the app).
  const pendingApps = items.filter((i) => i.kind === 'app' && i.status === 'pending' && i.detail.slug);
  if (pendingApps.length) {
    const connected = await connectedToolkits(userId).catch(() => new Set<string>());
    for (const i of pendingApps) if (connected.has(i.detail.slug)) { i.status = 'done'; setStatus(userId, i.id, 'done'); }
  }
  return items;
}

/** Finish key and login steps the user already answered for another Bot (or saved by hand). */
function reuseSaved(userId: string, items: SetupItem[]) {
  for (const i of items) {
    if (i.status !== 'pending') continue;
    const r = reuseForStep(userId, i.botId, i.kind, i.detail);
    if (r) {
      i.status = 'done';
      i.detail = { ...i.detail, reused: r };
      db.prepare("UPDATE import_setup SET status='done', detail=?, updated_at=? WHERE id=? AND user_id=?").run(JSON.stringify(i.detail), now(), i.id, userId);
      continue;
    }
    // "I don't have it" for the same key on another Bot carries over, so it isn't asked again.
    const prev = skippedElsewhere(userId, i);
    if (prev) {
      i.status = 'skipped';
      i.detail = { ...i.detail, carried: prev };
      db.prepare("UPDATE import_setup SET status='skipped', detail=?, updated_at=? WHERE id=? AND user_id=?").run(JSON.stringify(i.detail), now(), i.id, userId);
    }
  }
}

/** The Bot where the user already said they don't have this key or login, if any. */
function skippedElsewhere(userId: string, i: SetupItem): string | null {
  if (i.kind !== 'credential' || i.detail.noReuse) return null;
  const rows = db.prepare("SELECT s.detail, s.kind, b.name FROM import_setup s JOIN bots b ON b.id=s.bot_id WHERE s.user_id=? AND s.bot_id<>? AND s.status='skipped' AND s.kind='credential'").all(userId, i.botId) as any[];
  const env = String(i.detail.envName ?? '').toUpperCase();
  for (const r of rows) {
    const d = JSON.parse(r.detail || '{}');
    if (d.carried) continue; // only the user's own answers, not ones carried over
    const sameEnv = env && String(d.envName ?? '').toUpperCase() === env;
    if (sameEnv || sameService(String(i.detail.service ?? ''), String(d.service ?? ''))) return r.name;
  }
  return null;
}

function setStatus(userId: string, id: string, status: SetupItem['status']) {
  return db.prepare('UPDATE import_setup SET status=?, updated_at=? WHERE id=? AND user_id=?').run(status, now(), id, userId).changes > 0;
}

// ---------- import ----------

export interface ImportResult { botId: string; name: string; counts: Record<string, number>; pendingSetup: number }

export function importBot(userId: string, b: ImportBot, opts: { enableRoutines: boolean }): ImportResult {
  const instructions = [b.instructions, b.personality ? `## Personality\n${b.personality}` : '', b.notes ? `## Notes from your previous setup\n${b.notes}` : '']
    .filter(Boolean).join('\n\n');
  const hasPrimary = !!db.prepare('SELECT 1 FROM bots WHERE user_id=? AND is_primary=1').get(userId);
  const bot = createBot(userId, {
    name: b.name, label: b.job, description: b.description, instructions,
    avatarShape: b.avatarShape || undefined, avatarColor: b.avatarColor || undefined,
    isPrimary: b.isPrimary && !hasPrimary,
  });
  const botId = bot.id;
  const t = now();
  const tx = db.transaction(() => {
    db.prepare('UPDATE bots SET effort=? WHERE id=?').run(b.effort, botId);
    const insSkill = db.prepare('INSERT INTO skills(id,bot_id,name,body,description,created_at,updated_at) VALUES (?,?,?,?,?,?,?)');
    for (const s of b.skills) insSkill.run(newId('skill'), botId, s.name, s.body, s.description, t, t);
    const insMem = db.prepare("INSERT INTO memories(id,bot_id,text,created_at,source) VALUES (?,?,?,?,'import')");
    for (const m of b.memories) insMem.run(newId('mem'), botId, m.text, m.date ? Date.parse(m.date) || t : t);
    for (const w of b.workLog) insMem.run(newId('mem'), botId, `Work log${w.date ? ` (${w.date})` : ''}: ${w.text}`, w.date ? Date.parse(w.date) || t : t);
  });
  tx();

  let sort = 0;
  let routinesMade = 0;
  for (const r of b.routines) {
    if (r.kind === 'schedule' && !r.problem) {
      const id = newId('rt');
      const on = opts.enableRoutines && r.enabled;
      db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,?,?)').run(id, botId, r.name, r.prompt, r.cron, r.timezone, on ? 1 : 0, t);
      if (on) scheduleRoutine(toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(id)));
      routinesMade++;
    } else if (r.kind === 'event') {
      addSetup(userId, botId, 'routine_event', `Rebuild the “${r.name}” routine`, { name: r.name, prompt: r.prompt, source: r.eventSource, event: r.eventDescription, timezone: r.timezone }, sort++);
    } else {
      addSetup(userId, botId, 'routine_fix', `Fix the schedule of “${r.name}”`, { name: r.name, prompt: r.prompt, schedule: r.cron, timezone: r.timezone, problem: r.problem }, sort++);
    }
  }
  for (const a of b.apps) addSetup(userId, botId, 'app', `Connect ${a.name}`, a, sort++);
  for (const c of b.credentials) addSetup(userId, botId, 'credential', c.kind === 'login' ? `Add your ${c.service} login` : `Add your ${c.service} key`, c, sort++);
  if (b.files.length) addSetup(userId, botId, 'file', `Bring over ${b.files.length} file${b.files.length === 1 ? '' : 's'}`, { files: b.files }, sort++);
  for (const w of b.warnings) addSetup(userId, botId, 'note', w, {}, sort++);
  // Keys and logins already given for an earlier Bot are reused instead of asked for again.
  reuseSaved(userId, (db.prepare("SELECT * FROM import_setup WHERE bot_id=? AND status='pending'").all(botId) as any[]).map(toItem));

  appendRow(botId, 'event', { type: 'event', event: 'imported', text: `Imported from Grok Bot: ${b.skills.length} skills, ${b.memories.length + b.workLog.length} memories, ${routinesMade} routines${routinesMade && !opts.enableRoutines ? ' (paused)' : ''}` });
  emitBot(botId);
  hub.emit(userId, { type: 'routines', botId });
  hub.emit(userId, { type: 'memories', botId });
  hub.emit(userId, { type: 'roster' });
  const pending = (db.prepare("SELECT COUNT(*) n FROM import_setup WHERE bot_id=? AND status='pending'").get(botId) as any).n;
  return { botId, name: bot.name, counts: { skills: b.skills.length, memories: b.memories.length + b.workLog.length, routines: routinesMade }, pendingSetup: pending };
}

/** Send the Bot a chat message asking it to do a setup step itself (e.g. rebuild an event routine). */
function askBot(botId: string, text: string) {
  appendRow(botId, 'message', { type: 'message', role: 'user', text });
  enqueue(botId, { type: 'user', text } as any);
}

// ---------- routes ----------

export const importApi = new Hono<AuthVars>();
importApi.use('*', requireUser);

const MAX_PASTE = 2_000_000;

importApi.get('/grok/prompt', (c) => c.json({ prompt: EXPORT_PROMPT, format: EXPORT_FORMAT }));

importApi.post('/grok/parse', async (c) => {
  const { text } = await c.req.json<{ text?: string }>().catch(() => ({} as { text?: string }));
  if (!text?.trim()) return c.json({ error: 'Paste at least one export first' }, 400);
  if (text.length > MAX_PASTE) return c.json({ error: 'That’s too much text at once. Import a few Bots at a time.' }, 413);
  const r = await parseExports(c.get('user').id, text);
  if (!r.bots.length) return c.json({ error: r.errors[0] ?? 'No Bot export found in that text', errors: r.errors }, 422);
  return c.json(r);
});

importApi.post('/grok/commit', async (c) => {
  const user = c.get('user');
  const body = await c.req.json<{ bots?: any[]; enableRoutines?: boolean }>().catch(() => null);
  const list = Array.isArray(body?.bots) ? body!.bots.slice(0, 50) : [];
  if (!list.length) return c.json({ error: 'Nothing to import' }, 400);
  const tz = getUser(user.id)?.timezone || 'UTC';
  const results: ImportResult[] = [];
  for (const raw of list) {
    // Re-check everything the browser sends back: same parser, same secret scrub.
    const b = normalizeBot(raw, tz);
    b.apps = b.apps.map((a, i) => ({ ...a, slug: typeof raw?.apps?.[i]?.slug === 'string' ? raw.apps[i].slug.slice(0, 80) : null, logo: null }));
    // Warnings from the preview (e.g. a skill that was dropped) only exist on the first pass; keep them.
    for (const w of Array.isArray(raw?.warnings) ? raw.warnings : []) if (typeof w === 'string' && !b.warnings.includes(w)) b.warnings.push(scrubSecrets(w.slice(0, 400)).text);
    try { results.push(importBot(user.id, b, { enableRoutines: !!body?.enableRoutines })); }
    catch (e) { console.warn('[import] failed', (e as Error).message); return c.json({ error: `Couldn’t import ${b.name}: ${(e as Error).message}`, imported: results }, 500); }
  }
  return c.json({ imported: results });
});

importApi.get('/setup', async (c) => {
  const user = c.get('user');
  const botId = c.req.query('botId') || undefined;
  return c.json({ items: await setupItems(user.id, botId), secrets: botId ? listSecrets(user.id, botId) : [] });
});

importApi.post('/setup/:id', async (c) => {
  const user = c.get('user');
  const { action } = await c.req.json<{ action?: string }>().catch(() => ({} as { action?: string }));
  const row = db.prepare('SELECT * FROM import_setup WHERE id=? AND user_id=?').get(c.req.param('id'), user.id) as any;
  if (!row) return c.json({ error: 'not found' }, 404);
  const item = toItem(row);
  if (action === 'skip') setStatus(user.id, item.id, 'skipped');
  else if (action === 'done') setStatus(user.id, item.id, 'done');
  else if (action === 'reopen') {
    // Undoing a reused key means "ask me": don't reuse it again for this step.
    if (item.detail?.reused || item.detail?.carried) db.prepare('UPDATE import_setup SET detail=? WHERE id=?').run(JSON.stringify({ ...item.detail, reused: undefined, carried: undefined, noReuse: true }), item.id);
    setStatus(user.id, item.id, 'pending');
  }
  else if (action === 'ask_bot') {
    const d = item.detail;
    if (item.kind === 'routine_event') askBot(item.botId, `I imported you from Grok Bot. Please recreate this event-triggered routine here with create_event_routine (use list_event_triggers to find the right trigger${d.source ? ` for ${d.source}` : ''}). If the app it needs isn't connected, ask me to connect it.\n\nName: ${d.name}\nTrigger: ${d.event || d.source || 'see below'}\nWhat to do each time:\n${d.prompt}`);
    else if (item.kind === 'routine_fix') askBot(item.botId, `I imported you from Grok Bot. Please recreate this routine with create_routine, turning the schedule into a 5-field cron expression${d.timezone ? ` in ${d.timezone}` : ''}.\n\nName: ${d.name}\nSchedule as described: ${d.schedule || '(none given; ask me)'}\nWhat to do each time:\n${d.prompt}`);
    else if (item.kind === 'file') askBot(item.botId, `I imported you from Grok Bot. These files lived on your old computer; I'll upload the ones I still have. Tell me which of them matter most for your work:\n${(d.files ?? []).map((f: any) => `- ${f.path}${f.description ? `: ${f.description}` : ''}`).join('\n')}`);
    else return c.json({ error: 'The Bot can’t do this step itself' }, 400);
    setStatus(user.id, item.id, 'done');
  } else return c.json({ error: 'Unknown action' }, 400);
  return c.json({ items: await setupItems(user.id, item.botId) });
});

// Keys and logins (the vault). Values go in, never come back out.
importApi.get('/secrets', (c) => c.json({ secrets: listSecrets(c.get('user').id, c.req.query('botId') || undefined) }));

importApi.post('/secrets', async (c) => {
  const user = c.get('user');
  const b = await c.req.json<{ botId?: string | null; name?: string; value?: string; service?: string; note?: string; setupId?: string }>().catch(() => null);
  if (!b?.name || !b.value) return c.json({ error: 'Give it a name and a value' }, 400);
  if (b.botId && !db.prepare('SELECT 1 FROM bots WHERE id=? AND user_id=?').get(b.botId, user.id)) return c.json({ error: 'not found' }, 404);
  try {
    const secret = saveSecret(user.id, { botId: b.botId || null, name: b.name, value: b.value, service: b.service, note: b.note });
    if (b.setupId) setStatus(user.id, b.setupId, 'done');
    return c.json({ secret });
  } catch (e) { return c.json({ error: (e as Error).message }, 400); }
});

importApi.delete('/secrets/:id', (c) => (deleteSecret(c.get('user').id, c.req.param('id')) ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404)));

