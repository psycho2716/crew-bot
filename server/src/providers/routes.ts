import { Hono } from 'hono';
import { env } from '../env.js';
import { requireUser, type AuthVars } from '../lib/auth.js';
import { PRESETS, presetById, type ApiStyle } from './presets.js';
import { buildProvider, providerFor, checkBaseUrl, clearProvider, deleteExtraProvider, getExtraProviderRow, getProviderRow, listExtraProviderRows, modelRef, makeExtraDefault, saveExtraProvider, saveProvider, splitModelRef, storedKey, type ExtraProviderInput, type ProviderInput } from './store.js';
import { completeText } from './adapt.js';
import { extraListings, freeInListing, freeLabels, freeModels, getRouting, inputLabels, inputLabelsFromListing, lastPick, listModelInfo, setRouting, tierModels } from './auto.js';
import { db } from '../db.js';
import { getLimits, listOwnPrices, setLimits, setOwnPrice, spending } from './budget.js';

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
  if (splitModelRef(model).slug) return 'Pick a model this provider lists. Models on your other providers go in the Auto tiers or a Bot’s own model.';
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
    const extra = await extraCatalog(userId, c.req.query('refresh') === '1');
    return c.json({ ...info, models: [...models, ...extra.models], free: await freeLabels(userId, p), inputs: { ...inputs, ...extra.inputs }, providers: extra.providers });
  } catch (e: any) {
    const extra = await extraCatalog(userId).catch(() => ({ models: [] as string[], inputs: {}, providers: [] }));
    return c.json({ ...info, models: extra.models, free: await freeLabels(userId, p).catch(() => ({})), inputs: { ...(await inputLabels(p.baseURL, [p.model]).catch(() => ({}))), ...extra.inputs }, providers: extra.providers, error: describeError(e) });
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

// ---------- extra providers ----------

/** The extra providers' models for the pickers, as "slug::model". */
async function extraCatalog(userId: string, refresh = false) {
  const models: string[] = [];
  const inputs: Record<string, string[]> = {};
  const providers: { slug: string; name: string; count: number; error?: string }[] = [];
  for (const l of await extraListings(userId, refresh)) {
    providers.push({ slug: l.slug, name: l.name, count: l.models.length, ...(l.error ? { error: describeError({ message: l.error }) } : {}) });
    const labels = await inputLabels(l.baseURL, l.models, l.inputs).catch(() => ({} as Record<string, string[]>));
    for (const m of l.models) {
      const ref = modelRef(l.slug, m);
      models.push(ref);
      if (labels[m]) inputs[ref] = labels[m];
    }
  }
  return { models, inputs, providers };
}

function extraView(r: any) {
  const key = storedKey(r);
  return { id: r.id, name: r.name, slug: r.slug, preset: r.preset, baseURL: r.base_url, api: r.api as ApiStyle, vision: !!r.vision, enabled: !!r.enabled, hasKey: !!key, keyHint: keyHint(key), updatedAt: r.updated_at };
}

/**
 * Validate an extra provider from the browser. `cur` is the saved row when changing one. `apiKey`
 * undefined keeps the saved key, only while the base URL stays the same. The server's own xAI key is
 * never lent to an extra provider.
 */
function parseExtra(b: any, cur: any | null): { input: ExtraProviderInput; key: string } | string {
  const preset = presetById(String(b?.preset ?? cur?.preset ?? ''));
  if (!preset) return 'Pick a provider';
  const base = checkBaseUrl(String(b?.baseURL || cur?.base_url || preset.baseURL));
  if ('error' in base) return base.error;
  const name = String(b?.name ?? cur?.name ?? preset.name).trim().slice(0, 60);
  const api: ApiStyle = (b?.api ?? cur?.api ?? preset.api) === 'responses' ? 'responses' : 'chat';
  const vision = b?.vision === undefined ? (cur ? !!cur.vision : true) : b.vision !== false;
  const enabled = b?.enabled === undefined ? (cur ? !!cur.enabled : true) : !!b.enabled;
  let apiKey: string | undefined;
  let key: string;
  if (typeof b?.apiKey === 'string') { key = b.apiKey.trim().slice(0, 1000); apiKey = key; }
  else if (cur && cur.base_url === base.url) { apiKey = undefined; key = storedKey(cur); }
  else { apiKey = ''; key = ''; }
  if (!key && !preset.keyOptional) return `Enter your ${preset.name} API key`;
  return { input: { name, preset: preset.id, baseURL: base.url, api, vision, apiKey, enabled }, key };
}

providerApi.get('/extra', async (c) => {
  return c.json({ providers: (await listExtraProviderRows(c.get('user').id)).map(extraView) });
});

providerApi.post('/extra', async (c) => {
  const userId = c.get('user').id;
  const r = parseExtra(await c.req.json().catch(() => ({})), null);
  if (typeof r === 'string') return c.json({ error: r }, 400);
  try { return c.json({ provider: extraView(await saveExtraProvider(userId, r.input)) }); }
  catch (e: any) { return c.json({ error: e?.message ?? String(e) }, 400); }
});

providerApi.patch('/extra/:id', async (c) => {
  const userId = c.get('user').id;
  const cur = await getExtraProviderRow(userId, c.req.param('id'));
  if (!cur) return c.json({ error: 'No such provider' }, 404);
  const r = parseExtra(await c.req.json().catch(() => ({})), cur);
  if (typeof r === 'string') return c.json({ error: r }, 400);
  try { return c.json({ provider: extraView(await saveExtraProvider(userId, r.input, cur.id)) }); }
  catch (e: any) { return c.json({ error: e?.message ?? String(e) }, 400); }
});

/** Make an extra provider the default one; the current default joins the list. */
providerApi.post('/extra/:id/default', async (c) => {
  const userId = c.get('user').id;
  const b = await c.req.json().catch(() => ({})) as any;
  try {
    await makeExtraDefault(userId, c.req.param('id'), String(b.model ?? ''), (id) => presetById(id)?.name ?? '');
  } catch (e: any) { return c.json({ error: e?.message ?? 'Could not change the default provider' }, 400); }
  return c.json({ ok: true });
});

providerApi.delete('/extra/:id', async (c) => {
  const ok = await deleteExtraProvider(c.get('user').id, c.req.param('id'));
  return ok ? c.json({ ok: true }) : c.json({ error: 'No such provider' }, 404);
});

/**
 * Check an extra provider's settings by listing its models: this proves the URL and key work and costs
 * nothing, unlike a test prompt. `id` uses that provider's saved key when none is typed.
 */
providerApi.post('/extra/test', async (c) => {
  const userId = c.get('user').id;
  const b = await c.req.json().catch(() => ({}));
  const cur = b?.id ? await getExtraProviderRow(userId, String(b.id)) : null;
  const r = parseExtra(b, cur);
  if (typeof r === 'string') return c.json({ ok: false, error: r }, 400);
  const p = buildProvider({ preset: r.input.preset, baseURL: r.input.baseURL, api: r.input.api, model: '', vision: r.input.vision, apiKey: r.key });
  const t0 = Date.now();
  try {
    const raw: any[] = [];
    for await (const m of (await p.client.models.list({ timeout: 15_000 } as any)) as any) {
      if (m?.id) raw.push(m);
      if (raw.length >= 2000) break;
    }
    const free = freeInListing(p.baseURL, raw);
    return c.json({ ok: true, ms: Date.now() - t0, models: raw.length, free: Object.keys(free).length });
  } catch (e: any) {
    return c.json({ ok: false, error: describeError(e) });
  }
});

// ---------- spending limits for paid models ----------

const BUDGET_MAX_USD = 100_000;
const usdOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > BUDGET_MAX_USD) throw new Error('Limits must be dollar amounts of 0 or more');
  return n;
};

providerApi.get('/budget', async (c) => {
  const userId = c.get('user').id;
  return c.json({ limits: await getLimits(userId), spend: await spending(userId), prices: await listOwnPrices(userId) });
});

providerApi.put('/budget', async (c) => {
  const userId = c.get('user').id;
  const b = await c.req.json().catch(() => ({})) as any;
  try {
    await setLimits(userId, { enforced: !!b.enforced, dailyUsd: usdOrNull(b.dailyUsd), monthlyUsd: usdOrNull(b.monthlyUsd), perTurnUsd: usdOrNull(b.perTurnUsd) });
  } catch (e: any) { return c.json({ error: e?.message ?? 'Could not save the limits' }, 400); }
  return c.json({ limits: await getLimits(userId), spend: await spending(userId) });
});

/** Set a model's price (dollars per million tokens), or remove it with inputPerM: null. */
providerApi.put('/budget/price', async (c) => {
  const userId = c.get('user').id;
  const b = await c.req.json().catch(() => ({})) as any;
  try {
    await setOwnPrice(userId, String(b.model ?? ''), b.inputPerM === null ? null : usdOrNull(b.inputPerM), usdOrNull(b.outputPerM));
  } catch (e: any) { return c.json({ error: e?.message ?? 'Could not save the price' }, 400); }
  return c.json({ prices: await listOwnPrices(userId) });
});
