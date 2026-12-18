import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Sharing a Bot: links, what a preview shows, and what a copy takes and leaves behind. */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-share-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.DATABASE_URL = 'memory://';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.TEAMMATES_NO_SCHEDULER = '1';

const { db, now } = await import('../src/db.js');
const { createBot } = await import('../src/bots.js');
const share = await import('../src/share.js');

const owner = 'usr_share_owner';
const friend = 'usr_share_friend';
for (const [id, email] of [[owner, 'owner@test.local'], [friend, 'friend@test.local']]) {
  await db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, email, 'Tester', now());
}
const bot = await createBot(owner, {
  name: 'Gradebook', label: 'Grades helper', description: 'Keeps class records tidy.',
  instructions: 'Use the school sheet. api_key: sk-live-abcdefghijklmnop1234567890 and $DRIVE_TOKEN for Drive.',
  avatarShape: 'star', avatarColor: 'green',
});
await db.prepare('UPDATE bots SET effort=?, voice=? WHERE id=?').run('high', 'ara', bot.id);
await db.prepare('INSERT INTO skills(id,bot_id,name,body,description,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
  .run('skl_1', bot.id, 'grade-sheet', 'Open the sheet, then fill column C.', 'Fills grades', now(), now());

test('only the owner can share a Bot, and sharing again keeps the same link', async () => {
  assert.equal(await share.shareBot(friend, bot.id), null);
  const t1 = await share.shareBot(owner, bot.id);
  assert.ok(t1 && t1.length >= 40);
  assert.equal(await share.shareBot(owner, bot.id), t1);
  assert.equal(await share.shareToken(owner, bot.id), t1);
  assert.equal(await share.shareToken(friend, bot.id), null);
});

test('the preview shows the look, role and skill names, not the instructions', async () => {
  const t = (await share.shareToken(owner, bot.id))!;
  const p = await share.sharedBotPreview(t);
  assert.ok(p);
  assert.equal(p.name, 'Gradebook');
  assert.equal(p.avatarShape, 'star');
  assert.deepEqual(p.skills, [{ name: 'grade-sheet', description: 'Fills grades' }]);
  assert.ok(!JSON.stringify(p).includes('school sheet'));
  assert.equal(await share.sharedBotPreview('not-a-real-token-at-all-xxxxxx'), null);
  assert.equal(await share.sharedBotPreview('bad token!'), null);
});

test('adding a shared Bot makes a copy with settings and skills, minus secret values', async () => {
  const t = (await share.shareToken(owner, bot.id))!;
  const r = await share.addSharedBot(friend, t);
  assert.ok(r.ok);
  const copy: any = await db.prepare('SELECT * FROM bots WHERE id=?').get(r.botId);
  assert.equal(copy.user_id, friend);
  assert.equal(copy.name, 'Gradebook');
  assert.equal(copy.avatar_shape, 'star');
  assert.equal(copy.effort, 'high');
  assert.equal(copy.voice, 'ara');
  assert.ok(copy.instructions.includes('$DRIVE_TOKEN'), 'variable names stay');
  assert.ok(!copy.instructions.includes('sk-live-abcdefghijklmnop'), 'secret values go');
  const skills: any[] = await db.prepare('SELECT name, body FROM skills WHERE bot_id=?').all(r.botId);
  assert.deepEqual(skills.map((s) => s.name), ['grade-sheet']);
});

test('stopping sharing breaks the link', async () => {
  const t = (await share.shareToken(owner, bot.id))!;
  await share.unshareBot(owner, bot.id);
  assert.equal(await share.sharedBotPreview(t), null);
  const r = await share.addSharedBot(friend, t);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.status, 404);
});
