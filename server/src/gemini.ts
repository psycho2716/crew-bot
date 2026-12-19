import { Hono } from 'hono';
import { db, now } from './db.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { encryptKey } from './providers/store.js';
import crypto from 'node:crypto';
import { env } from './env.js';
import { hub } from './lib/hub.js';

/**
 * Gemini Live voice calls. Each user adds their own Gemini API key (Settings → Voice), or the server
 * provides GEMINI_API_KEY. The key never reaches the browser: the server mints a one-use ephemeral
 * token with the call's setup locked in, and the browser connects to Google with that token.
 */

const API = 'https://generativelanguage.googleapis.com';
export const GEMINI_MODELS = ['gemini-4-live', 'gemini-3.8-live', 'gemini-2.5-flash-native-audio-preview-12-2025'];
const DEFAULT_MODEL = process.env.GEMINI_LIVE_MODEL ?? GEMINI_MODELS[0];
/** Prebuilt voices every Live model offers (newer models have many more). */
export const GEMINI_VOICES = [
  'Zephyr', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Leda', 'Orus', 'Aoede', 'Callirrhoe', 'Autonoe', 'Enceladus', 'Iapetus', 'Umbriel', 'Algieba', 'Despina',
  'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia', 'Achernar', 'Alnilam', 'Schedar', 'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi', 'Vindemiatrix', 'Sadachbia', 'Sadaltager', 'Sulafat',
];
export const DEFAULT_GEMINI_VOICE = 'Kore';

// Schema: server/migrations.

// Same scheme as provider keys (providers/store.ts).
const encKey = crypto.createHash('sha256').update(`ai-provider-keys:${env.sessionSecret}`).digest();
function decrypt(enc: string | null): string {
  if (!enc) return '';
  try {
    const [iv, tag, ct] = enc.split('.').map((s) => Buffer.from(s, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', encKey, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
  } catch { return ''; }
}

const serverKey = () => process.env.GEMINI_API_KEY ?? '';
const rowOf = async (userId: string) => (await db.prepare('SELECT * FROM gemini_settings WHERE user_id=?').get(userId) as any) ?? null;

export async function geminiConfig(userId: string): Promise<{ key: string; model: string; source: 'account' | 'server' | null }> {
  const r = await rowOf(userId);
  const own = decrypt(r?.key_enc ?? null);
  const key = own || serverKey();
  return { key, model: r?.model || DEFAULT_MODEL, source: own ? 'account' : key ? 'server' : null };
}

export const geminiReady = async (userId: string) => !!(await geminiConfig(userId)).key;

const STT_MODEL = process.env.GEMINI_STT_MODEL ?? 'gemini-flash-latest';

/** Text to speech model: GEMINI_TTS_MODEL, else the newest flash TTS model the key can use (read once per key). */
const ttsModels = new Map<string, Promise<string | null>>();
function ttsModel(key: string): Promise<string | null> {
  if (process.env.GEMINI_TTS_MODEL) return Promise.resolve(process.env.GEMINI_TTS_MODEL);
  const id = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
  let found = ttsModels.get(id);
  if (!found) {
    found = (async () => {
      const r = await fetch(`${API}/v1beta/models?pageSize=200`, { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(12_000) });
      if (!r.ok) return null;
      const j: any = await r.json();
      const names: string[] = (j?.models ?? [])
        .filter((m: any) => typeof m?.name === 'string' && /tts/i.test(m.name) && (m.supportedGenerationMethods ?? []).includes('generateContent'))
        .map((m: any) => String(m.name).replace(/^models\//, ''));
      const flash = names.filter((n) => /flash/i.test(n));
      return (flash.length ? flash : names).sort().reverse()[0] ?? null;
    })().catch(() => null);
    ttsModels.set(id, found);
    void found.then((m) => { if (!m) ttsModels.delete(id); });
  }
  return found;
}

const SPEAK_RATE = 24000;
/** Fade the last few milliseconds out, so playback ends without a click. */
const FADE_SAMPLES = Math.round(SPEAK_RATE * 0.015);

/**
 * Gemini's audio as 16-bit mono PCM at 24 kHz. It can come as raw samples (audio/L16) or as a whole WAV file; a WAV's
 * header and trailing metadata chunks must not be played, or they sound as a burst of static at the end.
 * Null for any other rate or layout.
 */
export function pcmFromGemini(buf: Buffer, mime: string): Buffer | null {
  let rate = Number(/rate=(\d+)/i.exec(mime)?.[1] ?? SPEAK_RATE);
  let data = buf;
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') {
    let found: Buffer | null = null;
    for (let at = 12; at + 8 <= buf.length;) {
      const id = buf.toString('ascii', at, at + 4);
      const size = buf.readUInt32LE(at + 4);
      const start = at + 8;
      const end = Math.min(buf.length, start + size);
      if (id === 'fmt ' && end - start >= 16) {
        if (buf.readUInt16LE(start + 2) !== 1 || buf.readUInt16LE(start + 14) !== 16) return null; // mono, 16-bit only
        rate = buf.readUInt32LE(start + 4);
      } else if (id === 'data') {
        found = buf.subarray(start, end);
        break;
      }
      at = start + size + (size % 2);
    }
    if (!found) return null;
    data = found;
  }
  if (rate !== SPEAK_RATE) return null;
  const out = Buffer.from(data.subarray(0, data.length - (data.length % 2)));
  const n = out.length / 2;
  const fade = Math.min(FADE_SAMPLES, n);
  for (let i = 0; i < fade; i++) {
    const k = n - fade + i;
    out.writeInt16LE(Math.round(out.readInt16LE(k * 2) * (1 - (i + 1) / fade)), k * 2);
  }
  return out;
}

/**
 * Speak text with a Gemini voice (the account's key, else the server's). Returns 16-bit mono PCM at 24 kHz,
 * or null when there is no key or the call failed.
 */
export async function geminiSpeak(userId: string, text: string, voice?: string): Promise<Buffer | null> {
  const { key } = await geminiConfig(userId);
  if (!key || !text.trim()) return null;
  const model = await ttsModel(key);
  if (!model) return null;
  const voiceName = voice && GEMINI_VOICES.includes(voice) ? voice : DEFAULT_GEMINI_VOICE;
  try {
    const r = await fetch(`${API}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        // Only the words to say: any instruction placed here is read aloud with them.
        contents: [{ parts: [{ text }] }],
        generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } } },
      }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!r.ok) {
      console.warn('[voice] gemini tts failed', r.status, (await r.text().catch(() => '')).slice(0, 200));
      return null;
    }
    const j: any = await r.json();
    const part = (j?.candidates?.[0]?.content?.parts ?? []).find((p: any) => p?.inlineData?.data);
    if (!part) return null;
    const pcm = pcmFromGemini(Buffer.from(part.inlineData.data, 'base64'), String(part.inlineData.mimeType ?? ''));
    if (!pcm) console.warn('[voice] gemini tts gave audio in an unexpected format', part.inlineData.mimeType);
    return pcm;
  } catch (e: any) {
    console.warn('[voice] gemini tts failed', e?.message ?? e);
    return null;
  }
}
/** Inline audio limit of generateContent (the request body is capped near 20 MB). */
const MAX_INLINE_AUDIO = 18 * 1024 * 1024;

/**
 * Speech to text with Gemini (the account's key, else the server's). Used when xAI transcription is
 * unavailable. Returns null when there is no key or the call failed.
 */
export async function geminiTranscribe(userId: string | undefined, audio: Blob, language?: string): Promise<string | null> {
  const { key } = userId ? await geminiConfig(userId) : { key: serverKey() };
  if (!key || audio.size > MAX_INLINE_AUDIO) return null;
  const mime = (audio.type || 'audio/webm').split(';')[0];
  const lang = language && language !== 'auto' ? ` The speech is in language code "${language}".` : '';
  const prompt = `Transcribe this recording word for word.${lang} Reply with only the transcript, no notes. If nothing is said, reply with nothing.`;
  try {
    const r = await fetch(`${API}/v1beta/models/${encodeURIComponent(STT_MODEL)}:generateContent`, {
      method: 'POST',
      headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ inline_data: { mime_type: mime, data: Buffer.from(await audio.arrayBuffer()).toString('base64') } }, { text: prompt }] }],
        generationConfig: { temperature: 0 },
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!r.ok) {
      console.warn('[voice] gemini stt failed', r.status, (await r.text().catch(() => '')).slice(0, 200));
      return null;
    }
    const j: any = await r.json();
    const parts: any[] = j?.candidates?.[0]?.content?.parts ?? [];
    return parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('').trim();
  } catch (e: any) {
    console.warn('[voice] gemini stt failed', e?.message ?? e);
    return null;
  }
}

/** Check a key with a cheap authenticated call. */
async function verifyKey(key: string): Promise<string | null> {
  try {
    const r = await fetch(`${API}/v1beta/models?pageSize=1`, { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(12_000) });
    if (r.ok) return null;
    const j: any = await r.json().catch(() => ({}));
    const msg = j?.error?.message ?? `HTTP ${r.status}`;
    return r.status === 400 || r.status === 401 || r.status === 403 ? `Google rejected this key: ${msg}` : `Couldn’t check the key: ${msg}`;
  } catch (e: any) {
    return `Couldn’t reach Google: ${e?.message ?? e}`;
  }
}

// ---------- session ----------

/** JSON Schema (as used for xAI tools) -> Gemini Schema: upper-case types, no additionalProperties. */
function toGeminiSchema(s: any): any {
  if (!s || typeof s !== 'object') return s;
  const out: any = {};
  if (s.type) out.type = String(s.type).toUpperCase();
  if (s.description) out.description = s.description;
  if (s.enum) out.enum = s.enum;
  if (s.items) out.items = toGeminiSchema(s.items);
  if (s.properties && Object.keys(s.properties).length) {
    out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, toGeminiSchema(v)]));
    if (s.required?.length) out.required = s.required;
  }
  return out;
}

export function geminiSetup(p: { model: string; voice: string; language: string; instructions: string; tools: { name: string; description: string; parameters: any }[] }) {
  return {
    model: `models/${p.model}`,
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        voiceConfig: { prebuiltVoiceConfig: { voiceName: p.voice } },
        ...(p.language && p.language !== 'auto' ? { languageCode: p.language } : {}),
      },
    },
    systemInstruction: { parts: [{ text: p.instructions }] },
    tools: [{
      functionDeclarations: p.tools.map((t) => {
        const params = toGeminiSchema(t.parameters);
        return { name: t.name, description: t.description, ...(params.properties ? { parameters: params } : {}) };
      }),
    }],
    inputAudioTranscription: {},
    outputAudioTranscription: {},
  };
}

/** Mint a one-use token with the setup locked in. Returns the token and the WebSocket URL for the browser. */
export async function mintGeminiToken(userId: string, setup: ReturnType<typeof geminiSetup>): Promise<{ token: string; websocketUrl: string }> {
  const { key } = await geminiConfig(userId);
  if (!key) throw new Error('Gemini isn’t set up. Add your Gemini API key in Settings → Voice.');
  const body = {
    uses: 1,
    expireTime: new Date(Date.now() + 30 * 60_000).toISOString(),
    newSessionExpireTime: new Date(Date.now() + 2 * 60_000).toISOString(),
    bidiGenerateContentSetup: setup,
  };
  let lastErr = '';
  // v1beta is current; v1alpha is where ephemeral tokens started.
  for (const ver of ['v1beta', 'v1alpha']) {
    const r = await fetch(`${API}/${ver}/auth_tokens`, {
      method: 'POST',
      headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    }).catch((e) => ({ ok: false, status: 0, json: async () => ({ error: { message: String(e?.message ?? e) } }) }) as any);
    const j: any = await r.json().catch(() => ({}));
    if (r.ok && j?.name) {
      return { token: j.name, websocketUrl: `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.${ver}.GenerativeService.BidiGenerateContentConstrained?access_token=${encodeURIComponent(j.name)}` };
    }
    lastErr = j?.error?.message ?? `HTTP ${r.status}`;
    if (r.status !== 404) break;
  }
  throw new Error(`Gemini didn’t start the call: ${lastErr}`);
}

// ---------- Settings → Voice ----------

export const geminiApi = new Hono<AuthVars>();
geminiApi.use('*', requireUser);

const view = async (userId: string) => {
  const r = await rowOf(userId);
  const own = decrypt(r?.key_enc ?? null);
  const cfg = await geminiConfig(userId);
  return {
    configured: !!cfg.key,
    source: cfg.source,
    keyHint: own ? `…${own.slice(-4)}` : '',
    model: cfg.model,
    verifiedAt: r?.verified_at ?? null,
    models: GEMINI_MODELS,
    voices: GEMINI_VOICES,
  };
};

geminiApi.get('/', async (c) => c.json(await view(c.get('user').id)));

/** Save a key (checked with Google first) and/or the model. */
geminiApi.put('/', async (c) => {
  const userId = c.get('user').id;
  const b = await c.req.json<{ apiKey?: string; model?: string }>().catch(() => ({} as any));
  const model = String(b.model ?? '').trim().slice(0, 120) || (await rowOf(userId))?.model || DEFAULT_MODEL;
  if (!/^[a-z0-9][a-z0-9.\-]*$/i.test(model)) return c.json({ error: 'That doesn’t look like a model id' }, 400);
  const cur = await rowOf(userId);
  let keyEnc = cur?.key_enc ?? null;
  let verifiedAt = cur?.verified_at ?? null;
  if (typeof b.apiKey === 'string') {
    const key = b.apiKey.trim();
    if (!key) keyEnc = null;
    else {
      const err = await verifyKey(key);
      if (err) return c.json({ error: err }, 400);
      keyEnc = encryptKey(key);
      verifiedAt = now();
    }
  }
  if (!keyEnc && !serverKey()) return c.json({ error: 'Paste your Gemini API key from aistudio.google.com/apikey' }, 400);
  await db.prepare(`INSERT INTO gemini_settings(user_id,key_enc,model,verified_at,updated_at) VALUES (?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET key_enc=excluded.key_enc, model=excluded.model, verified_at=excluded.verified_at, updated_at=excluded.updated_at`)
        .run(userId, keyEnc, model, verifiedAt, now());
  return c.json(await view(userId));
});

/** Remove the key. Bots set to Gemini Live go back to the app's default voice. */
geminiApi.delete('/', async (c) => {
  const userId = c.get('user').id;
  await db.prepare('DELETE FROM gemini_settings WHERE user_id=?').run(userId);
  if (!serverKey()) {
    await db.prepare("UPDATE bots SET voice_engine='xai' WHERE user_id=? AND voice_engine='gemini'").run(userId);
    hub.emit(userId, { type: 'roster' });
  }
  return c.json(await view(userId));
});
