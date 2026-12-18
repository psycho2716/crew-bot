import crypto from 'node:crypto';
import net from 'node:net';
import OpenAI from 'openai';
import { db, now } from '../db.js';
import { env } from '../env.js';
import { newId } from '../lib/ids.js';
import { presetById, type ApiStyle } from './presets.js';

/**
 * Per-user AI provider settings. A user without a row uses xAI with the server's XAI_API_KEY.
 * API keys are stored AES-256-GCM encrypted with a key derived from SESSION_SECRET and are
 * never sent back to the browser.
 */

// Schema: server/migrations.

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
  /** The account this provider belongs to, so a "slug::model" choice can switch to its other providers. */
  userId?: string;
  /** Set when this is one of the account's extra providers (see extra_providers). */
  slug?: string;
  /** The model as written in settings ("slug::model" on an extra provider); `model` is the bare id sent to the API. */
  ref?: string;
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

export async function getProviderRow(userId: string): Promise<any | null> {
  return (await db.prepare('SELECT * FROM ai_providers WHERE user_id=?').get(userId) as any) ?? null;
}

export function storedKey(row: any): string {
  return decryptKey(row?.key_enc ?? null);
}

/** The provider a user's Bots talk to. Throws a readable error if none is usable. */
export async function providerFor(userId: string): Promise<ResolvedProvider> {
  const row = await getProviderRow(userId);
  if (row) {
    return { ...buildProvider({ preset: row.preset, baseURL: row.base_url, api: row.api === 'responses' ? 'responses' : 'chat', model: row.model, vision: !!row.vision, apiKey: storedKey(row) || (row.preset === 'xai' ? env.xaiKey : '') }), userId };
  }
  const d = serverDefault();
  if (!d) throw new Error('No AI provider is set up. Open Settings → AI provider and add one.');
  return { ...d, userId };
}

export async function saveProvider(userId: string, p: Omit<ProviderInput, 'apiKey'> & { apiKey?: string }) {
  const cur = await getProviderRow(userId);
  const keyEnc = p.apiKey === undefined ? cur?.key_enc ?? null : p.apiKey ? encryptKey(p.apiKey) : null;
  await db.prepare(`INSERT INTO ai_providers(user_id,preset,base_url,api,model,vision,key_enc,updated_at) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET preset=excluded.preset, base_url=excluded.base_url, api=excluded.api, model=excluded.model, vision=excluded.vision, key_enc=excluded.key_enc, updated_at=excluded.updated_at`)
        .run(userId, p.preset, p.baseURL, p.api, p.model, p.vision ? 1 : 0, keyEnc, now());
}

export async function clearProvider(userId: string) {
  await db.prepare('DELETE FROM ai_providers WHERE user_id=?').run(userId);
}

// ---------- extra providers ----------

/**
 * Providers next to the main one, so Auto can mix models from several (free Groq or NVIDIA models and a
 * paid xAI key, say). A model on one of them is stored as "<slug>::<model id>"; a plain id means the main
 * provider. The slug comes from the name when the provider is added and never changes afterwards.
 */
export const MODEL_REF_SEP = '::';
const SLUG = /^[a-z0-9][a-z0-9-]{0,29}$/;

export function providerSlug(name: string): string {
  return String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30).replace(/-+$/, '');
}

/** Split "groq::llama-3.3-70b" into its provider slug and model id. No slug: the main provider. */
export function splitModelRef(ref: string): { slug: string | null; model: string } {
  const s = String(ref ?? '');
  const i = s.indexOf(MODEL_REF_SEP);
  if (i <= 0) return { slug: null, model: s };
  const slug = s.slice(0, i);
  return SLUG.test(slug) ? { slug, model: s.slice(i + MODEL_REF_SEP.length) } : { slug: null, model: s };
}

export const modelRef = (slug: string | null | undefined, model: string) => (slug ? `${slug}${MODEL_REF_SEP}${model}` : model);

export interface ExtraProviderInput {
  name: string;
  preset: string;
  baseURL: string;
  api: ApiStyle;
  vision: boolean;
  /** undefined = keep the saved key; '' = remove it. */
  apiKey?: string;
  enabled?: boolean;
}

export async function listExtraProviderRows(userId: string): Promise<any[]> {
  return await db.prepare('SELECT * FROM extra_providers WHERE user_id=? ORDER BY created_at').all(userId) as any[];
}

export async function getExtraProviderRow(userId: string, idOrSlug: string): Promise<any | null> {
  return (await db.prepare('SELECT * FROM extra_providers WHERE user_id=? AND (id=? OR slug=?)').get(userId, idOrSlug, idOrSlug) as any) ?? null;
}

/** Add (no id) or change an extra provider. Returns its row. Throws a readable error. */
export async function saveExtraProvider(userId: string, p: ExtraProviderInput, id?: string): Promise<any> {
  const name = String(p.name ?? '').trim().slice(0, 60);
  if (!name) throw new Error('Give the provider a name');
  if (id) {
    const cur = await getExtraProviderRow(userId, id);
    if (!cur) throw new Error('No such provider');
    // A key is never carried over to a different host.
    const keyEnc = p.apiKey === undefined ? (cur.base_url === p.baseURL ? cur.key_enc : null) : p.apiKey ? encryptKey(p.apiKey) : null;
    await db.prepare('UPDATE extra_providers SET name=?, preset=?, base_url=?, api=?, vision=?, key_enc=?, enabled=?, updated_at=? WHERE id=? AND user_id=?')
            .run(name, p.preset, p.baseURL, p.api, p.vision ? 1 : 0, keyEnc, p.enabled === false ? 0 : 1, now(), cur.id, userId);
    return await getExtraProviderRow(userId, cur.id);
  }
  const slug = providerSlug(name);
  if (!SLUG.test(slug)) throw new Error('Use letters or numbers in the name');
  if (await getExtraProviderRow(userId, slug)) throw new Error(`You already have a provider called "${name}". Pick another name.`);
  const newRowId = newId('prv');
  await db.prepare(`INSERT INTO extra_providers(id,user_id,name,slug,preset,base_url,api,vision,key_enc,enabled,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(newRowId, userId, name, slug, p.preset, p.baseURL, p.api, p.vision ? 1 : 0, p.apiKey ? encryptKey(p.apiKey) : null, p.enabled === false ? 0 : 1, now(), now());
  return await getExtraProviderRow(userId, newRowId);
}

export async function deleteExtraProvider(userId: string, id: string): Promise<boolean> {
  const cur = await getExtraProviderRow(userId, id);
  if (!cur) return false;
  await db.prepare('DELETE FROM extra_providers WHERE id=? AND user_id=?').run(cur.id, userId);
  return true;
}

/** An extra provider row as a provider for `model`. */
export function buildExtraProvider(userId: string, row: any, model: string): ResolvedProvider {
  const p = buildProvider({ preset: row.preset, baseURL: row.base_url, api: row.api === 'responses' ? 'responses' : 'chat', model, vision: !!row.vision, apiKey: storedKey(row) });
  return { ...p, name: row.name, userId, slug: row.slug };
}

/** The enabled extra provider with this slug, set to `model`; null if there is none. */
export async function resolveExtraProvider(userId: string, slug: string, model: string): Promise<ResolvedProvider | null> {
  const row = await getExtraProviderRow(userId, slug);
  if (!row || row.slug !== slug || !row.enabled) return null;
  return buildExtraProvider(userId, row, model);
}

/**
 * Make one of the extra providers the account's default (main) provider, with `model` as its default
 * model. The old main provider becomes an extra provider, so nothing is lost, and every saved model
 * choice (Auto tiers, the free list, Bots' models) is rewritten so it keeps pointing at the same model.
 */
export async function makeExtraDefault(userId: string, id: string, model: string, presetName: (preset: string) => string): Promise<void> {
  const x = await getExtraProviderRow(userId, id);
  if (!x) throw new Error('No such provider');
  const m = String(model ?? '').trim().slice(0, 200);
  if (!m || splitModelRef(m).slug) throw new Error('Give the default model as the provider’s own model id');
  const main = await getProviderRow(userId);

  // The old main provider moves into the list under a free name.
  let oldSlug: string | null = null;
  if (main) {
    const base = presetName(main.preset) || 'Previous provider';
    for (const name of [base, `${base} (previous)`, ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${base} ${n}`)]) {
      try {
        const row = await saveExtraProvider(userId, { name, preset: main.preset, baseURL: main.base_url, api: main.api === 'responses' ? 'responses' : 'chat', vision: !!main.vision, apiKey: storedKey(main) || undefined });
        oldSlug = row.slug;
        break;
      } catch (e: any) { if (!/already have a provider/i.test(String(e?.message))) throw e; }
    }
    if (!oldSlug) throw new Error('Rename one of your providers first: no free name is left for the current default.');
  }
  await saveProvider(userId, { preset: x.preset, baseURL: x.base_url, api: x.api === 'responses' ? 'responses' : 'chat', model: m, vision: !!x.vision, apiKey: storedKey(x) });
  await db.prepare('DELETE FROM extra_providers WHERE id=? AND user_id=?').run(x.id, userId);

  // Plain ids meant the old main provider; "<new slug>::id" now means the main one.
  const rewrite = (ref: string): string => {
    if (!ref) return ref;
    const r = splitModelRef(ref);
    if (r.slug === x.slug) return r.model;
    if (!r.slug && oldSlug && ref !== 'auto') return modelRef(oldSlug, ref);
    return ref;
  };
  const routing = await db.prepare('SELECT fast, standard, powerful, free_list FROM model_routing WHERE user_id=?').get(userId) as any;
  if (routing) {
    let list: string[] | null = null;
    try { const v = routing.free_list ? JSON.parse(routing.free_list) : null; if (Array.isArray(v)) list = v.map(String).map(rewrite); } catch { /* keep as is */ }
    await db.prepare('UPDATE model_routing SET fast=?, standard=?, powerful=?, free_list=? WHERE user_id=?')
            .run(rewrite(routing.fast ?? ''), rewrite(routing.standard ?? ''), rewrite(routing.powerful ?? ''), list ? JSON.stringify(list) : routing.free_list, userId);
  }
  const bots = await db.prepare('SELECT id, model FROM bots WHERE user_id=?').all(userId) as any[];
  for (const b of bots) {
    const next = b.model ? rewrite(String(b.model)) : b.model;
    if (next !== b.model) await db.prepare('UPDATE bots SET model=? WHERE id=?').run(next, b.id);
  }
  const prices = await db.prepare('SELECT model FROM model_prices WHERE user_id=?').all(userId) as any[];
  for (const p of prices) {
    const next = rewrite(String(p.model));
    if (next !== p.model) await db.prepare('UPDATE model_prices SET model=? WHERE user_id=? AND model=?').run(next, userId, p.model).catch(() => { /* a price for that name already exists */ });
  }
}
