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

db.exec(`
CREATE TABLE IF NOT EXISTS gemini_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  key_enc TEXT,
  model TEXT NOT NULL,
  verified_at INTEGER,
  updated_at INTEGER NOT NULL
);
`);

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
const rowOf = (userId: string) => (db.prepare('SELECT * FROM gemini_settings WHERE user_id=?').get(userId) as any) ?? null;

export function geminiConfig(userId: string): { key: string; model: string; source: 'account' | 'server' | null } {
  const r = rowOf(userId);
  const own = decrypt(r?.key_enc ?? null);
  const key = own || serverKey();
  return { key, model: r?.model || DEFAULT_MODEL, source: own ? 'account' : key ? 'server' : null };
}

export const geminiReady = (userId: string) => !!geminiConfig(userId).key;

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
  const { key } = geminiConfig(userId);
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

const view = (userId: string) => {
  const r = rowOf(userId);
  const own = decrypt(r?.key_enc ?? null);
  const cfg = geminiConfig(userId);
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

geminiApi.get('/', (c) => c.json(view(c.get('user').id)));

/** Save a key (checked with Google first) and/or the model. */
geminiApi.put('/', async (c) => {
  const userId = c.get('user').id;
  const b = await c.req.json<{ apiKey?: string; model?: string }>().catch(() => ({} as any));
  const model = String(b.model ?? '').trim().slice(0, 120) || rowOf(userId)?.model || DEFAULT_MODEL;
  if (!/^[a-z0-9][a-z0-9.\-]*$/i.test(model)) return c.json({ error: 'That doesn’t look like a model id' }, 400);
  const cur = rowOf(userId);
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
  db.prepare(`INSERT INTO gemini_settings(user_id,key_enc,model,verified_at,updated_at) VALUES (?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET key_enc=excluded.key_enc, model=excluded.model, verified_at=excluded.verified_at, updated_at=excluded.updated_at`)
    .run(userId, keyEnc, model, verifiedAt, now());
  return c.json(view(userId));
});

/** Remove the key. Bots set to Gemini Live go back to the app's default voice. */
geminiApi.delete('/', (c) => {
  const userId = c.get('user').id;
  db.prepare('DELETE FROM gemini_settings WHERE user_id=?').run(userId);
  if (!serverKey()) {
    db.prepare("UPDATE bots SET voice_engine='xai' WHERE user_id=? AND voice_engine='gemini'").run(userId);
    hub.emit(userId, { type: 'roster' });
  }
  return c.json(view(userId));
});
