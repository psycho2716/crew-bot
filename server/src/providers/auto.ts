import { db, now } from '../db.js';
import { providerFor, type ResolvedProvider } from './store.js';

/**
 * "Auto" model choice for a Bot. Each turn is sorted into a tier from what is being asked:
 *   fast      greetings, thanks, quick factual questions
 *   standard  everyday work (the account's default model)
 *   powerful  research, analysis, code, long or multi-part requests, attachments, multi-step computer work
 * The tiers map to models the user picks in Settings → AI provider; until they do, Fast and Powerful
 * are guessed from the provider's model list. Sorting is rule-based, so it adds no extra AI call or delay.
 *
 * "Free models only" keeps every tier on models that cost nothing: models that run on the user's own
 * computer, models the provider tags or prices as free, and providers with a free tier. The user can
 * add or remove models from that list. While it is on, Auto never falls back to a paid model.
 */

export const AUTO_MODEL = 'auto';
export type Tier = 'fast' | 'standard' | 'powerful';

db.exec(`
CREATE TABLE IF NOT EXISTS model_routing (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  fast TEXT NOT NULL DEFAULT '',
  powerful TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
`);
{
  const cols = new Set((db.prepare('PRAGMA table_info(model_routing)').all() as any[]).map((c) => c.name));
  if (!cols.has('standard')) db.exec(`ALTER TABLE model_routing ADD COLUMN standard TEXT NOT NULL DEFAULT ''`);
  if (!cols.has('free_only')) db.exec('ALTER TABLE model_routing ADD COLUMN free_only INTEGER NOT NULL DEFAULT 0');
  // JSON array of model ids the user counts as free; NULL = the detected list.
  if (!cols.has('free_list')) db.exec('ALTER TABLE model_routing ADD COLUMN free_list TEXT');
}

// ---------- the provider's models ----------

const listCache = new Map<string, { at: number; models: string[]; free: Record<string, string> }>();

/** Model ids the provider lists, and which of them it marks as free (cached 10 minutes). */
export async function listModelInfo(userId: string, p: ResolvedProvider, refresh = false): Promise<{ models: string[]; free: Record<string, string> }> {
  const key = `${userId}\n${p.baseURL}`;
  const hit = listCache.get(key);
  if (hit && !refresh && Date.now() - hit.at < 10 * 60_000) return hit;
  const ids: string[] = [];
  const free: Record<string, string> = {};
  for await (const m of (await p.client.models.list({ timeout: 15_000 } as any)) as any) {
    if (!m?.id) continue;
    const id = String(m.id);
    ids.push(id);
    const why = freeReason(p.baseURL, id, m);
    if (why) free[id] = why;
    if (ids.length >= 2000) break;
  }
  const out = { at: Date.now(), models: [...new Set(ids)].sort(), free };
  listCache.set(key, out);
  return out;
}

/** Model ids the provider lists (cached 10 minutes). */
export async function listModels(userId: string, p: ResolvedProvider, refresh = false): Promise<string[]> {
  return (await listModelInfo(userId, p, refresh)).models;
}

// ---------- free models ----------

/** Servers on this computer or the local network: Ollama, LM Studio, vLLM… nothing is billed. */
export function isLocalURL(baseURL: string): boolean {
  let host = '';
  try { host = new URL(baseURL).hostname.toLowerCase().replace(/^\[|\]$/g, ''); } catch { return false; }
  return host === 'localhost' || host === '::1' || host === '0.0.0.0' || host === 'host.docker.internal' || host.endsWith('.localhost') || host.endsWith('.local')
    || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
}

/** Providers whose API has a free, rate-limited tier on every account. */
const FREE_TIER_HOSTS: Record<string, string> = {
  'integrate.api.nvidia.com': 'NVIDIA free developer tier',
  'api.groq.com': 'Groq free tier',
};

/** Why a model costs nothing, or null if it may be billed. */
function freeReason(baseURL: string, id: string, raw?: any): string | null {
  if (isLocalURL(baseURL)) return 'runs on your computer';
  if (/:free$/i.test(id)) return 'marked free by the provider';
  const pr = raw?.pricing;
  if (pr && typeof pr === 'object' && 'prompt' in pr) {
    // Every listed price must be exactly 0 (OpenRouter uses -1 for "varies", which may be billed).
    const vals = ['prompt', 'completion', 'request', 'image'].map((k) => pr[k]).filter((v) => v !== undefined && v !== null && v !== '');
    return vals.length && vals.every((v) => Number(v) === 0) ? 'priced at $0' : null;
  }
  let host = '';
  try { host = new URL(baseURL).hostname.toLowerCase(); } catch { /* ignore */ }
  return FREE_TIER_HOSTS[host] ?? null;
}

/** Models that aren't chat models: embeddings, speech, safety classifiers, detectors, code completion. */
const NOT_CHAT = /embed|rerank|retriev|whisper|tts|speech|audio|asr|guard|safety|shield|detector|detect|gliner|pii|starcoder|codegen|santacoder|clip|vision-encoder|ocr|parse|reward|image|video|diffusion|flux|sdxl|kosmos|deplot|paligemma|nemoretriever|bge|e5-|nv-embed|moderation|translate|riva|cosmos|calibration|ising|decider|classif|topic-control|nemoguard/i;
const FAST_WORDS = /(^|[-_/.])(flash|mini|haiku|nano|lite|small|instant|fast|turbo|air|tiny|lightning|bolt|swift|speed|8b|7b|9b|12b|14b)([-_.]|$)/i;
const POWER_WORDS = /(^|[-_/.])(pro|large|opus|ultra|max|reasoning|thinking|r1|super|plus|sonnet|405b|235b|671b|480b|253b|120b|70b|72b)([-_.]|$)/i;

/** Parameter count in billions from a name like "llama-3.3-70b" or "mistral-large-4-1t-a52b". */
function sizeOf(id: string): number | null {
  const m = id.toLowerCase().match(/(?:^|[-_/])(\d+(?:\.\d+)?)([bt])(?=$|[-_.])/);
  if (!m) return null;
  return Number(m[1]) * (m[2] === 't' ? 1000 : 1);
}
const vendor = (id: string) => (id.includes('/') ? id.split('/')[0] : '');

/** Best guesses for the Fast and Powerful tiers on this provider. Either may be '' (use the default). */
export function guessTiers(models: string[], defaultModel: string): { fast: string; powerful: string } {
  const chat = models.filter((m) => !NOT_CHAT.test(m));
  const sameVendor = (m: string) => (vendor(m) && vendor(m) === vendor(defaultModel) ? 1 : 0);
  const rank = (list: string[], score: (m: string) => number) => [...list].sort((a, b) => score(b) - score(a) || a.localeCompare(b))[0] ?? '';

  // Fast: small but still capable with tools (7B+), named fast, close to the default's family.
  const fastPool = chat.filter((m) => m !== defaultModel && (FAST_WORDS.test(m) || ((sizeOf(m) ?? 0) >= 7 && (sizeOf(m) ?? 999) <= 35)) && !POWER_WORDS.test(m) && (sizeOf(m) ?? 7) >= 7);
  // Reasoning models think before answering, which defeats the point of a quick tier.
  const fast = rank(fastPool, (m) => sameVendor(m) * 4 + (FAST_WORDS.test(m) ? 2 : 0) + ((sizeOf(m) ?? 0) >= 7 ? 1 : 0) - (/reasoning|thinking|-r1/i.test(m) ? 3 : 0));

  // Powerful: named big, or the largest model listed.
  const powerPool = chat.filter((m) => m !== defaultModel && (POWER_WORDS.test(m) || (sizeOf(m) ?? 0) >= 100) && !FAST_WORDS.test(m));
  const powerful = rank(powerPool, (m) => sameVendor(m) * 4 + (POWER_WORDS.test(m) ? 2 : 0) + Math.min(3, Math.log10(Math.max(1, sizeOf(m) ?? 1))));
  return { fast, powerful };
}

// ---------- settings ----------

export interface Routing {
  fast: string;
  powerful: string;
  /** Only used with free models only, when the account default isn't free. '' = pick one. */
  standard: string;
  freeOnly: boolean;
  /** Models the user counts as free; null = the detected list. */
  freeList: string[] | null;
}

export function getRouting(userId: string): Routing {
  const r = db.prepare('SELECT fast, powerful, standard, free_only, free_list FROM model_routing WHERE user_id=?').get(userId) as any;
  let freeList: string[] | null = null;
  try { const v = r?.free_list ? JSON.parse(r.free_list) : null; if (Array.isArray(v)) freeList = v.map(String); } catch { /* ignore */ }
  return { fast: r?.fast ?? '', powerful: r?.powerful ?? '', standard: r?.standard ?? '', freeOnly: !!r?.free_only, freeList };
}

export function setRouting(userId: string, r: Partial<Routing>) {
  const cur = getRouting(userId);
  const clean = (v: unknown, d: string) => (v === undefined ? d : String(v ?? '').trim().slice(0, 200));
  const list = r.freeList === undefined ? cur.freeList
    : r.freeList === null ? null
    : [...new Set((Array.isArray(r.freeList) ? r.freeList : []).map((m) => String(m).trim().slice(0, 200)).filter(Boolean))].slice(0, 2000);
  db.prepare(`INSERT INTO model_routing(user_id, fast, powerful, standard, free_only, free_list, updated_at) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET fast=excluded.fast, powerful=excluded.powerful, standard=excluded.standard,
      free_only=excluded.free_only, free_list=excluded.free_list, updated_at=excluded.updated_at`)
    .run(userId, clean(r.fast, cur.fast), clean(r.powerful, cur.powerful), clean(r.standard, cur.standard),
      (r.freeOnly === undefined ? cur.freeOnly : !!r.freeOnly) ? 1 : 0, list ? JSON.stringify(list) : null, now());
}

/** Thrown when free models only is on and there is no free model to use. Never falls back to a paid one. */
export class NoFreeModelError extends Error {
  readonly noFreeModel = true;
  constructor(providerName: string) {
    super(`Auto is set to free models only, but no free model was found on ${providerName}. Add free models in Settings → AI provider → Auto, or turn off "Free models only".`);
  }
}

export interface FreeModels {
  /** Free chat models (what Auto may use). */
  models: string[];
  /** Why each detected model is free. */
  detected: Record<string, string>;
  /** False when the provider couldn't list its models. */
  listed: boolean;
}

/** The free chat models for this account: the user's list, else the detected ones. */
export async function freeModels(userId: string, p: ResolvedProvider, routing = getRouting(userId)): Promise<FreeModels> {
  let info: { models: string[]; free: Record<string, string> } | null = null;
  try { info = await listModelInfo(userId, p); } catch { /* provider can't list models */ }
  const detected: Record<string, string> = { ...(info?.free ?? {}) };
  // A local server that can't list models: the model it is set to is still free.
  if (!info && isLocalURL(p.baseURL)) detected[p.model] = 'runs on your computer';
  const chat = (m: string) => !NOT_CHAT.test(m);
  const models = (routing.freeList ?? Object.keys(detected)).filter(chat).sort();
  return { models, detected, listed: !!info };
}

/** Every model to label "free" in model lists, with why: the user's list if they edited it, else the detected one. */
export async function freeLabels(userId: string, p: ResolvedProvider): Promise<Record<string, string>> {
  const routing = getRouting(userId);
  const { detected } = await freeModels(userId, p, routing);
  if (!routing.freeList) return detected;
  return Object.fromEntries(routing.freeList.map((m) => [m, detected[m] ?? 'you marked it free']));
}

/** Free models in a raw /models listing, for a provider that isn't saved yet. */
export function freeInListing(baseURL: string, raw: any[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of raw) { const id = m?.id ? String(m.id) : ''; const why = id && freeReason(baseURL, id, m); if (why) out[id] = why; }
  return out;
}

/** The model for each tier: the user's choice, else the guess, else the account default. */
export async function tierModels(userId: string, p: ResolvedProvider): Promise<Record<Tier, string> & { guessed: Routing; freeOnly: boolean; free?: FreeModels }> {
  const chosen = getRouting(userId);
  if (chosen.freeOnly) return freeTierModels(userId, p, chosen);
  let guessed = { fast: '', powerful: '' };
  if (!chosen.fast || !chosen.powerful) {
    try { guessed = guessTiers(await listModels(userId, p), p.model); } catch { /* provider can't list models */ }
  }
  return {
    fast: chosen.fast || guessed.fast || p.model,
    standard: p.model,
    powerful: chosen.powerful || guessed.powerful || p.model,
    guessed: { ...chosen, ...guessed, standard: '' },
    freeOnly: false,
  };
}

/** Tiers drawn only from free models. Throws NoFreeModelError when there are none. */
async function freeTierModels(userId: string, p: ResolvedProvider, chosen: Routing) {
  const free = await freeModels(userId, p, chosen);
  const pool = free.models;
  if (!pool.length) throw new NoFreeModelError(p.name);
  const ok = (m: string) => !!m && pool.includes(m);
  const g = guessTiers(pool, p.model);
  // Standard: the account default when it is free, else a capable free model.
  const guessedStandard = ok(p.model) ? p.model : g.powerful || g.fast || pool[0];
  const standard = ok(chosen.standard) ? chosen.standard : guessedStandard;
  const fast = ok(chosen.fast) ? chosen.fast : (g.fast && g.fast !== standard ? g.fast : standard);
  const powerful = ok(chosen.powerful) ? chosen.powerful : (g.powerful || standard);
  return { fast, standard, powerful, guessed: { ...chosen, fast: g.fast, powerful: g.powerful, standard: guessedStandard }, freeOnly: true, free };
}

/**
 * The model to fall back to when `failed` was refused: the account default, or with free models only
 * another free tier model. null = nothing else to try.
 */
export async function fallbackModel(userId: string, base: ResolvedProvider, failed: string): Promise<string | null> {
  if (!getRouting(userId).freeOnly) return failed === base.model ? null : base.model;
  try {
    const t = await tierModels(userId, base);
    return [t.standard, t.fast, t.powerful].find((m) => m !== failed) ?? null;
  } catch { return null; }
}

/** The one model for an Auto Bot where there is no request to sort (voice calls): the standard tier. */
export async function autoStandard(userId: string, base: ResolvedProvider): Promise<string> {
  if (!getRouting(userId).freeOnly) return base.model;
  return (await tierModels(userId, base)).standard;
}

/**
 * The provider for background work (summaries, memory): the account default, or with free models only
 * a free model, unless the Bot has its own model picked. Throws NoFreeModelError if none is free.
 */
export async function backgroundProvider(userId: string, botId?: string): Promise<ResolvedProvider> {
  const base = providerFor(userId);
  if (!getRouting(userId).freeOnly) return base;
  if (botId) {
    const b = db.prepare('SELECT model FROM bots WHERE id=?').get(botId) as any;
    if (b?.model && b.model !== AUTO_MODEL) return base;
  }
  return withModel(base, (await tierModels(userId, base)).standard);
}

// ---------- sorting a request ----------

export interface TaskInput {
  text: string;
  attachments?: { mime: string }[];
  /** The kind of turn: a user message, a routine, a message from another Bot, a lesson… */
  source: 'user' | 'routine' | 'bot' | 'lesson' | 'system' | 'resume';
}

const GREETING = /^(hi+|hello|hey+|yo|sup|thanks?|thank you|thx|ty|ok(ay)?|cool|great|nice|awesome|perfect|good (morning|afternoon|evening|night)|bye|see you|lol|haha|👍|🙏|❤️)[\s!.,?]*$/i;
/** Short go-aheads made only of these words: "yes go ahead", "ok continue please". */
const CONTINUE = /^(?:(?:yes|yeah|yep|yup|sure|ok|okay|go|ahead|do|it|that|continue|keep|going|proceed|carry|on|sounds|good|approved?|next|try|again|retry|please|pls|then)[\s!.,]*)+$/i;
const HEAVY = /\b(research|analy[sz]e|analysis|compare|comparison|evaluate|investigate|debug|refactor|architect(ure)?|design (a|an|the)|strategy|plan (out|for)|in[- ]depth|comprehensive|detailed|thorough|step[- ]by[- ]step|prove|proof|derive|optimi[sz]e|report|essay|whitepaper|proposal|spreadsheet|financial model|forecast|algorithm|implement|write (a|an|the|some) (script|program|code|app|function|class|query)|build (a|an|the|me)|migrate|audit|review (the|my|this) (code|contract|document))\b/i;
const MEDIUM = /\b(summari[sz]e|explain|why (does|is|do)|how (do|does|can|should|would)|write|draft|rewrite|email|reply|translate|fix|calculate|organi[sz]e|schedule|outline|list|find|look up|search)\b/i;
const AGENTIC = /\b(on (the|your) computer|in (the|your) browser|browse|website|web ?site|log ?in|sign ?in|fill (out|in)|book (a|me)|order|purchase|download|upload|scrape|go to (the )?(site|page)|open (the )?(site|page|app))\b/i;

export interface Pick { tier: Tier; reason: string }

/** Sort one request into a tier. `previous` is the tier of this Bot's last turn (for short follow-ups). */
export function classify(t: TaskInput, previous?: Tier): Pick {
  if (t.source === 'lesson') return { tier: 'powerful', reason: 'learning a task from screenshots' };
  if (t.source === 'resume') return { tier: previous ?? 'standard', reason: 'continuing after your approval' };
  const text = String(t.text ?? '').trim();
  const words = text ? text.split(/\s+/).length : 0;
  const files = t.attachments ?? [];

  if (!files.length && words <= 6 && CONTINUE.test(text) && previous) return { tier: previous, reason: 'follow-up to the last request' };
  if (!files.length && words <= 8 && GREETING.test(text)) return { tier: 'fast', reason: 'a greeting or quick reply' };

  let score = 0;
  const why: string[] = [];
  if (words > 150) { score += 2; why.push('a long request'); } else if (words > 60) { score += 1; why.push('a detailed request'); }
  if (/```|\bTraceback\b|\bat [\w.$]+\(|Exception:|error TS\d+|\bfunction\s*\(|=>\s*\{/.test(text)) { score += 2; why.push('code'); }
  if (HEAVY.test(text)) { score += 2; why.push('analysis or building work'); }
  if (AGENTIC.test(text)) { score += 2; why.push('multi-step work on the computer'); }
  if ((text.match(/^\s*(\d+[.)]|[-*•])\s+/gm) ?? []).length >= 3 || (text.match(/\?/g) ?? []).length >= 3) { score += 1; why.push('several asks at once'); }
  const docs = files.filter((f) => !/^image\//.test(f.mime));
  if (docs.length) { score += 2; why.push('attached files'); } else if (files.length) { score += 1; why.push('attached images'); }
  if (t.source === 'routine') { score = Math.max(score, 1); why.push('a scheduled routine'); }
  const medium = MEDIUM.test(text);

  // One strong signal (analysis, code, computer work, documents, a long brief) is enough for Powerful.
  if (score >= 2) return { tier: 'powerful', reason: why.join(', ') };
  if (score >= 1 || medium || words > 25) return { tier: 'standard', reason: why.length ? why.join(', ') : 'everyday work' };
  return { tier: 'fast', reason: 'a short, simple question' };
}

// ---------- what Auto picked last, per Bot (shown in the model picker) ----------

export interface LastPick extends Pick { model: string; at: number }
const lastPicks = new Map<string, LastPick>();
export const lastPick = (botId: string) => lastPicks.get(botId) ?? null;

/** Resolve "auto" for this turn: classify, map the tier to a model, and remember the choice. */
export async function routeTurn(userId: string, botId: string, base: ResolvedProvider, task: TaskInput): Promise<LastPick> {
  const pick = classify(task, lastPicks.get(botId)?.tier);
  const models = await tierModels(userId, base);
  const out: LastPick = { ...pick, model: models[pick.tier], at: now() };
  lastPicks.set(botId, out);
  return out;
}

/** After many tool steps on the fast tier, move up: the task turned out bigger than it looked. */
export async function escalate(userId: string, botId: string, base: ResolvedProvider): Promise<LastPick | null> {
  const cur = lastPicks.get(botId);
  if (!cur || cur.tier !== 'fast') return null;
  const models = await tierModels(userId, base);
  const out: LastPick = { tier: 'standard', reason: 'the task needed more steps than expected', model: models.standard, at: now() };
  lastPicks.set(botId, out);
  return out;
}

export function rememberFallback(botId: string, model: string) {
  const cur = lastPicks.get(botId);
  if (cur) lastPicks.set(botId, { ...cur, model, reason: `${cur.reason} (the ${cur.tier} model failed, so ${model} was used)` });
}

// ---------- models that can't read images ----------

/**
 * Models a provider refused images for ("multimodal processing is not enabled", "image input not
 * supported"…). Learned from the error, then those models get text-only requests: screenshots and
 * images in the chat are left out for them. Kept in the database so it survives restarts.
 */
db.exec(`CREATE TABLE IF NOT EXISTS text_only_models (base_url TEXT NOT NULL, model TEXT NOT NULL, learned_at INTEGER NOT NULL, PRIMARY KEY (base_url, model));`);

export function isTextOnly(baseURL: string, model: string): boolean {
  return !!db.prepare('SELECT 1 FROM text_only_models WHERE base_url=? AND model=?').get(baseURL, model);
}

export function markTextOnly(baseURL: string, model: string) {
  db.prepare('INSERT OR REPLACE INTO text_only_models(base_url, model, learned_at) VALUES (?,?,?)').run(baseURL, model, now());
}

/** An error saying the model can't take images. */
export function isImageError(e: any): boolean {
  const msg = String(e?.message ?? e?.error?.message ?? '').toLowerCase();
  return /multimodal|image[_ ]?(input|url|content)?s? (is |are )?not (supported|enabled|allowed)|does not support (image|vision|multimodal)|vision (is )?not supported|image_url|no endpoints found that support image|cannot (accept|process) images?|unsupported content type.*image|only text/.test(msg);
}

/** The provider for `model`, text-only if that model is known not to read images. */
export function withModel<P extends { baseURL: string; model: string; vision: boolean }>(base: P, model: string): P {
  return { ...base, model, vision: base.vision && !isTextOnly(base.baseURL, model) };
}
