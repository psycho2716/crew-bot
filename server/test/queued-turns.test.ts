import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * A message that waits in a Bot's queue is shown as waiting straight away (live.queued), so the chat
 * never looks as if nothing happened while earlier work finishes.
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-queued-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.DATABASE_URL = 'memory://';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.TEAMMATES_NO_SCHEDULER = '1';

await import('../src/db.js');
const { enqueue, runInBotQueue } = await import('../src/agent/loop.js');
const { getLive } = await import('../src/store.js');

test('queued turns are counted at once and counted down as each one starts', async () => {
  const botId = 'bot_queue_test';
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  // Earlier work (like a memory clean-up) holds the queue.
  const hold = runInBotQueue(botId, () => gate);

  enqueue(botId, { type: 'user', text: 'first' });
  assert.equal(getLive(botId).queued, 1);
  enqueue(botId, { type: 'user', text: 'second' });
  assert.equal(getLive(botId).queued, 2);
  assert.equal(getLive(botId).isRunning, false);

  release();
  await hold;
  // The Bot doesn't exist, so each turn ends at once; the queue drains.
  await runInBotQueue(botId, async () => {});
  // The next message waits behind nothing and still shows as queued until its turn starts.
  enqueue(botId, { type: 'user', text: 'third' });
  assert.equal(getLive(botId).queued, 1);
  await runInBotQueue(botId, async () => {});
});
