// The vision helper: when a Bot's model can't see images, a model that can reads the picture for it
// (a PDF page with a flowchart, a chart, a screenshot) and returns a thorough description, so the Bot
// can still judge it. Tried in order: free vision models on the user's own provider, then its other
// vision models, the server's default (xAI Grok), then Gemini through the user's or server's Gemini key.
// With "free models only" on, only free vision models are tried.
import { buildProvider, providerFor, serverDefault, type ResolvedProvider } from '../providers/store.js';
import { getRouting, isImageError, isTextOnly, listModelInfo, markTextOnly } from '../providers/auto.js';
import { geminiConfig } from '../gemini.js';
import { recordUsage } from '../usage.js';

/** Model ids that take images, by name. Conservative: a miss only means the next candidate is tried. */
const VISION_MODEL = /(vision|[-_/.]vl\b|[-_/]vl[-_.]|llava|pixtral|gemma-3|gemma3|llama-4|llama4|gpt-4o|gpt-4\.1|gpt-5|claude-(3|4|5|sonnet|opus|haiku)|gemini|grok-(4|2-vision)|qwen[\d.]*-?vl|qwen2\.5-vl|qwen3-vl|internvl|phi-4-multimodal|kimi-vl|minicpm-v|molmo|nemotron.*vl|mistral-(small|medium)-3)/i;
const NOT_CHAT = /embed|rerank|whisper|tts|audio|guard|image-gen|dall-e|flux|sdxl|diffusion|-live\b|native-audio/i;
/** Cheap, fast models first: describing a picture doesn't need the biggest one. */
const FAST_MODEL = /flash|mini|small|scout|lite|haiku/i;

const GEMINI_OPENAI_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/';
const GEMINI_VISION_MODEL = process.env.GEMINI_VISION_MODEL ?? 'gemini-2.5-flash';
const READ_TIMEOUT_MS = 120_000;
const MAX_DESCRIPTION_CHARS = 12_000;
const MAX_LISTED_TRIES = 3;

const READER_SYSTEM = [
  'You are the eyes of another AI assistant that cannot see images. It will judge or use this picture based only on what you write, so be complete, exact and neutral.',
  '- Copy all readable text word for word (headings, labels, names, numbers, code).',
  '- Flowcharts and diagrams: list every shape with its kind (oval = start/end terminal, rectangle = process, diamond = decision, parallelogram = input/output, other) and its text, then every arrow as "A → B" with its label (Yes/No…). Note shapes used for the wrong purpose, a missing start or end, dangling arrows, and decisions without two exits.',
  '- Tables: rows and columns as text. Charts: type, axes, units, series and values.',
  '- Say what is unreadable, cut off, blurry, empty or missing. Do not guess or invent.',
  'Answer the specific question if one is given, after the description.',
].join('\n');

export interface VisionCandidate { provider: ResolvedProvider; via: string }
export type VisionResult = { ok: true; text: string; model: string; via: string } | { ok: false; error: string };
type Reader = (p: ResolvedProvider, dataUrl: string, ask: string, meter: { userId: string; botId: string }) => Promise<string>;

/** Providers that can see images, most preferred first. */
export async function visionCandidates(userId: string): Promise<VisionCandidate[]> {
  const out: VisionCandidate[] = [];
  const seen = new Set<string>();
  const add = async (p: ResolvedProvider | null, via: string) => {
    if (!p || !p.vision) return;
    const k = `${p.baseURL}\n${p.model}`;
    if (seen.has(k) || (await isTextOnly(p.baseURL, p.model))) return;
    seen.add(k);
    out.push({ provider: p, via });
  };
  const freeOnly = (await getRouting(userId).catch(() => null))?.freeOnly === true;

  // 1. The user's own provider: its default model if it can see, else a listed vision model.
  let own: ResolvedProvider | null = null;
  try { own = await providerFor(userId); } catch { /* no provider set up */ }
  if (own) {
    let models: string[] = [];
    let free: Record<string, string> = {};
    let flagged = new Set<string>();
    try { const info = await listModelInfo(userId, own); models = info.models; free = info.free; flagged = new Set(info.vision ?? []); } catch { /* the provider can't list models */ }
    // The listing's own "takes images" flag when it has one, else the model's name.
    const sees = (m: string) => !NOT_CHAT.test(m) && (flagged.size ? flagged.has(m) : VISION_MODEL.test(m));
    const usable = (m: string) => sees(m) && (!freeOnly || !!free[m]);
    // Free first, then fast and cheap: describing a picture doesn't need the biggest model.
    const rank = (m: string) => (free[m] ? 0 : 2) + (FAST_MODEL.test(m) ? 0 : 1);
    const ownFirst = usable(own.model) && (free[own.model] || !Object.keys(free).length || freeOnly);
    if (ownFirst) await add({ ...own, vision: true }, 'your AI provider');
    const listed = models.filter((m) => usable(m) && m !== own.model).sort((a, b) => rank(a) - rank(b));
    for (const m of listed.slice(0, MAX_LISTED_TRIES)) await add({ ...own, model: m, vision: true }, free[m] ? 'a free model on your AI provider' : 'your AI provider');
    if (!ownFirst && usable(own.model)) await add({ ...own, vision: true }, 'your AI provider');
  }
  // With free models only, nothing billed is called.
  if (freeOnly) return out;

  // 2. The server's default (xAI Grok reads images).
  await add(serverDefault(), 'the app default');

  // 3. Gemini, with the key set up for voice (the user's own, or the server's).
  try {
    const g = await geminiConfig(userId);
    if (g.key) await add(buildProvider({ preset: 'custom', baseURL: GEMINI_OPENAI_URL, api: 'chat', model: GEMINI_VISION_MODEL, vision: true, apiKey: g.key }), 'Gemini');
  } catch { /* no Gemini */ }
  return out;
}

const readWith: Reader = async (p, dataUrl, ask, meter) => {
  const reqOpts = { timeout: READ_TIMEOUT_MS, maxRetries: 1 };
  if (p.api === 'responses') {
    const res: any = await p.client.responses.create({
      model: p.model,
      store: false,
      input: [
        { role: 'system', content: READER_SYSTEM },
        { role: 'user', content: [{ type: 'input_text', text: ask }, { type: 'input_image', image_url: dataUrl, detail: 'high' }] },
      ],
    } as any, reqOpts);
    await recordUsage({ ...meter, kind: 'background', provider: p.preset, model: p.model, inputTokens: res.usage?.input_tokens, outputTokens: res.usage?.output_tokens });
    return String(res.output_text ?? '').trim();
  }
  const res: any = await p.client.chat.completions.create({
    model: p.model,
    messages: [
      { role: 'system', content: READER_SYSTEM },
      { role: 'user', content: [{ type: 'text', text: ask }, { type: 'image_url', image_url: { url: dataUrl, detail: 'high' } }] },
    ],
  } as any, reqOpts);
  await recordUsage({ ...meter, kind: 'background', provider: p.preset, model: p.model, inputTokens: res.usage?.prompt_tokens, outputTokens: res.usage?.completion_tokens });
  return String(res.choices?.[0]?.message?.content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
};

/**
 * Have a model that can see images read `dataUrl` (a JPEG/PNG data URL) for a Bot whose model can't.
 * `question` is what the Bot needs to know (grading criteria, what to check). Tries each candidate
 * until one answers; a model that refuses images is remembered as text-only.
 */
export async function readImageForBot(
  userId: string,
  botId: string,
  dataUrl: string,
  question?: string,
  opts: { candidates?: VisionCandidate[]; reader?: Reader } = {},
): Promise<VisionResult> {
  const list = opts.candidates ?? (await visionCandidates(userId));
  if (!list.length) {
    return { ok: false, error: 'No model that can read images is available. Pick a vision model in Settings → AI provider, or add a Gemini key in Settings → Voice.' };
  }
  const reader = opts.reader ?? readWith;
  const ask = question?.trim()
    ? `Describe this picture completely, then answer: ${question.trim().slice(0, 1500)}`
    : 'Describe this picture completely.';
  const errors: string[] = [];
  for (const { provider, via } of list) {
    try {
      const text = (await reader(provider, dataUrl, ask, { userId, botId })).slice(0, MAX_DESCRIPTION_CHARS);
      if (text) return { ok: true, text, model: provider.model, via };
      errors.push(`${provider.model}: empty answer`);
    } catch (e: any) {
      if (isImageError(e)) await markTextOnly(provider.baseURL, provider.model).catch(() => {});
      errors.push(`${provider.model}: ${String(e?.message ?? e).slice(0, 160)}`);
    }
  }
  return { ok: false, error: `No vision model could read it (${errors.join('; ')}).` };
}
