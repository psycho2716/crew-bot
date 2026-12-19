import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Several AI providers: storage, "slug::model" choices, and switching provider per model. */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-prv-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.DATABASE_URL = 'memory://';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.TEAMMATES_NO_SCHEDULER = '1';

const { db, now } = await import('../src/db.js');
const store = await import('../src/providers/store.js');
const { withModel } = await import('../src/providers/auto.js');

const userId = 'usr_prv';
const otherUser = 'usr_prv_other';
for (const [id, email] of [[userId, 'prv@test.local'], [otherUser, 'other@test.local']]) {
  await db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, email, 'Tester', now());
}
await store.saveProvider(userId, { preset: 'nvidia', baseURL: 'https://integrate.api.nvidia.com/v1', api: 'chat', model: 'meta/llama-3.3-70b-instruct', vision: false, apiKey: 'nv-test-key-1234' });

test('model refs split on the first "::" only when the prefix is a slug', () => {
  assert.deepEqual(store.splitModelRef('xai::grok-4.7'), { slug: 'xai', model: 'grok-4.7' });
  assert.deepEqual(store.splitModelRef('open-router::x-ai/grok-4.7:free'), { slug: 'open-router', model: 'x-ai/grok-4.7:free' });
  assert.deepEqual(store.splitModelRef('meta/llama-3.3-70b-instruct'), { slug: null, model: 'meta/llama-3.3-70b-instruct' });
  assert.deepEqual(store.splitModelRef('Weird Name::m'), { slug: null, model: 'Weird Name::m' });
  assert.equal(store.modelRef('groq', 'llama-3.3-70b-versatile'), 'groq::llama-3.3-70b-versatile');
  assert.equal(store.modelRef(null, 'gpt-5'), 'gpt-5');
});

test('extra providers are saved with an encrypted key, a fixed slug and unique names', async () => {
  const row = await store.saveExtraProvider(userId, { name: 'xAI Paid', preset: 'xai', baseURL: 'https://api.x.ai/v1', api: 'responses', vision: true, apiKey: 'xai-secret-key-9876' });
  assert.equal(row.slug, 'xai-paid');
  assert.ok(row.key_enc && !String(row.key_enc).includes('xai-secret'));
  assert.equal(store.storedKey(row), 'xai-secret-key-9876');
  await assert.rejects(store.saveExtraProvider(userId, { name: 'XAI paid', preset: 'xai', baseURL: 'https://api.x.ai/v1', api: 'responses', vision: true }), /already have/);
  // Renaming keeps the slug, so stored "xai-paid::model" choices keep working.
  const renamed = await store.saveExtraProvider(userId, { name: 'Grok (paid)', preset: 'xai', baseURL: 'https://api.x.ai/v1', api: 'responses', vision: true }, row.id);
  assert.equal(renamed.slug, 'xai-paid');
  assert.equal(store.storedKey(renamed), 'xai-secret-key-9876');
});

test('changing the base URL drops the saved key', async () => {
  const row = await store.saveExtraProvider(userId, { name: 'Groq', preset: 'groq', baseURL: 'https://api.groq.com/openai/v1', api: 'chat', vision: false, apiKey: 'gsk-test-1111' });
  const moved = await store.saveExtraProvider(userId, { name: 'Groq', preset: 'custom', baseURL: 'https://example.com/v1', api: 'chat', vision: false }, row.id);
  assert.equal(store.storedKey(moved), '');
  await store.deleteExtraProvider(userId, row.id);
});

test('withModel switches to the extra provider for "slug::model" and back for plain ids', async () => {
  const base = await store.providerFor(userId);
  assert.equal(base.userId, userId);
  const grok = await withModel(base, 'xai-paid::grok-4.7');
  assert.equal(grok.baseURL, 'https://api.x.ai/v1');
  assert.equal(grok.model, 'grok-4.7');
  assert.equal(grok.api, 'responses');
  assert.equal(grok.isXai, true);
  assert.equal(grok.slug, 'xai-paid');
  // Fallbacks and usage compare against tier choices, which hold the full ref.
  assert.equal(grok.ref, 'xai-paid::grok-4.7');
  const plain = await withModel(base, 'meta/llama-3.1-8b-instruct');
  assert.equal(plain.baseURL, 'https://integrate.api.nvidia.com/v1');
  assert.equal(plain.model, 'meta/llama-3.1-8b-instruct');
  assert.equal(plain.slug, undefined);
  assert.equal(plain.ref, undefined);
});

test('a turned-off or unknown provider falls back to the default model, never another user\'s provider', async () => {
  const base = await store.providerFor(userId);
  const row = await store.getExtraProviderRow(userId, 'xai-paid');
  await store.saveExtraProvider(userId, { name: row.name, preset: 'xai', baseURL: row.base_url, api: 'responses', vision: true, enabled: false }, row.id);
  const off = await withModel(base, 'xai-paid::grok-4.7');
  assert.equal(off.baseURL, 'https://integrate.api.nvidia.com/v1');
  assert.equal(off.model, 'meta/llama-3.3-70b-instruct');

  // Another account's slug never resolves to this account's provider (or the reverse).
  await store.saveExtraProvider(otherUser, { name: 'Mine', preset: 'xai', baseURL: 'https://api.x.ai/v1', api: 'responses', vision: true, apiKey: 'other-key-5555' });
  const stolen = await withModel(base, 'mine::grok-4.7');
  assert.equal(stolen.baseURL, 'https://integrate.api.nvidia.com/v1');
  assert.equal(stolen.model, 'meta/llama-3.3-70b-instruct');
});

test('making an extra provider the default swaps them and keeps every saved model choice working', async () => {
  const u = 'usr_prv_swap';
  await db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(u, 'swap@test.local', 'Tester', now());
  await store.saveProvider(u, { preset: 'nvidia', baseURL: 'https://integrate.api.nvidia.com/v1', api: 'chat', model: 'meta/llama-3.3-70b-instruct', vision: false, apiKey: 'nv-swap-key' });
  const x = await store.saveExtraProvider(u, { name: 'Grok', preset: 'xai', baseURL: 'https://api.x.ai/v1', api: 'responses', vision: true, apiKey: 'xai-swap-key' });
  const { setRouting, getRouting } = await import('../src/providers/auto.js');
  await setRouting(u, { fast: 'meta/llama-3.3-70b-instruct', powerful: 'grok::grok-4.7', freeList: ['meta/llama-3.3-70b-instruct'] });

  await assert.rejects(store.makeExtraDefault(u, x.id, '', () => 'NVIDIA NIM'));
  await store.makeExtraDefault(u, x.id, 'grok-4.7', () => 'NVIDIA NIM');

  const main = await store.getProviderRow(u);
  assert.equal(main.preset, 'xai');
  assert.equal(main.model, 'grok-4.7');
  assert.equal(store.storedKey(main), 'xai-swap-key');
  const rows = await store.listExtraProviderRows(u);
  assert.deepEqual(rows.map((r: any) => r.slug), ['nvidia-nim']);
  assert.equal(store.storedKey(rows[0]), 'nv-swap-key');
  const r = await getRouting(u);
  assert.equal(r.fast, 'nvidia-nim::meta/llama-3.3-70b-instruct');
  assert.equal(r.powerful, 'grok-4.7');
  assert.deepEqual(r.freeList, ['nvidia-nim::meta/llama-3.3-70b-instruct']);
});

test('models fall into the Auto tier their name and size fit (shared with the Settings lists)', async () => {
  const { modelClass } = await import('../src/providers/tiers.js');
  assert.equal(modelClass('openrouter::qwen/qwen3-8b'), 'fast');
  assert.equal(modelClass('gemini-2.5-flash'), 'fast');
  assert.equal(modelClass('openrouter::x-ai/grok-4-pro'), 'powerful');
  assert.equal(modelClass('meta/llama-3.1-405b-instruct'), 'powerful');
  assert.equal(modelClass('nvidia/nemotron-3.5-super-vl'), 'powerful');
  assert.equal(modelClass('qwen/qwen3-235b-a22b'), 'powerful');
  assert.equal(modelClass('mistral-medium-3'), 'standard');
  assert.equal(modelClass('groq::whisper-large-v3'), null, 'speech models are in no tier');
  assert.equal(modelClass('openrouter::qwen/qwen3-8b:free'), 'fast', 'OpenRouter tags');
  assert.equal(modelClass('openrouter::deepseek/deepseek-r1:free'), 'powerful');
  assert.equal(modelClass('qwen2.5:7b'), 'fast', 'Ollama sizes');
  const { fitsTier } = await import('../src/providers/tiers.js');
  assert.ok(fitsTier('openrouter::x-ai/grok-4.7', 'powerful'), 'a flagship with no size is listed under Powerful');
  assert.ok(fitsTier('openrouter::x-ai/grok-4.7', 'standard'));
  assert.ok(!fitsTier('openrouter::qwen/qwen3-8b', 'powerful'), 'an 8B model is not');
  assert.ok(!fitsTier('meta/llama-3.1-405b-instruct', 'fast'));
});
