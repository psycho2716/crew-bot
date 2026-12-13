import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Bot-to-bot delivery without a model turn. enqueue is a fake, so a busy target is still
 * recorded once and nothing is sent back to the sender.
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-b2b-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.DATABASE_URL = 'memory://';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.TEAMMATES_NO_SCHEDULER = '1';

const { db, now } = await import('../src/db.js');
const { initSubagents, createSubagent, settleHelper } = await import('../src/agent/subagents.js');
const { initRooms, createRoom, dispatchRoomMessage } = await import('../src/agent/rooms.js');
const { createBot } = await import('../src/bots.js');
const { getBot, getBotRow, listBots, listRows } = await import('../src/store.js');
const { deliverBotToBot } = await import('../src/agent/loop.js');
const { sendToBot, toolMap } = await import('../src/agent/tools.js');
const { saveSecret, secretPromptLines, secretValues } = await import('../src/vault.js');
const { botAccountChoices } = await import('../src/composio.js');

initSubagents();
initRooms();

const userId = 'usr_b2b';
await db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, 'b2b@test.local', 'Tester', now());
const ada = await createBot(userId, { name: 'Ada', isPrimary: true });
const bee = await createBot(userId, { name: 'Bee' });

const KEY = 'sk-proj-abcdefghijklmnopqrstuvwxyz123456';

type Queued = { id: string; trigger: { type: string; text?: string; depth?: number; fromBotId?: string } };
const queued: Queued[] = [];

function ctx(botId: string, depth: number) {
  return {
    userId,
    botId,
    depth,
    enqueueBotMessage: async (from: string, to: string, text: string, hop: number) => {
      await deliverBotToBot(from, to, text, hop, { enqueue: (id, trigger) => queued.push({ id, trigger }) });
    },
  };
}

async function messages(botId: string) {
  return (await listRows(botId)).filter((r) => r.body.type === 'message');
}

describe('bot-to-bot', { concurrency: false }, () => {
  test('Ada sends to Bee once, Bee can reply, and a further hop is refused', async () => {
    const sent = await sendToBot({ bot_name: 'Bee', message: 'ping' }, ctx(ada.id, 0));
    assert.equal(sent.summary, 'Messaged Bee');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].id, bee.id);
    assert.equal(queued[0].trigger.type, 'bot');
    assert.equal(queued[0].trigger.type === 'bot' && queued[0].trigger.depth, 1);
    assert.equal(queued.some((q) => q.id === ada.id), false);

    const beeRows = await messages(bee.id);
    assert.equal(beeRows.length, 1);
    assert.equal(beeRows[0].body.type === 'message' && beeRows[0].body.text, 'ping');
    assert.equal(beeRows[0].body.type === 'message' && beeRows[0].body.from?.id, ada.id);
    const adaSent = (await listRows(ada.id)).filter((r) => r.body.type === 'event' && r.body.event === 'bot-message');
    assert.equal(adaSent.length, 1);
    assert.equal(adaSent[0].body.type === 'event' && adaSent[0].body.text, 'Sent to Bee: ping');

    // A second message is still queued while Bee has not run. Delivery does not drop it.
    await sendToBot({ bot_name: bee.id, message: 'still queued' }, ctx(ada.id, 0));
    assert.equal(queued.length, 2);
    assert.equal(queued[1].id, bee.id);
    assert.equal(queued[1].trigger.type === 'bot' && queued[1].trigger.text, 'still queued');

    await sendToBot({ bot_name: 'Ada', message: 'pong' }, ctx(bee.id, 1));
    assert.equal(queued.length, 3);
    assert.equal(queued[2].id, ada.id);
    assert.equal(queued[2].trigger.type === 'bot' && queued[2].trigger.depth, 2);
    assert.equal((await messages(ada.id)).filter((r) => r.body.type === 'message' && r.body.from?.id === bee.id).length, 1);

    const blocked = await sendToBot({ bot_name: 'Bee', message: 'again' }, ctx(ada.id, 3));
    assert.match(String(blocked.output), /Too many hops/);
    assert.equal(queued.length, 3);

    const self = await sendToBot({ bot_name: 'Ada', message: 'hello me' }, ctx(ada.id, 0));
    assert.equal(self.output, 'That is you.');
    assert.equal(queued.length, 3);
  });

  test('a secret in a bot message is vaulted before it is stored or queued', async () => {
    const before = queued.length;
    await sendToBot({ bot_name: 'Bee', message: `use ${KEY} please` }, ctx(ada.id, 0));
    assert.equal(queued.length, before + 1);
    const trigger = queued.at(-1)!;
    assert.equal(trigger.id, bee.id);
    assert.equal(trigger.trigger.type === 'bot' && trigger.trigger.text.includes(KEY), false);
    assert.match(trigger.trigger.type === 'bot' ? trigger.trigger.text : '', /\[secret /);
    const row = (await messages(bee.id)).at(-1)!;
    assert.equal(row.body.type === 'message' && row.body.text.includes(KEY), false);
    const sent = (await listRows(ada.id)).filter((r) => r.body.type === 'event').at(-1)!;
    assert.equal(sent.body.type === 'event' && sent.body.text.includes(KEY), false);
  });

  test('a hidden helper is not a send_to_bot target, and a same-named group is not either', async () => {
    const helper = await createSubagent(ada.id, 'look this up', 'lookup');
    const before = queued.length;
    const missed = await sendToBot({ bot_name: helper.name, message: 'hi helper' }, ctx(ada.id, 0));
    assert.match(String(missed.output), /No bot named/);
    assert.equal(queued.length, before);

    await createRoom(userId, 'Bee', [ada.id, bee.id]);
    await sendToBot({ bot_name: 'Bee', message: 'to the bot' }, ctx(ada.id, 0));
    assert.equal(queued.at(-1)!.id, bee.id);

    const room = await createRoom(userId, 'Standup', [ada.id, bee.id]);
    const group = await sendToBot({ bot_name: 'Standup', message: 'hello group' }, ctx(ada.id, 0));
    assert.match(String(group.output), /group chat/);
    const byId = await sendToBot({ bot_name: room, message: 'hello group' }, ctx(ada.id, 0));
    assert.match(String(byId.output), /group chat/);
    assert.equal(queued.filter((q) => q.id === room).length, 0);
  });

  test('group @mentions reach each named member and do not prefix-match', async () => {
    const ann = await createBot(userId, { name: 'Ann' });
    const anna = await createBot(userId, { name: 'Anna' });
    const cy = await createBot(userId, { name: 'Cy' });
    const dee = await createBot(userId, { name: 'Dee' });
    const roomId = await createRoom(userId, 'Crew', [ann.id, anna.id, cy.id, dee.id]);
    const got: string[] = [];
    await dispatchRoomMessage(roomId, '@Anna @Cy @Dee check this', (id) => got.push(id));
    assert.deepEqual(got, [anna.id, cy.id, dee.id]);

    const broadcast: string[] = [];
    await dispatchRoomMessage(roomId, 'hello everyone', (id) => broadcast.push(id));
    assert.equal(broadcast.length, 3);
    assert.equal(broadcast.includes(dee.id), false);
  });

  test('a longer @name does not also wake a shorter member', async () => {
    const shortName = await createBot(userId, { name: 'Ann' });
    const smith = await createBot(userId, { name: 'Ann Smith' });
    const longer = await createBot(userId, { name: 'Anna' });
    const roomId = await createRoom(userId, 'Names', [shortName.id, smith.id, longer.id]);
    const full: string[] = [];
    await dispatchRoomMessage(roomId, '@Ann Smith check', (id) => full.push(id));
    assert.deepEqual(full, [smith.id]);

    const short: string[] = [];
    await dispatchRoomMessage(roomId, '@Ann check', (id) => short.push(id));
    assert.deepEqual(short, [shortName.id]);

    const annaOnly: string[] = [];
    await dispatchRoomMessage(roomId, '@Anna check', (id) => annaOnly.push(id));
    assert.deepEqual(annaOnly, [longer.id]);
  });

  test('a worker spawns a temporary helper for part of its task, then the helper is removed', async () => {
    const spawn = toolMap.get('spawn_subagent');
    assert.ok(spawn);
    const before = queued.length;
    const res = await spawn.impl({ goal: 'Fix the WFH report signatory', label: 'WFH signatory' }, ctx(ada.id, 1));
    const out = JSON.parse(String(res.output)) as { ok: boolean; subagent_id: string };
    assert.equal(out.ok, true);
    assert.equal(queued.length, before + 1);
    assert.equal(queued.at(-1)!.id, out.subagent_id);
    assert.equal(queued.at(-1)!.trigger.depth, 1);
    const helper = await getBotRow(out.subagent_id);
    assert.equal(helper.hidden, 1);
    assert.equal(helper.parent_bot_id, ada.id);
    assert.equal((await listBots(userId)).some((b) => b.id === out.subagent_id), false);
    assert.match(helper.instructions, new RegExp(`/root/teammates/files/${ada.id}`));
    const ev = (await listRows(ada.id)).find((r) => r.body.type === 'event' && r.body.event === 'subagent-started' && r.body.ref === out.subagent_id);
    assert.ok(ev && ev.body.type === 'event');
    assert.match(ev.body.text, /Temporary helper started: WFH signatory/);

    const nested = await spawn.impl({ goal: 'another part' }, ctx(out.subagent_id, 1));
    assert.match(String(nested.output), /Do this part yourself/);

    const reported = await sendToBot({ bot_name: 'Ada', message: 'Signatory fixed' }, ctx(out.subagent_id, 1));
    assert.match(String(reported.output), /Sent to Ada/);
    assert.equal(queued.at(-1)!.id, ada.id);
    assert.equal(queued.at(-1)!.trigger.depth, 1);

    assert.equal((await settleHelper(out.subagent_id, { stopped: false, post: () => { throw new Error('already reported'); } })), 'removed');
    assert.equal((await getBot(out.subagent_id)), null);
    assert.equal((await listBots(userId)).some((b) => b.id === out.subagent_id), false);
    const done = (await listRows(ada.id)).find((r) => r.body.type === 'event' && r.body.event === 'subagent-started' && r.body.ref === out.subagent_id);
    assert.ok(done && done.body.type === 'event');
    assert.match(done.body.text, /Temporary helper finished: WFH signatory/);
    assert.match(done.body.text, /Signatory fixed/);
  });

  test('hitting the helper cap tells the worker to do the part itself', async () => {
    const spawn = toolMap.get('spawn_subagent')!;
    let last = '';
    for (let i = 0; i < 5; i++) {
      const res = await spawn.impl({ goal: `piece ${i}`, label: `p${i}` }, ctx(ada.id, 1));
      last = String(res.output);
    }
    assert.match(last, /Do this part yourself/);
    const n = (await db.prepare('SELECT COUNT(*) n FROM bots WHERE parent_bot_id=? AND hidden=1').get(ada.id) as { n: number }).n;
    assert.equal(n, 4);
  });

  test('a temporary helper uses the parent account and key names, not secret values', async () => {
    const secret = 'super-secret-token-value';
    await saveSecret(userId, { botId: bee.id, name: 'DRIVE_TOKEN', value: secret });
    await db.prepare('INSERT INTO bot_app_accounts(bot_id, toolkit, account_id) VALUES (?,?,?) ON CONFLICT (bot_id, toolkit) DO UPDATE SET account_id=excluded.account_id').run(bee.id, 'googledrive', 'acc_drive');
    const helper = await createSubagent(bee.id, 'Upload the approved report', 'upload');
    assert.equal((await listBots(userId)).some((b) => b.id === helper.id), false);
    assert.equal((await botAccountChoices(helper.id)).googledrive, 'acc_drive');
    const lines = await secretPromptLines(userId, helper.id);
    assert.match(lines, /\$DRIVE_TOKEN/);
    assert.equal(lines.includes(secret), false);
    assert.equal((await secretValues(userId, helper.id)).get('DRIVE_TOKEN'), secret);
    const row = await getBotRow(helper.id);
    assert.equal(String(row.instructions).includes(secret), false);
    assert.match(String(row.instructions), new RegExp(`/root/teammates/files/${bee.id}`));
  });

  test('a quoted reply does not count as an @mention', async () => {
    const { appendRow } = await import('../src/store.js');
    const { deliverUserMessage } = await import('../src/messages.js');
    const a = await createBot(userId, { name: 'Quill' });
    const b = await createBot(userId, { name: 'Reed' });
    const c = await createBot(userId, { name: 'Sage' });
    const roomId = await createRoom(userId, 'Quotes', [a.id, b.id, c.id]);
    const quoted = await appendRow(roomId, 'message', {
          type: 'message', role: 'assistant', text: '@Reed look', from: { kind: 'bot', id: b.id, name: 'Reed' },
        });
    const room = await db.prepare('SELECT * FROM bots WHERE id=?').get(roomId);
    const got: string[] = [];
    await deliverUserMessage(userId, room, { text: 'thanks', replySeq: quoted.seq, channel: 'web' }, {
            enqueue: (id) => got.push(id),
            isBotBusy: () => false,
          });
    assert.deepEqual(got, [a.id, b.id, c.id]);
  });
});
