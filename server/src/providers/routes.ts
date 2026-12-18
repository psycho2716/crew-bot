import { Hono } from 'hono';
import { env } from '../env.js';
import { requireUser, type AuthVars } from '../lib/auth.js';
import { PRESETS, presetById, type ApiStyle } from './presets.js';
import { buildProvider, providerFor, checkBaseUrl, clearProvider, getProviderRow, saveProvider, storedKey, type ProviderInput } from './store.js';
import { completeText } from './adapt.js';
import { freeInListing, freeLabels, freeModels, getRouting, inputLabels, inputLabelsFromListing, lastPick, listModelInfo, setRouting, tierModels } from './auto.js';
import { db } from '../db.js';

/** Settings → AI provider. Mounted at /api/ai-provider. */
export const providerApi = new Hono<AuthVars>();
providerApi.use('*', requireUser);

const keyHint = (k: string) => (k ? `…${k.slice(-4)}` : '');

async function currentView(userId: string) {
  const row = await getProviderRow(userId);
  if (!row) return null;
  const key = storedKey(row);
  return { preset: row.preset, baseURL: row.base_url, api: row.api as ApiStyle, model: row.model, vision: !!row.vision, hasKey: !!key, keyHint: keyHint(key), updatedAt: row.updated_at };
}

providerApi.get('/', async (c) => {
  return c.json({
    presets: PRESETS,
    current: await currentView(c.get('user').id),
    serverDefault: env.xaiKey ? { name: 'xAI (Grok)', model: env.xaiModel } : null,
  });
});

/**
 * Validate a provider from the browser. `apiKey` undefined means "keep the saved key", which is only
 * allowed while the base URL stays the same, so a saved key is never sent to a new host.
 */
async function parse(userId: string, b: any, opts: { requireKey?: boolean } = {}): Promise<{ input: ProviderInput; keyChanged: boolean } | string> {
  const preset = presetById(String(b?.preset ?? ''));
  if (!preset) return 'Pick a provider';
  const base = checkBaseUrl(String(b?.baseURL || preset.baseURL));
  if ('error' in base) return base.error;
  const model = String(b?.model ?? '').trim().slice(0, 200);
  if (!model) return 'Enter a model name';
  const api: ApiStyle = b?.api === 'responses' ? 'responses' : 'chat';
  const vision = b?.vision !== false;

  let apiKey: string;
  let keyChanged = true;
  if (typeof b?.apiKey === 'string') apiKey = b.apiKey.trim().slice(0, 1000);
  else {
    const row = await getProviderRow(userId);
    if (row && row.base_url === base.url) { apiKey = storedKey(row); keyChanged = false; }
    else apiKey = ''; // new host: never carry the saved key over
  }
  if (opts.requireKey !== false && !apiKey && !preset.keyOptional && !(preset.id === 'xai' && env.xaiKey)) return `Enter your ${preset.name} API key`;
  return { input: { preset: preset.id, baseURL: base.url, api, model, vision, apiKey }, keyChanged };
}

/** For xAI without a key of the user's own, use the server's key. */
const withServerKey = (p: ProviderInput): ProviderInput => (p.preset === 'xai' && !p.apiKey ? { ...p, apiKey: env.xaiKey } : p);

function describeError(e: any): string {
  const status = e?.status;
  const msg = String(e?.error?.message ?? e?.message ?? e).slice(0, 300);
  if (status === 401 || status === 403 || /api key/i.test(msg)) return `The provider rejected the API key (${status}). ${msg}`;
  if (status === 404) return `Not found (404). Check the base URL and the model name. ${msg}`;
  if (status === 429) return `Rate limited or out of credits (429). ${msg}`;
  if (e?.code === 'ECONNREFUSED' || /ECONNREFUSED|fetch failed|Connection error/i.test(msg)) return `Couldn’t reach ${'the provider'}. Check the base URL. ${msg}`;
  return msg;
}

providerApi.put('/', async (c) => {
  const userId = c.get('user').id;
  const r = await parse(userId, await c.req.json().catch(() => ({})));
  if (typeof r === 'string') return c.json({ error: r }, 400);
  const { input, keyChanged } = r;
  await saveProvider(userId, { ...input, apiKey: keyChanged ? input.apiKey : undefined });
  return c.json({ current: await currentView(userId) });
});

providerApi.delete('/', async (c) => {
  await clearProvider(c.get('user').id);
  return c.json({ current: null });
});

/** Send a one-line prompt with these settings, without saving them. */
providerApi.post('/test', async (c) => {
  const userId = c.get('user').id;
  const r = await parse(userId, await c.req.json().catch(() => ({})));
  if (typeof r === 'string') return c.json({ ok: false, error: r }, 400);
  const p = buildProvider(withServerKey(r.input));
  const t0 = Date.now();
  try {
    const reply = await Promise.race([
      completeText(p, 'You are a connection test. Reply with exactly: OK', 'Say OK.'),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('No answer after 45 seconds')), 45_000)),
    ]);
    return c.json({ ok: true, ms: Date.now() - t0, reply: reply.slice(0, 120) });
  } catch (e: any) {
    return c.json({ ok: false, error: describeError(e) });
  }
});

/** Models of the provider this account uses now, for the per-Bot model picker in the chat. `free` = models that cost nothing. */
providerApi.get('/current-models', async (c) => {
  const userId = c.get('user').id;
  let p;
  try { p = await providerFor(userId); } catch (e: any) { return c.json({ provider: null, defaultModel: null, models: [], free: {}, error: e?.message }); }
  const info = { provider: p.name, defaultModel: p.model };
  try {
    const listing = await listModelInfo(userId, p, c.req.query('refresh') === '1');
    const models = listing.models;
    // What each model can read (text, image, audio…), for the labels in the pickers.
    const inputs = await inputLabels(p.baseURL, [...new Set([...models, p.model])], listing.inputs ?? {});
    return c.json({ ...info, models, free: await freeLabels(userId, p), inputs });
  } catch (e: any) {
    return c.json({ ...info, models: [], free: await freeLabels(userId, p).catch(() => ({})), inputs: await inputLabels(p.baseURL, [p.model]).catch(() => ({})), error: describeError(e) });
  }
});

/**
 * Auto model choice: the model for each tier (chosen or guessed), the free models (detected, and the
 * list Auto uses with free models only), and what Auto last picked for a Bot.
 */
providerApi.get('/auto', async (c) => {
  const userId = c.get('user').id;
  let p;
  try { p = await providerFor(userId); } catch (e: any) { return c.json({ error: e?.message }, 400); }
  const chosen = await getRouting(userId);
  const free = await freeModels(userId, p, chosen);
  const botId = c.req.query('botId');
  const own = botId ? (await db.prepare('SELECT 1 FROM bots WHERE id=? AND user_id=?').get(botId, userId) as any) : null;
  const last = own ? lastPick(botId!) : null;
  const freeInfo = { models: free.models, detected: free.detected, listed: free.listed, custom: chosen.freeList !== null };
  try {
    const tiers = await tierModels(userId, p);
    return c.json({ chosen, guessed: tiers.guessed, models: { fast: tiers.fast, standard: tiers.standard, powerful: tiers.powerful }, free: freeInfo, last });
  } catch (e: any) {
    // Free models only, and none are free: say so instead of showing paid models.
    return c.json({ chosen, guessed: { fast: '', powerful: '', standard: '' }, models: { fast: '', standard: '', powerful: '' }, free: freeInfo, last, error: e?.message ?? String(e) });
  }
});

providerApi.put('/auto', async (c) => {
  const userId = c.get('user').id;
  const b = await c.req.json<{ fast?: string; powerful?: string; standard?: string; freeOnly?: boolean; freeList?: string[] | null }>().catch(() => ({} as any));
  if (b.freeList !== undefined && b.freeList !== null && !Array.isArray(b.freeList)) return c.json({ error: 'freeList must be a list of model ids or null' }, 400);
  await setRouting(userId, { fast: b.fast, powerful: b.powerful, standard: b.standard, freeOnly: b.freeOnly === undefined ? undefined : !!b.freeOnly, freeList: b.freeList });
  return c.json({ ok: true, chosen: await getRouting(userId) });
});

/** Model ids the provider lists at GET /models, for suggestions. */
providerApi.post('/models', async (c) => {
  const userId = c.get('user').id;
  const b = await c.req.json().catch(() => ({}));
  const r = await parse(userId, { ...b, model: b?.model || 'x' }, { requireKey: false });
  if (typeof r === 'string') return c.json({ models: [], error: r });
  const p = buildProvider(withServerKey(r.input));
  try {
    const raw: any[] = [];
    for await (const m of (await p.client.models.list({ timeout: 15_000 } as any)) as any) {
      if (m?.id) raw.push(m);
      if (raw.length >= 2000) break;
    }
    return c.json({ models: [...new Set(raw.map((m) => String(m.id)))].sort(), free: freeInListing(p.baseURL, raw), inputs: await inputLabelsFromListing(p.baseURL, raw) });
  } catch (e: any) {
    return c.json({ models: [], error: describeError(e) });
  }
});
