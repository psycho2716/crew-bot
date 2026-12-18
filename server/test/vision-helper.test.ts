import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The vision helper: a model that can see images reads a picture for a Bot whose model can't. */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-vision-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.DATABASE_URL = 'memory://';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.TEAMMATES_NO_SCHEDULER = '1';
delete process.env.XAI_API_KEY;
delete process.env.GEMINI_API_KEY;

const { db, now } = await import('../src/db.js');
const { buildProvider } = await import('../src/providers/store.js');
const { isTextOnly } = await import('../src/providers/auto.js');
const { readImageForBot, visionCandidates } = await import('../src/agent/vision-helper.js');

const userId = 'usr_vision';
await db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, 'v@test.local', 'Tester', now());

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const fake = (model: string) => ({ provider: buildProvider({ preset: 'custom', baseURL: 'https://vision.test/v1', api: 'chat', model, vision: true, apiKey: 'k' }), via: 'test' });

test('falls through a model that refuses images, remembers it, and returns the next reading', async () => {
  const asked: { model: string; ask: string }[] = [];
  const res = await readImageForBot(userId, 'bot_x', PNG, 'Is there a decision diamond with two exits?', {
    candidates: [fake('text-only-model'), fake('seeing-model')],
    reader: async (p, _url, ask) => {
      asked.push({ model: p.model, ask });
      if (p.model === 'text-only-model') throw new Error('image input is not supported for this model');
      return 'Oval "Start" → rectangle "Read n" → diamond "n > 0?" (Yes → "Print", No → "End").';
    },
  });
  assert.equal(res.ok, true);
  assert.ok(res.ok && res.model === 'seeing-model' && /diamond/.test(res.text));
  assert.deepEqual(asked.map((a) => a.model), ['text-only-model', 'seeing-model']);
  assert.match(asked[1].ask, /decision diamond with two exits/);
  assert.equal(await isTextOnly('https://vision.test/v1', 'text-only-model'), true);
});

test('an empty answer or a plain failure tries the next model; all failing says why', async () => {
  const res = await readImageForBot(userId, 'bot_x', PNG, undefined, {
    candidates: [fake('empty-model'), fake('down-model')],
    reader: async (p) => { if (p.model === 'down-model') throw new Error('503 overloaded'); return ''; },
  });
  assert.equal(res.ok, false);
  assert.ok(!res.ok && /empty-model: empty answer/.test(res.error) && /down-model: 503 overloaded/.test(res.error));
  assert.equal(await isTextOnly('https://vision.test/v1', 'down-model'), false, 'a plain failure is not taken as "text only"');
});

test('with no vision model anywhere, it says how to get one', async () => {
  const list = await visionCandidates(userId);
  assert.equal(list.length, 0);
  const res = await readImageForBot(userId, 'bot_x', PNG);
  assert.equal(res.ok, false);
  assert.ok(!res.ok && /Settings → AI provider/.test(res.error));
});
