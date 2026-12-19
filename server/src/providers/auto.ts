import { db, now } from '../db.js';
import { buildExtraProvider, listExtraProviderRows, modelRef, providerFor, resolveExtraProvider, splitModelRef, type ResolvedProvider } from './store.js';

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

// Schema: server/migrations.

// ---------- the provider's models ----------

const listCache = new Map<string, { at: number; models: string[]; free: Record<string, string>; vision: string[]; inputs: Record<string, ModelInput[]>; prices: Record<string, ListedPrice> }>();
/** Recent listing failures, so a provider that is down doesn't add its timeout to every turn. */
const listFailures = new Map<string, { at: number; error: Error }>();
const LIST_FAILURE_TTL_MS = 90_000;

/** Model ids the provider lists, and which of them it marks as free (cached 10 minutes). */
export async function listModelInfo(userId: string, p: ResolvedProvider, refresh = false): Promise<{ models: string[]; free: Record<string, string>; vision: string[]; inputs: Record<string, ModelInput[]>; prices: Record<string, ListedPrice> }> {
  const key = `${userId}\n${p.baseURL}`;
  const hit = listCache.get(key);
  if (hit && !refresh && Date.now() - hit.at < 10 * 60_000) return hit;
  const failed = listFailures.get(key);
  if (failed && !refresh && Date.now() - failed.at < LIST_FAILURE_TTL_MS) throw failed.error;
  try { return await listModelsNow(key, p); }
  catch (e: any) { listFailures.set(key, { at: Date.now(), error: e instanceof Error ? e : new Error(String(e)) }); throw e; }
}

async function listModelsNow(key: string, p: ResolvedProvider): Promise<{ at: number; models: string[]; free: Record<string, string>; vision: string[]; inputs: Record<string, ModelInput[]>; prices: Record<string, ListedPrice> }> {
  const ids: string[] = [];
  const free: Record<string, string> = {};
  const vision: string[] = [];
  const listed: Record<string, ModelInput[]> = {};
  const prices: Record<string, ListedPrice> = {};
  for await (const m of (await p.client.models.list({ timeout: 15_000 } as any)) as any) {
    if (!m?.id) continue;
    const id = String(m.id);
    ids.push(id);
    // Listings that say what a model takes (OpenRouter: architecture.input_modalities).
    const own = listedInputs(m);
    if (own) listed[id] = own;
    if (own?.includes('image')) vision.push(id);
    const price = listedPrice(m);
    if (price) prices[id] = price;
    const why = freeReason(p.baseURL, id, m);
    if (why) free[id] = why;
    if (ids.length >= 2000) break;
  }
  const out = { at: Date.now(), models: [...new Set(ids)].sort(), free, vision: [...new Set(vision)], inputs: listed, prices };
  listCache.set(key, out);
  listFailures.delete(key);
  return out;
}

/** Model ids the provider lists (cached 10 minutes). */
export async function listModels(userId: string, p: ResolvedProvider, refresh = false): Promise<string[]> {
  return (await listModelInfo(userId, p, refresh)).models;
}

// ---------- what a model can read ----------

export type ModelInput = 'text' | 'image' | 'audio' | 'video' | 'file';
const INPUT_ORDER: ModelInput[] = ['text', 'image', 'audio', 'video', 'file'];

/** Model ids that take images, by name (used when the provider's listing doesn't say). */
export const VISION_MODEL = /(vision|[-_/.]vl\b|[-_/]vl[-_.]|llava|pixtral|gemma-3|gemma3|gemma-4|llama-4|llama4|gpt-4o|gpt-4\.1|gpt-5|claude-(3|4|5|sonnet|opus|haiku)|gemini|grok-(4|2-vision)|qwen[\d.]*-?vl|qwen2\.5-vl|qwen3-vl|internvl|phi-4-multimodal|kimi-vl|minicpm-v|molmo|nemotron.*(vl|omni)|mistral-(small|medium)-3|omni)/i;
const AUDIO_MODEL = /(audio|omni|whisper|voxtral|native-audio|-live\b|speech-to|asr\b|parakeet|canary-|gemini|gpt-4o-(audio|realtime|transcribe)|realtime)/i;
const VIDEO_MODEL = /(video|omni|gemini|qwen2\.5-vl|qwen3-vl|cosmos-reason|nemotron.*vl)/i;
/** Speech-to-text models take audio only. */
const AUDIO_ONLY = /(whisper|parakeet|canary-|asr\b|-transcribe)/i;

/** What the provider's own listing says a model reads, or null when it doesn't say. */
function listedInputs(m: any): ModelInput[] | null {
  const raw = m?.architecture?.input_modalities ?? m?.input_modalities ?? m?.modalities?.input;
  if (Array.isArray(raw) && raw.length) {
    const set = new Set(raw.map((x: any) => String(x).toLowerCase()).filter((x: string) => (INPUT_ORDER as string[]).includes(x)) as ModelInput[]);
    if (set.size) return INPUT_ORDER.filter((k) => set.has(k));
  }
  if (m?.capabilities?.vision === true) return ['text', 'image'];
  return null;
}

/** What a model reads: the listing's own answer, else a guess from its name. */
export function modelInputs(model: string, listed?: ModelInput[] | null, textOnly = false): ModelInput[] {
  let set = new Set<ModelInput>(listed ?? []);
  if (!listed) {
    if (!AUDIO_ONLY.test(model)) set.add('text');
    if (VISION_MODEL.test(model)) set.add('image');
    if (AUDIO_MODEL.test(model)) set.add('audio');
    if (VIDEO_MODEL.test(model)) set.add('video');
  }
  // The provider refused images for it.
  if (textOnly) set.delete('image');
  if (!set.size) set = new Set(['text']);
  return INPUT_ORDER.filter((k) => set.has(k));
}

/**
 * Whether this provider's current model reads images: the provider must allow images, and the model
 * must take them (the listing's own answer, else its name), and must not have refused one before.
 * A wrong "no" only costs a call to the vision helper; a wrong "yes" would leave the Bot blind.
 */
export async function seesImages(userId: string, p: ResolvedProvider): Promise<boolean> {
  if (!p.vision) return false;
  let listed: ModelInput[] | null = null;
  try { listed = (await listModelInfo(userId, p)).inputs?.[p.model] ?? null; } catch { /* can't list: go by the name */ }
  return modelInputs(p.model, listed, await isTextOnly(p.baseURL, p.model)).includes('image');
}

/**
 * What each model reads, for the model pickers. Only models that read more than text (or not text)
 * are listed, to keep the payload small: a missing model reads text only.
 */
export async function inputLabels(baseURL: string, models: string[], listed: Record<string, ModelInput[]> = {}): Promise<Record<string, ModelInput[]>> {
  const textOnly = new Set((await db.prepare('SELECT model FROM text_only_models WHERE base_url=?').all(baseURL) as { model: string }[]).map((r) => r.model));
  const out: Record<string, ModelInput[]> = {};
  for (const m of models) {
    const ins = modelInputs(m, listed[m] ?? null, textOnly.has(m));
    if (ins.length !== 1 || ins[0] !== 'text') out[m] = ins;
  }
  return out;
}

/** inputLabels from a raw /models listing (the Settings provider form). */
export async function inputLabelsFromListing(baseURL: string, raw: any[]): Promise<Record<string, ModelInput[]>> {
  const listed: Record<string, ModelInput[]> = {};
  for (const m of raw) { const own = m?.id ? listedInputs(m) : null; if (own) listed[String(m.id)] = own; }
  return inputLabels(baseURL, raw.filter((m) => m?.id).map((m) => String(m.id)), listed);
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

/** A model's price from its listing, in US dollars per million tokens (OpenRouter lists dollars per token). */
export interface ListedPrice { inputPerM: number; outputPerM: number }
function listedPrice(raw: any): ListedPrice | null {
  const pr = raw?.pricing;
  if (!pr || typeof pr !== 'object') return null;
  const i = Number(pr.prompt), o = Number(pr.completion);
  if (!Number.isFinite(i) || !Number.isFinite(o) || i < 0 || o < 0) return null; // -1 = varies
  return { inputPerM: i * 1e6, outputPerM: o * 1e6 };
}

/** Why a model costs nothing, or null if it may be billed. */
export function freeReason(baseURL: string, id: string, raw?: any): string | null {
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
/** Old or narrow model families that a newer general model of the same size beats; never the Powerful pick. */
const DATED = /(^|[-_/.])(llama-?2|codellama|code-?llama|mixtral-8x7b|mistral-7b-instruct-v0\.[12]|gemma-?2b|gemma-7b|falcon|mpt|yi-|dbrx|starling|solar|nous-hermes-2|zephyr|vicuna|phi-2|chatglm|baichuan|arctic|jamba-1\.5-mini)/i;
/** Specialist models (code, math, medical, roleplay, OCR) are poor general assistants. */
const SPECIALIST = /(^|[-_/.])(coder|code|math|med|bio|chem|law|legal|rp|roleplay|ocr|vl|vision|omni|audio|nemotron-mini|guard)([-_.\d]|$)/i;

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
  const powerPool = chat.filter((m) => m !== defaultModel && (POWER_WORDS.test(m) || (sizeOf(m) ?? 0) >= 100) && !FAST_WORDS.test(m) && !DATED.test(m) && !SPECIALIST.test(m));
  const powerScore = (m: string) => sameVendor(m) * 0.5 + (POWER_WORDS.test(m) ? 2 : 0) + Math.min(4, Math.log10(Math.max(1, sizeOf(m) ?? 1)) * 1.4) + (/reasoning|thinking|-r1\b|ultra|super/i.test(m) ? 1 : 0);
  let powerful = rank(powerPool, powerScore);
  // Powerful must not be a step down from the default: keep the default when it is at least as big.
  const ds = sizeOf(defaultModel), ps = powerful ? sizeOf(powerful) : null;
  if (powerful && ds && ps && ps < ds) powerful = '';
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

export async function getRouting(userId: string): Promise<Routing> {
  const r = await db.prepare('SELECT fast, powerful, standard, free_only, free_list FROM model_routing WHERE user_id=?').get(userId) as any;
  let freeList: string[] | null = null;
  try { const v = r?.free_list ? JSON.parse(r.free_list) : null; if (Array.isArray(v)) freeList = v.map(String); } catch { /* ignore */ }
  return { fast: r?.fast ?? '', powerful: r?.powerful ?? '', standard: r?.standard ?? '', freeOnly: !!r?.free_only, freeList };
}

export async function setRouting(userId: string, r: Partial<Routing>) {
  const cur = await getRouting(userId);
  const clean = (v: unknown, d: string) => (v === undefined ? d : String(v ?? '').trim().slice(0, 200));
  const list = r.freeList === undefined ? cur.freeList
    : r.freeList === null ? null
    : [...new Set((Array.isArray(r.freeList) ? r.freeList : []).map((m) => String(m).trim().slice(0, 200)).filter(Boolean))].slice(0, 2000);
  await db.prepare(`INSERT INTO model_routing(user_id, fast, powerful, standard, free_only, free_list, updated_at) VALUES (?,?,?,?,?,?,?)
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
export async function freeModels(userId: string, p: ResolvedProvider, routingIn?: Routing): Promise<FreeModels> {
  const routing = routingIn ?? (await getRouting(userId));
  let info: { models: string[]; free: Record<string, string> } | null = null;
  try { info = await listModelInfo(userId, p); } catch { /* provider can't list models */ }
  const detected: Record<string, string> = { ...(info?.free ?? {}) };
  // A local server that can't list models: the model it is set to is still free.
  if (!info && isLocalURL(p.baseURL)) detected[p.model] = 'runs on your computer';
  // Free models on the account's other providers, as "slug::model".
  Object.assign(detected, await extraFreeModels(userId));
  const chat = (m: string) => !NOT_CHAT.test(m);
  const models = (routing.freeList ?? Object.keys(detected)).filter(chat).sort();
  return { models, detected, listed: !!info };
}

/** Free models on each enabled extra provider, keyed "slug::model". A provider that can't list is skipped. */
export async function extraFreeModels(userId: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const l of await extraListings(userId)) {
    for (const [m, why] of Object.entries(l.free)) out[modelRef(l.slug, m)] = `${why} (${l.name})`;
  }
  return out;
}

export interface ExtraListing { slug: string; name: string; baseURL: string; models: string[]; free: Record<string, string>; inputs: Record<string, ModelInput[]>; error?: string }

/** The model listing of every enabled extra provider (cached like the main one). */
export async function extraListings(userId: string, refresh = false): Promise<ExtraListing[]> {
  const rows = (await listExtraProviderRows(userId)).filter((r) => r.enabled);
  return await Promise.all(rows.map(async (r): Promise<ExtraListing> => {
    const p = buildExtraProvider(userId, r, '');
    try {
      const l = await listModelInfo(userId, p, refresh);
      return { slug: r.slug, name: r.name, baseURL: r.base_url, models: l.models, free: l.free, inputs: l.inputs ?? {} };
    } catch (e: any) {
      return { slug: r.slug, name: r.name, baseURL: r.base_url, models: [], free: {}, inputs: {}, error: String(e?.message ?? e).slice(0, 200) };
    }
  }));
}

/**
 * Why this provider's current model costs nothing, or null if it may be billed: the user's free list,
 * the provider's listing ($0, ":free"), a local server, or a provider with a free tier.
 */
export async function freeWhy(userId: string, p: ResolvedProvider): Promise<string | null> {
  const ref = p.ref ?? p.model;
  const routing = await getRouting(userId);
  if (routing.freeList?.includes(ref)) return 'you marked it free';
  let listed: Record<string, string> = {};
  try { listed = (await listModelInfo(userId, p)).free; } catch { /* provider can't list models */ }
  return listed[p.model] ?? freeReason(p.baseURL, p.model);
}

/** True when spending limits are switched on for this account. */
export async function spendLimitsOn(userId: string): Promise<boolean> {
  const r = await db.prepare('SELECT enforced FROM spend_limits WHERE user_id=?').get(userId) as any;
  return !!r?.enforced;
}

/**
 * Every model to label "free" in model lists, with why: the ones detected as free on every provider, plus any the
 * user marked free. Taking a model off Auto's free list only changes what Auto uses; it is still free.
 */
export async function freeLabels(userId: string, p: ResolvedProvider): Promise<Record<string, string>> {
  const routing = await getRouting(userId);
  const { detected } = await freeModels(userId, p, routing);
  const marked = Object.fromEntries((routing.freeList ?? []).filter((m) => !detected[m]).map((m) => [m, 'you marked it free']));
  return { ...detected, ...marked };
}

/** Free models in a raw /models listing, for a provider that isn't saved yet. */
export function freeInListing(baseURL: string, raw: any[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of raw) { const id = m?.id ? String(m.id) : ''; const why = id && freeReason(baseURL, id, m); if (why) out[id] = why; }
  return out;
}

/** The model for each tier: the user's choice, else the guess, else the account default. */
export async function tierModels(userId: string, p: ResolvedProvider): Promise<Record<Tier, string> & { guessed: Routing; freeOnly: boolean; free?: FreeModels }> {
  const chosen = await getRouting(userId);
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
  if (!(await getRouting(userId)).freeOnly) return failed === base.model ? null : base.model;
  try {
    const t = await tierModels(userId, base);
    return [t.standard, t.fast, t.powerful].find((m) => m !== failed) ?? null;
  } catch { return null; }
}

/** The one model for an Auto Bot where there is no request to sort (voice calls): the standard tier. */
export async function autoStandard(userId: string, base: ResolvedProvider): Promise<string> {
  if (!(await getRouting(userId)).freeOnly) return base.model;
  return (await tierModels(userId, base)).standard;
}

/**
 * The provider for background work (summaries, memory): the account default, or with free models only
 * a free model, unless the Bot has its own model picked. Throws NoFreeModelError if none is free.
 */
export async function backgroundProvider(userId: string, botId?: string): Promise<ResolvedProvider> {
  const base = await providerFor(userId);
  if (!(await getRouting(userId)).freeOnly) {
    // With spending limits on, summaries and memory upkeep use a free model rather than a paid one.
    if (!(await spendLimitsOn(userId)) || (await freeWhy(userId, base))) return base;
    try { return await withModel(base, (await freeTierModels(userId, base, await getRouting(userId))).standard); }
    catch { return base; }
  }
  if (botId) {
    const b = await db.prepare('SELECT model FROM bots WHERE id=?').get(botId) as any;
    if (b?.model && b.model !== AUTO_MODEL) return base;
  }
  return await withModel(base, (await tierModels(userId, base)).standard);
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
/** Requests that need a tool (an app, a file, the computer, a schedule), so the smallest model is a poor fit. */
const TOOLISH = /\b(send|email|text|message|remind|schedule|book|save|create|make|add|update|delete|remove|check|open|run|install|my (inbox|email|calendar|files?|drive|docs?|notes|tasks|account))\b|https?:\/\/|www\.|\.(com|org|net|io|dev|test)\b/i;
/** The user says the last attempt was wrong or didn't work. */
const CORRECTION = /^(no|nope|wrong|incorrect|not (quite|right|like that|what i)|that'?s (wrong|not|incorrect)|try again|still (wrong|not|broken)|you (missed|forgot|didn'?t))\b|\b(that'?s not what i (asked|meant|wanted)|didn'?t work|doesn'?t work|still (wrong|broken|not working)|you got it wrong|try again)\b/i;
const AGENTIC = /\b(on (the|your) computer|in (the|your) browser|browse|website|web ?site|log ?in|sign ?in|fill (out|in)|book (a|me)|order|purchase|download|upload|scrape|go to (the )?(site|page)|open (the )?(site|page|app))\b/i;

export interface Pick { tier: Tier; reason: string }

/** Sort one request into a tier. `previous` is the tier of this Bot's last turn (for short follow-ups). */
export function classify(t: TaskInput, previous?: Tier): Pick {
  if (t.source === 'lesson') return { tier: 'powerful', reason: 'learning a task from screenshots' };
  if (t.source === 'resume') return { tier: previous ?? 'standard', reason: 'continuing after your approval' };
  const text = String(t.text ?? '').trim();
  const words = text ? text.split(/\s+/).length : 0;
  const files = t.attachments ?? [];

  // The last answer was wrong: try again one tier up.
  if (CORRECTION.test(text) && previous) return { tier: tierAbove(previous), reason: 'retrying after a correction' };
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
  if (score < 1 && TOOLISH.test(text)) { score = 1; why.push('needs a tool'); }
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

export const tierAbove = (t: Tier): Tier => (t === 'fast' ? 'standard' : 'powerful');

/**
 * After a failed attempt in this turn (tool errors, empty or unusable replies): move one tier up, to a
 * model different from `current`. null when there is nothing stronger to try.
 */
export async function escalateAfterFailure(userId: string, botId: string, base: ResolvedProvider, current: string, reason: string): Promise<LastPick | null> {
  const cur = lastPicks.get(botId);
  const models = await tierModels(userId, base);
  const order: Tier[] = ['fast', 'standard', 'powerful'];
  const from = cur?.tier ?? (Object.entries({ fast: models.fast, standard: models.standard, powerful: models.powerful }).find(([, m]) => m === current)?.[0] as Tier | undefined) ?? 'standard';
  for (const tier of order.slice(order.indexOf(from) + 1)) {
    if (models[tier] && models[tier] !== current) {
      const out: LastPick = { tier, reason, model: models[tier], at: now() };
      lastPicks.set(botId, out);
      return out;
    }
  }
  return null;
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
// Schema: server/migrations.

export async function isTextOnly(baseURL: string, model: string): Promise<boolean> {
  return !!(await db.prepare('SELECT 1 FROM text_only_models WHERE base_url=? AND model=?').get(baseURL, model));
}

export async function markTextOnly(baseURL: string, model: string) {
  await db.prepare('INSERT INTO text_only_models(base_url, model, learned_at) VALUES (?,?,?) ON CONFLICT (base_url, model) DO UPDATE SET learned_at=excluded.learned_at').run(baseURL, model, now());
}

/** An error saying the model can't take images. */
export function isImageError(e: any): boolean {
  const msg = String(e?.message ?? e?.error?.message ?? '').toLowerCase();
  return /multimodal|image[_ ]?(input|url|content)?s? (is |are )?not (supported|enabled|allowed)|does not support (image|vision|multimodal)|vision (is )?not supported|image_url|no endpoints found that support image|cannot (accept|process) images?|unsupported content type.*image|only text/.test(msg);
}

/** The provider for `model`, text-only if that model is known not to read images. */
export async function withModel<P extends { baseURL: string; model: string; vision: boolean; userId?: string }>(base: P, model: string): Promise<P> {
  // "slug::model": a model on one of the account's extra providers.
  const ref = splitModelRef(model);
  if (ref.slug && base.userId) {
    const other = await resolveExtraProvider(base.userId, ref.slug, ref.model);
    if (other) return { ...base, ...other, ref: modelRef(ref.slug, ref.model), vision: other.vision && !(await isTextOnly(other.baseURL, ref.model)) } as P;
    // That provider was removed or turned off: use the main provider's default model instead.
    console.warn(`[providers] ${ref.slug} is not an enabled provider; using the default model`);
    return { ...base, model: base.model, ref: undefined, vision: base.vision && !(await isTextOnly(base.baseURL, base.model)) };
  }
  return { ...base, model, ref: undefined, vision: base.vision && !(await isTextOnly(base.baseURL, model)) };
}
