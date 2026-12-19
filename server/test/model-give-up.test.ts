import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import OpenAI from 'openai';
import { isNoAnswer, noAnswerNote, withQuickGiveUp } from '../src/providers/quick-give-up.ts';

/**
 * A model that never answers must not keep a Bot on "thinking" for minutes. These tests use a local server
 * that takes the request and never replies, and check that a turn's model call gives up quickly, once.
 */

function silentServer(): Promise<{ server: Server; url: string; hits: () => number }> {
  let count = 0;
  const server = createServer(() => { count++; /* never answers */ });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo;
    resolve({ server, url: `http://127.0.0.1:${port}/v1`, hits: () => count });
  }));
}

test('a silent model is given up on after the wait, with no retries', async () => {
  const { server, url, hits } = await silentServer();
  try {
    const client = new OpenAI({ apiKey: 'test', baseURL: url, timeout: 60_000, maxRetries: 2 });
    const quick = withQuickGiveUp({ client, model: 'slow-model' }, 300);
    const started = Date.now();
    const err = await quick.client.chat.completions
      .create({ model: 'slow-model', messages: [{ role: 'user', content: 'hi' }], stream: true })
      .then(() => null, (e: unknown) => e);
    assert.ok(err, 'the call should fail');
    assert.ok(isNoAnswer(err), `should be a no-answer error, got ${String(err)}`);
    assert.ok(Date.now() - started < 5_000, 'gives up well before the client default');
    assert.equal(hits(), 1, 'no retries');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('the Responses API call gets the same quick give-up', async () => {
  const { server, url, hits } = await silentServer();
  try {
    const client = new OpenAI({ apiKey: 'test', baseURL: url, timeout: 60_000, maxRetries: 2 });
    const quick = withQuickGiveUp({ client, model: 'slow-model' }, 300);
    const err = await quick.client.responses.create({ model: 'slow-model', input: 'hi', stream: true }).then(() => null, (e: unknown) => e);
    assert.ok(isNoAnswer(err));
    assert.equal(hits(), 1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('the caller can still stop the call, and other client calls are untouched', async () => {
  const seen: any[] = [];
  const fake = {
    chat: { completions: { create: (_b: any, opts: any) => { seen.push(opts); return Promise.resolve('ok'); } } },
    responses: { create: (_b: any, opts: any) => { seen.push(opts); return Promise.resolve('ok'); } },
    models: { list: () => 'listed' },
    tag: 'original',
  };
  const ctrl = new AbortController();
  const quick = withQuickGiveUp({ client: fake as any, model: 'm', name: 'p' }, 1234);
  await quick.client.chat.completions.create({}, { signal: ctrl.signal });
  await quick.client.responses.create({});
  assert.deepEqual(seen[0], { timeout: 1234, maxRetries: 0, signal: ctrl.signal });
  assert.deepEqual(seen[1], { timeout: 1234, maxRetries: 0 });
  assert.equal(quick.client.models.list(), 'listed');
  assert.equal(quick.client.tag, 'original');
  assert.equal(quick.model, 'm');
  assert.notEqual(quick.client, fake, 'the original client is not changed');
  assert.equal(fake.chat.completions.create({}, undefined) instanceof Promise, true);
  assert.equal(seen[2], undefined, 'the original create gets no added options');
});

test('only a timeout counts as no answer, and the note names the model', () => {
  assert.equal(isNoAnswer(new OpenAI.APIConnectionTimeoutError()), true);
  assert.equal(isNoAnswer(new Error('boom')), false);
  assert.equal(isNoAnswer(undefined), false);
  const note = noAnswerNote('nvidia/slow', 90_000);
  assert.match(note, /nvidia\/slow/);
  assert.match(note, /90 seconds/);
});
