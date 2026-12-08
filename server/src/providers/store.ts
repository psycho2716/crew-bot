import crypto from 'node:crypto';
import net from 'node:net';
import OpenAI from 'openai';
import { db, now } from '../db.js';
import { env } from '../env.js';
import { presetById, type ApiStyle } from './presets.js';

/**
 * Per-user AI provider settings. A user without a row uses xAI with the server's XAI_API_KEY.
 * API keys are stored AES-256-GCM encrypted with a key derived from SESSION_SECRET and are
 * never sent back to the browser.
 */

db.exec(`
CREATE TABLE IF NOT EXISTS ai_providers (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  preset TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api TEXT NOT NULL,
  model TEXT NOT NULL,
  vision INTEGER NOT NULL DEFAULT 1,
  key_enc TEXT,
  updated_at INTEGER NOT NULL
);
`);

// ---------- key encryption ----------

const encKey = crypto.createHash('sha256').update(`ai-provider-keys:${env.sessionSecret}`).digest();

export function encryptKey(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', encKey, iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), ct].map((b) => b.toString('base64')).join('.');
}

export function decryptKey(enc: string | null): string {
  if (!enc) return '';
  try {
    const [iv, tag, ct] = enc.split('.').map((s) => Buffer.from(s, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', encKey, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
  } catch {
    // SESSION_SECRET changed: the key can't be read any more, so the user has to enter it again.
    return '';
  }
}

// ---------- base URL policy ----------

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);
/** Local installs (server bound to loopback) may use local model servers such as Ollama. */
const localInstall = LOOPBACK.has(env.host);

function isPrivateIp(h: string): boolean {
  if (net.isIPv4(h)) {
    const [a, b] = h.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (net.isIPv6(h)) {
    const x = h.toLowerCase();
    return x === '::1' || x === '::' || x.startsWith('fc') || x.startsWith('fd') || x.startsWith('fe80') || x.startsWith('::ffff:');
  }
  return false;
}

/** Returns a normalised base URL, or an error message. */
export function checkBaseUrl(raw: string): { url: string } | { error: string } {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return { error: 'Enter a full URL, like https://openrouter.ai/api/v1' }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { error: 'The URL must start with https://' };
  if (u.username || u.password) return { error: 'Put the API key in the key field, not in the URL' };
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const internal = LOOPBACK.has(host) || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || isPrivateIp(host);
  if (!localInstall) {
    // On a shared server, a user-chosen URL must not reach the server's own network.
    if (internal) return { error: 'Local and private network addresses are only allowed when this server runs on your own machine' };
    if (u.protocol !== 'https:') return { error: 'The URL must start with https://' };
  } else if (u.protocol === 'http:' && !internal) {
    return { error: 'Use https:// for providers on the internet' };
  }
  u.hash = '';
  u.search = '';
  return { url: u.toString().replace(/\/+$/, '') };
}

// ---------- resolved provider ----------

export interface ResolvedProvider {
  preset: string;
  name: string;
  baseURL: string;
  api: ApiStyle;
  model: string;
  vision: boolean;
  /** xAI-only extras: web_search / x_search tools, encrypted reasoning, /responses/compact. */
  isXai: boolean;
  client: OpenAI;
}

export interface ProviderInput {
  preset: string;
  baseURL: string;
  api: ApiStyle;
  model: string;
  vision: boolean;
  apiKey: string;
}

const clients = new Map<string, OpenAI>();

/** Adds OpenRouter's `provider.data_collection: "deny"` to every JSON request body. */
const noDataCollectionFetch: typeof fetch = (input: any, init?: any) => {
  if (init && typeof init.body === 'string' && init.body.startsWith('{')) {
    try {
      const body = JSON.parse(init.body);
      body.provider = { ...(body.provider ?? {}), data_collection: 'deny' };
      init = { ...init, body: JSON.stringify(body) };
    } catch { /* not JSON; send as is */ }
  }
  return fetch(input, init);
};

function clientFor(baseURL: string, apiKey: string): OpenAI {
  const k = `${baseURL}\n${apiKey}`;
  let c = clients.get(k);
  if (!c) {
    c = new OpenAI({
      apiKey: apiKey || 'not-needed',
      baseURL,
      timeout: 360_000,
      maxRetries: 2,
      // OpenRouter uses these to label traffic; other providers ignore them.
      defaultHeaders: baseURL.includes('openrouter.ai') ? { 'HTTP-Referer': env.appUrl, 'X-Title': 'Crewbot' } : undefined,
      // OpenRouter: only use model hosts that don't store or train on prompts.
      ...(baseURL.includes('openrouter.ai') ? { fetch: noDataCollectionFetch } : {}),
    });
    if (clients.size > 200) clients.clear();
    clients.set(k, c);
  }
  return c;
}

export function buildProvider(p: ProviderInput): ResolvedProvider {
  const isXai = p.preset === 'xai' || /(^|\.)x\.ai$/.test(safeHost(p.baseURL));
  return {
    preset: p.preset,
    name: presetById(p.preset)?.name ?? 'Custom',
    baseURL: p.baseURL,
    api: p.api,
    model: p.model,
    vision: p.vision,
    isXai,
    client: clientFor(p.baseURL, p.apiKey),
  };
}

const safeHost = (u: string) => { try { return new URL(u).hostname; } catch { return ''; } };

export function serverDefault(): ResolvedProvider | null {
  if (!env.xaiKey) return null;
  return buildProvider({ preset: 'xai', baseURL: 'https://api.x.ai/v1', api: 'responses', model: env.xaiModel, vision: true, apiKey: env.xaiKey });
}

export function getProviderRow(userId: string): any | null {
  return (db.prepare('SELECT * FROM ai_providers WHERE user_id=?').get(userId) as any) ?? null;
}

export function storedKey(row: any): string {
  return decryptKey(row?.key_enc ?? null);
}

/** The provider a user's Bots talk to. Throws a readable error if none is usable. */
export function providerFor(userId: string): ResolvedProvider {
  const row = getProviderRow(userId);
  if (row) {
    return buildProvider({ preset: row.preset, baseURL: row.base_url, api: row.api === 'responses' ? 'responses' : 'chat', model: row.model, vision: !!row.vision, apiKey: storedKey(row) || (row.preset === 'xai' ? env.xaiKey : '') });
  }
  const d = serverDefault();
  if (!d) throw new Error('No AI provider is set up. Open Settings → AI provider and add one.');
  return d;
}

export function saveProvider(userId: string, p: Omit<ProviderInput, 'apiKey'> & { apiKey?: string }) {
  const cur = getProviderRow(userId);
  const keyEnc = p.apiKey === undefined ? cur?.key_enc ?? null : p.apiKey ? encryptKey(p.apiKey) : null;
  db.prepare(`INSERT INTO ai_providers(user_id,preset,base_url,api,model,vision,key_enc,updated_at) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET preset=excluded.preset, base_url=excluded.base_url, api=excluded.api, model=excluded.model, vision=excluded.vision, key_enc=excluded.key_enc, updated_at=excluded.updated_at`)
    .run(userId, p.preset, p.baseURL, p.api, p.model, p.vision ? 1 : 0, keyEnc, now());
}

export function clearProvider(userId: string) {
  db.prepare('DELETE FROM ai_providers WHERE user_id=?').run(userId);
}
