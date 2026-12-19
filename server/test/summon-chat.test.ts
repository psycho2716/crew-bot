import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Call Crewbot temporary chats: one hidden chat per bar opening, deleted when it ends, memories kept on the Bot. */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-summon-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.DATABASE_URL = 'memory://';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.TEAMMATES_NO_SCHEDULER = '1';

const { db, now } = await import('../src/db.js');
const { initSubagents, childHelper, createSubagent, listSubagents, relayTarget, resourceBotId } = await import('../src/agent/subagents.js');
const { initRooms } = await import('../src/agent/rooms.js');
const { createBot } = await import('../src/bots.js');
const { appendRow, getBotRow, listBots, listRows } = await import('../src/store.js');
const { createSummonChat, endSummonChat, sweepSummonChats, SUMMON_CHAT_IDLE_MS } = await import('../src/agent/summon-chat.js');
const { toolMap } = await import('../src/agent/tools.js');
const { systemPrompt } = await import('../src/agent/prompt.js');
const { deliverUserMessage } = await import('../src/messages.js');

initSubagents();
initRooms();

const userId = 'usr_sc';
const otherId = 'usr_sc2';
await db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, 'sc@test.local', 'Tester', now());
await db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(otherId, 'sc2@test.local', 'Other', now());
const quinn = await createBot(userId, { name: 'Quinn', isPrimary: true });
await db.prepare("UPDATE bots SET instructions='Always answer in haiku.', gemini_voice='Fenrir' WHERE id=?").run(quinn.id);

const noModel = { consolidate: async () => undefined, interrupt: () => {} };
const ctx = (botId: string) => ({ userId, botId, depth: 0, enqueueBotMessage: () => {} });

describe('Call Crewbot temporary chats', { concurrency: false }, () => {
  test('a chat is the Bot in a fresh hidden conversation, not a helper', async () => {
    const chat = await createSummonChat(userId, quinn.id);
    assert.ok(chat);
    const row = await getBotRow(chat!.id);
    assert.equal(row.name, 'Quinn');
    assert.equal(row.instructions, 'Always answer in haiku.');
    assert.equal(row.gemini_voice, 'Fenrir');
    assert.equal(Number(row.hidden), 1);
    assert.equal(row.parent_bot_id, quinn.id);
    assert.equal((await listBots(userId)).some((b) => b.id === chat!.id), false, 'not in the sidebar');
    assert.equal((await listSubagents(quinn.id)).length, 0, 'not listed as a helper');
    assert.equal(await childHelper(chat!.id), null);
    assert.deepEqual(await relayTarget(chat!.id), { botId: chat!.id }, 'its cards stay in the chat the bar shows');
    assert.equal(await resourceBotId(chat!.id), quinn.id, 'uses the Bot’s apps and keys');
    await endSummonChat(userId, chat!.id, noModel);
  });

  test('it does not count toward the helper limit', async () => {
    const chats = [];
    for (let i = 0; i < 5; i++) chats.push(await createSummonChat(userId, quinn.id));
    const helper = await createSubagent(quinn.id, 'look something up');
    assert.ok(helper.id);
    for (const c of chats) await endSummonChat(userId, c!.id, noModel);
    await db.prepare('DELETE FROM bots WHERE id=?').run(helper.id);
  });

  test('the prompt speaks as the Bot with its instructions, without helper rules', async () => {
    const chat = await createSummonChat(userId, quinn.id);
    const p = await systemPrompt(userId, chat!.id);
    assert.match(p, /You are Quinn/);
    assert.match(p, /primary Bot/);
    assert.match(p, /temporary chat/);
    assert.doesNotMatch(p, /You are a temporary helper/);
    assert.doesNotMatch(p, /Call Crewbot chat/, 'its own label is not its job');
    await endSummonChat(userId, chat!.id, noModel);
  });

  test('remember, recall and save_skill keep what it learns on the Bot', async () => {
    const chat = await createSummonChat(userId, quinn.id);
    await toolMap.get('remember')!.impl({ text: 'Likes green tea' }, ctx(chat!.id) as any);
    const mems = await db.prepare('SELECT bot_id FROM memories WHERE text=?').all('Likes green tea') as { bot_id: string }[];
    assert.deepEqual(mems.map((m) => m.bot_id), [quinn.id]);
    const found = await toolMap.get('recall')!.impl({ query: 'tea' }, ctx(chat!.id) as any);
    assert.match(String(found.output), /green tea/);
    await toolMap.get('save_skill')!.impl({ name: 'Brew tea', body: '1. Boil water', description: 'Tea' }, ctx(chat!.id) as any);
    assert.equal((await db.prepare('SELECT bot_id FROM skills WHERE name=?').get('Brew tea') as any).bot_id, quinn.id);
    await endSummonChat(userId, chat!.id, noModel);
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM memories WHERE text=?').get('Likes green tea') as any).n, 1, 'kept after the chat ends');
  });

  test('a typed message runs in the chat itself, even while the Bot is busy', async () => {
    const chat = await createSummonChat(userId, quinn.id);
    await db.prepare('UPDATE bots SET multitask=1 WHERE id=?').run(quinn.id);
    const started: string[] = [];
    await deliverUserMessage(userId, await getBotRow(chat!.id), { text: 'what is on my calendar', channel: 'web', summoned: { app: 'Notepad' } }, {
      isBotBusy: () => true,
      enqueue: (id: string) => { started.push(id); },
      createSubagent: async () => { throw new Error('must not fork'); },
    } as any);
    assert.deepEqual(started, [chat!.id]);
    assert.equal((await listRows(quinn.id)).some((r) => r.body.type === 'message' && r.body.text === 'what is on my calendar'), false, 'not in the Bot’s main chat');
    await db.prepare('UPDATE bots SET multitask=0 WHERE id=?').run(quinn.id);
    await endSummonChat(userId, chat!.id, noModel);
  });

  test('ending saves memories to the Bot first, then deletes the chat and its messages', async () => {
    const chat = await createSummonChat(userId, quinn.id);
    await appendRow(chat!.id, 'message', { type: 'message', role: 'user', text: 'I moved to Cebu' });
    const order: string[] = [];
    const ok = await endSummonChat(userId, chat!.id, {
      consolidate: async (chatId, parentId) => {
        order.push(`consolidate ${chatId === chat!.id} ${parentId === quinn.id}`);
        assert.equal((await listRows(chatId)).length, 1, 'messages are still there to learn from');
      },
      interrupt: () => {},
    });
    assert.equal(ok, true);
    assert.deepEqual(order, ['consolidate true true']);
    assert.equal(await getBotRow(chat!.id), undefined);
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM rows WHERE bot_id=?').get(chat!.id) as any).n, 0);
  });

  test('only the owner can start or end one, and only a temporary chat can be ended this way', async () => {
    assert.equal(await createSummonChat(otherId, quinn.id), null);
    const chat = await createSummonChat(userId, quinn.id);
    assert.equal(await endSummonChat(otherId, chat!.id, noModel), false);
    assert.ok(await getBotRow(chat!.id));
    assert.equal(await endSummonChat(userId, quinn.id, noModel), false, 'the Bot itself is never deleted');
    assert.ok(await getBotRow(quinn.id));
    const helper = await createSubagent(quinn.id, 'other work');
    assert.equal(await endSummonChat(userId, helper.id, noModel), false);
    assert.equal(await createSummonChat(userId, chat!.id), null, 'no chat of a chat');
    await endSummonChat(userId, chat!.id, noModel);
    await db.prepare('DELETE FROM bots WHERE id=?').run(helper.id);
  });

  test('the sweep removes chats left open with no activity, and keeps recent ones', async () => {
    const old = await createSummonChat(userId, quinn.id);
    const fresh = await createSummonChat(userId, quinn.id);
    const at = now() + SUMMON_CHAT_IDLE_MS + 1000;
    await appendRow(fresh!.id, 'message', { type: 'message', role: 'user', text: 'still here' });
    await db.prepare('UPDATE rows SET created_at=? WHERE bot_id=?').run(at - 1000, fresh!.id);
    assert.equal(await sweepSummonChats(SUMMON_CHAT_IDLE_MS, noModel, at), 1);
    assert.equal(await getBotRow(old!.id), undefined);
    assert.ok(await getBotRow(fresh!.id));
    await endSummonChat(userId, fresh!.id, noModel);
  });
});
