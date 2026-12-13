import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Multitask persistence and the busy-bot branch. The agent loop is not started:
 * enqueue and isBotBusy are fakes, so no model call runs.
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-mt-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.DATABASE_URL = 'memory://';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.TEAMMATES_NO_SCHEDULER = '1';

const { db, now } = await import('../src/db.js');
const { initSubagents, reapIdleMultitaskHelpers, settleMultitaskHelper } = await import('../src/agent/subagents.js');
const { initRooms } = await import('../src/agent/rooms.js');
const { createBot } = await import('../src/bots.js');
const { appendRow, getBot, getBotRow, listBots, listRows, setLive } = await import('../src/store.js');
const { deliverUserMessage } = await import('../src/messages.js');

initSubagents();
initRooms();

const userId = 'usr_mt';
await db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, 'mt@test.local', 'Tester', now());
const bot = await createBot(userId, { name: 'Chief', isPrimary: true });

function row() {
  return getBotRow(bot.id);
}

describe('multitask', { concurrency: false }, () => {
test('multitask column defaults off and round-trips as a boolean', async () => {
  const cols = await db.prepare("SELECT column_name AS name FROM information_schema.columns WHERE table_name='bots'").all() as { name: string }[];
  assert.ok(cols.some((c) => c.name === 'multitask'));
  assert.equal((await getBot(bot.id))?.multitask, false);
  assert.equal((await row()).multitask, 0);

  let p: { multitask?: boolean } = { multitask: true };
  if (p.multitask !== undefined) p.multitask = !!p.multitask;
  await db.prepare('UPDATE bots SET multitask=? WHERE id=?').run(p.multitask ? 1 : 0, bot.id);
  assert.equal((await row()).multitask, 1);
  assert.equal((await getBot(bot.id))?.multitask, true);

  p = { multitask: false };
  p.multitask = !!p.multitask;
  await db.prepare('UPDATE bots SET multitask=? WHERE id=?').run(p.multitask ? 1 : 0, bot.id);
  assert.equal((await getBot(bot.id))?.multitask, false);
});

test('a busy multitasking bot starts a helper and says so in the parent chat', async () => {
  await db.prepare('UPDATE bots SET multitask=1 WHERE id=?').run(bot.id);
  const enqueued: { id: string; type: string; text: string }[] = [];
  await deliverUserMessage(userId, (await row()), { text: 'research the other thing', channel: 'web' }, {
        isBotBusy: () => true,
        enqueue: (id, trigger) => enqueued.push({ id, type: trigger.type, text: trigger.type === 'user' ? trigger.text : '' }),
      });
  assert.equal(enqueued.length, 1);
  assert.notEqual(enqueued[0].id, bot.id);
  assert.equal(enqueued[0].type, 'user');
  assert.match(enqueued[0].text, /research the other thing/);
  assert.match(enqueued[0].text, /send_to_bot/);
  const rows = await listRows(bot.id);
  assert.ok(rows.some((r) => r.body.type === 'message' && r.body.role === 'user' && r.body.text === 'research the other thing'));
  const ev = rows.find((r) => r.body.type === 'event' && r.body.event === 'subagent-started');
  assert.ok(ev && ev.body.type === 'event');
  assert.match(ev.body.text, /Parallel helper started/);
  assert.equal(ev.body.ref, enqueued[0].id);
  const helper = await getBotRow(enqueued[0].id);
  assert.equal(helper.hidden, 1);
  assert.equal(helper.parent_bot_id, bot.id);
  assert.equal((await listBots(userId)).some((b) => b.id === enqueued[0].id), false);
});

test('a live run forks a helper even if the queue entry is already gone', async () => {
  await db.prepare('UPDATE bots SET multitask=1 WHERE id=?').run(bot.id);
  await setLive(bot.id, { isRunning: true, activity: { kind: 'thinking', since: now() }, awaiting: null, startedAt: now() });
  const enqueued: string[] = [];
  await deliverUserMessage(userId, (await row()), { text: 'while the card is open', channel: 'web' }, {
        isBotBusy: () => false,
        enqueue: (id) => enqueued.push(id),
      });
  assert.equal(enqueued.length, 1);
  assert.notEqual(enqueued[0], bot.id);
  await setLive(bot.id, { isRunning: false, activity: null, awaiting: null, startedAt: null });
});

test('an idle bot, or multitask off, queues the parent', async () => {
  await db.prepare('UPDATE bots SET multitask=1 WHERE id=?').run(bot.id);
  const idle: string[] = [];
  await deliverUserMessage(userId, (await row()), { text: 'first', channel: 'web' }, {
        isBotBusy: () => false,
        enqueue: (id) => idle.push(id),
      });
  assert.deepEqual(idle, [bot.id]);

  await db.prepare('UPDATE bots SET multitask=0 WHERE id=?').run(bot.id);
  const off: string[] = [];
  await deliverUserMessage(userId, (await row()), { text: 'second', channel: 'web' }, {
        isBotBusy: () => true,
        enqueue: (id) => off.push(id),
      });
  assert.deepEqual(off, [bot.id]);
});

test('a helper that fails to start falls back onto the parent queue', async () => {
  await db.prepare('UPDATE bots SET multitask=1 WHERE id=?').run(bot.id);
  const enqueued: string[] = [];
  await deliverUserMessage(userId, (await row()), { text: 'fallback', channel: 'web' }, {
        isBotBusy: () => true,
        createSubagent: () => { throw new Error('full'); },
        enqueue: (id) => enqueued.push(id),
      });
  assert.deepEqual(enqueued, [bot.id]);
});

test('finishing a helper posts its result on the parent and drops the helper', async () => {
  const helpers = await db.prepare('SELECT id, name FROM bots WHERE parent_bot_id=? AND hidden=1 ORDER BY created_at').all(bot.id) as { id: string; name: string }[];
  assert.ok(helpers.length >= 1);
  const target = helpers[0];
  await appendRow(target.id, 'message', { type: 'message', role: 'assistant', text: 'The other thing is done.' });
  const posted: string[] = [];
  const outcome = await settleMultitaskHelper(target.id, {
      stopped: false,
      post: async (parentId, text) => {
        posted.push(text);
        await appendRow(parentId, 'message', { type: 'message', role: 'user', text, from: { kind: 'bot', id: target.id, name: target.name } });
      },
    });
  assert.equal(outcome, 'removed');
  assert.deepEqual(posted, ['The other thing is done.']);
  assert.equal((await getBot(target.id)), null);
  assert.equal((await listBots(userId)).some((b) => b.id === target.id), false);
  const rows = await listRows(bot.id);
  assert.ok(rows.some((r) => r.body.type === 'message' && r.body.text === 'The other thing is done.' && r.body.role === 'user'));
  const ev = rows.find((r) => r.body.type === 'event' && r.body.event === 'subagent-started' && r.body.ref === target.id);
  assert.ok(ev && ev.body.type === 'event' && /Parallel helper finished/.test(ev.body.text));
});

test('a helper that already reported is removed without posting twice', async () => {
  const h = await db.prepare('SELECT id, name FROM bots WHERE parent_bot_id=? AND hidden=1 ORDER BY created_at').get(bot.id) as { id: string; name: string };
  assert.ok(h);
  await appendRow(bot.id, 'message', { type: 'message', role: 'user', text: 'already sent', from: { kind: 'bot', id: h.id, name: h.name } });
  const posted: string[] = [];
  assert.equal((await settleMultitaskHelper(h.id, { stopped: false, post: () => { posted.push('again'); } })), 'removed');
  assert.deepEqual(posted, []);
  assert.equal((await getBot(h.id)), null);
});

test('a helper waiting for an answer stays off the roster', async () => {
  await db.prepare('UPDATE bots SET multitask=1 WHERE id=?').run(bot.id);
  const enqueued: string[] = [];
  await deliverUserMessage(userId, (await row()), { text: 'ask me first', channel: 'web' }, {
        isBotBusy: () => true,
        enqueue: (id) => enqueued.push(id),
      });
  const id = enqueued[0];
  assert.notEqual(id, bot.id);
  await appendRow(bot.id, 'card', { type: 'card', card: 'question', question: 'Which one?', options: ['A'], status: 'pending', forBotId: id });
  const posted: string[] = [];
  assert.equal((await settleMultitaskHelper(id, { stopped: false, post: () => { posted.push('x'); } })), 'waiting');
  assert.deepEqual(posted, []);
  assert.equal((await getBotRow(id)).hidden, 1);
  assert.equal((await getBotRow(id)).parent_bot_id, bot.id);
  assert.equal((await listBots(userId)).some((b) => b.id === id), false);
});

test('reap removes a finished multitask helper and leaves one that is waiting', async () => {
  const waiting = await db.prepare('SELECT id FROM bots WHERE parent_bot_id=? AND hidden=1').get(bot.id) as { id: string };
  const enqueued: string[] = [];
  await deliverUserMessage(userId, (await row()), { text: 'batch leftover', channel: 'web' }, {
        isBotBusy: () => true,
        enqueue: (id) => enqueued.push(id),
      });
  const finished = enqueued[0];
  await appendRow(finished, 'message', { type: 'message', role: 'assistant', text: 'Leftover result.' });
  await reapIdleMultitaskHelpers();
  assert.equal((await getBot(finished)), null);
  assert.ok((await getBot(waiting.id)));
  assert.equal((await listBots(userId)).some((b) => b.id === finished || b.id === waiting.id), false);
  assert.ok((await listRows(bot.id)).some((r) => r.body.type === 'message' && r.body.text === 'Leftover result.'));
});
});
