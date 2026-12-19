/**
 * Which Auto tier a model looks like it belongs to, from its name alone. Shared by the server (Auto's tier guesses
 * in auto.ts) and the web app (the Fast, Standard and Powerful lists in Settings), so both agree. No imports: the
 * web app bundles this file through the @shared alias.
 */

export type ModelClass = 'fast' | 'standard' | 'powerful';

/** Models that aren't chat models: embeddings, speech, safety classifiers, detectors, code completion. */
export const NOT_CHAT = /embed|rerank|retriev|whisper|tts|speech|audio|asr|guard|safety|shield|detector|detect|gliner|pii|starcoder|codegen|santacoder|clip|vision-encoder|ocr|parse|reward|image|video|diffusion|flux|sdxl|kosmos|deplot|paligemma|nemoretriever|bge|e5-|nv-embed|moderation|translate|riva|cosmos|calibration|ising|decider|classif|topic-control|nemoguard/i;
export const FAST_WORDS = /(^|[-_/.])(flash|mini|haiku|nano|lite|small|instant|fast|turbo|air|tiny|lightning|bolt|swift|speed|8b|7b|9b|12b|14b)([-_.]|$)/i;
export const POWER_WORDS = /(^|[-_/.])(pro|large|opus|ultra|max|reasoning|thinking|r1|super|plus|sonnet|405b|235b|671b|480b|253b|120b|70b|72b)([-_.]|$)/i;
/** Old or narrow model families that a newer general model of the same size beats; never the Powerful pick. */
export const DATED = /(^|[-_/.])(llama-?2|codellama|code-?llama|mixtral-8x7b|mistral-7b-instruct-v0\.[12]|gemma-?2b|gemma-7b|falcon|mpt|yi-|dbrx|starling|solar|nous-hermes-2|zephyr|vicuna|phi-2|chatglm|baichuan|arctic|jamba-1\.5-mini)/i;
/** Specialist models (code, math, medical, roleplay, OCR) are poor general assistants. */
export const SPECIALIST = /(^|[-_/.])(coder|code|math|med|bio|chem|law|legal|rp|roleplay|ocr|vl|vision|omni|audio|nemotron-mini|guard)([-_.\d]|$)/i;

/** Largest model size, in billions of parameters, still counted as Fast. */
export const FAST_MAX_B = 35;
/** Smallest model size, in billions of parameters, counted as Powerful without a "big" word in its name. */
export const POWERFUL_MIN_B = 100;

/**
 * The model id without an extra provider's "slug::" prefix, with other colons read as dashes, so tags like
 * "qwen3-8b:free" (OpenRouter) and "qwen2.5:7b" (Ollama) are read like the rest of the name.
 */
const bare = (id: string) => { const at = id.indexOf('::'); return (at > 0 ? id.slice(at + 2) : id).replace(/:/g, '-'); };

/** Parameter count in billions from a name like "llama-3.3-70b" or "mistral-large-4-1t-a52b". */
export function sizeOf(id: string): number | null {
  const m = bare(id).toLowerCase().match(/(?:^|[-_/])(\d+(?:\.\d+)?)([bt])(?=$|[-_.])/);
  if (!m) return null;
  return Number(m[1]) * (m[2] === 't' ? 1000 : 1);
}

/** Whether a model is a chat model at all (not embeddings, speech, safety and the like). */
export const isChatModel = (id: string) => !NOT_CHAT.test(bare(id));

/**
 * The tier a chat model fits, or null for a model that isn't a chat model. Named fast or small (up to 35B) is Fast;
 * named big or 100B and up is Powerful; everything else (mid-size, or no size in the name) is Standard.
 */
export function modelClass(id: string): ModelClass | null {
  const m = bare(id);
  if (NOT_CHAT.test(m)) return null;
  const size = sizeOf(m);
  const fastName = FAST_WORDS.test(m), powerName = POWER_WORDS.test(m);
  if ((powerName || (size ?? 0) >= POWERFUL_MIN_B) && !fastName) return 'powerful';
  if (fastName || (size !== null && size <= FAST_MAX_B && !powerName)) return 'fast';
  return 'standard';
}

/**
 * Whether a model belongs in a tier's list in Settings. Flagships often carry no size or keyword in their name
 * (grok-4.7, gpt-5, deepseek-v3), so a model with neither is listed under both Standard and Powerful: the lists leave
 * out clear mismatches (an 8B model under Powerful, a 405B one under Fast) rather than guess.
 */
export function fitsTier(id: string, tier: ModelClass): boolean {
  const cls = modelClass(id);
  if (!cls) return false;
  if (cls === tier) return true;
  return cls === 'standard' && tier === 'powerful' && sizeOf(id) === null;
}
