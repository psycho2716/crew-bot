import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Handoffs between Bots: replies carry the work on, finished tasks report back, FYIs don't bounce. */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-handoffs-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.DATABASE_URL = 'memory://';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.TEAMMATES_NO_SCHEDULER = '1';

const { db, now } = await import('../src/db.js');
const { createBot } = await import('../src/bots.js');
const { initSubagents } = await import('../src/agent/subagents.js');
const { initRooms } = await import('../src/agent/rooms.js');
const { deliverBotToBot, botMessageNote } = await import('../src/agent/loop.js');
const { asksForSomething, isWaiting, waitingNote, clearHandoffsForTest } = await import('../src/agent/handoffs.js');
const { listRows } = await import('../src/store.js');

initSubagents();
initRooms();
await db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_h', 'h@example.test', 'Hal', now());
const jared = await createBot('usr_h', { name: 'Jared', label: 'Chief of Staff', isPrimary: true });
const drafter = await createBot('usr_h', { name: 'Report Drafter', label: 'Drafts reports' });
const page = await createBot('usr_h', { name: 'Page', label: 'Page manager' });

const waitFor = async (cond: () => boolean | Promise<boolean>, what: string) => {
  for (let i = 0; i < 100; i++) { if (await cond()) return; await new Promise((r) => setTimeout(r, 50)); }
  assert.fail(`timed out waiting for ${what}`);
};

test('requests open a handoff; status reports and FYIs do not', () => {
  assert.ok(asksForSomething('Please fix the signatory on WFH-REPORT-SHEET-DECEMBER.docx.'));
  assert.ok(asksForSomething('Is the upload done?'));
  assert.ok(asksForSomething('Sir wants the uploads done. Upload the fixed sheet with Manage versions.'));
  assert.ok(!asksForSomething('Routine Tripsy Romblon Messenger check complete. No new customer inquiries in the last 24 hours.'));
  assert.ok(!asksForSomething('Verified: the signatory is already "CAMPUS DEAN OF INSTRUCTION".'));
});

test("a task's answer comes back as a reply that tells the Bot to carry on", async () => {
  clearHandoffsForTest();
  const got: any[] = [];
  const enqueue = (id: string, t: any) => got.push({ id, ...t });
  await deliverBotToBot(jared.id, drafter.id, 'Please fix the signatory on the December WFH sheet.', 1, { enqueue });
  assert.equal(got[0].task, true);
  assert.ok(isWaiting(jared.id, drafter.id));
  assert.match(botMessageNote(got[0]), /goes back to Jared automatically/);

  await deliverBotToBot(drafter.id, jared.id, 'Verified: the signatory is already correct.', 2, { enqueue });
  assert.equal(got[1].replyTo, 'Please fix the signatory on the December WFH sheet.');
  assert.equal(got[1].task, undefined);
  assert.ok(!isWaiting(jared.id, drafter.id));
  assert.match(botMessageNote(got[1]), /carry on with that work now/);
});

test('an FYI report expects no answer and opens no handoff', async () => {
  clearHandoffsForTest();
  const got: any[] = [];
  await deliverBotToBot(page.id, jared.id, 'Routine check complete. No new inquiries.', 1, { enqueue: (id, t: any) => got.push(t) });
  assert.equal(got[0].task, undefined);
  assert.equal(got[0].replyTo, undefined);
  assert.ok(!isWaiting(page.id, jared.id));
});

test('the waiting Bot is told who has the work and whether they are on it', async () => {
  clearHandoffsForTest();
  await deliverBotToBot(jared.id, drafter.id, 'Please upload the sheet.', 1, { enqueue: () => {} });
  const note = (await waitingNote(jared.id, (id) => (id === drafter.id ? 'Report Drafter' : null), () => true))!;
  assert.match(note, /Report Drafter: asked just now/);
  assert.match(note, /working on it right now/);
  assert.match(note, /Don't redo/);
  assert.equal(await waitingNote(page.id, () => null, () => false), null);
});

test('a Bot that fails a task reports back by itself', async () => {
  clearHandoffsForTest();
  // No AI provider is set up in tests, so Report Drafter's turn fails; Jared still hears about it.
  const fromDrafter = async () => (await listRows(jared.id)).filter((r: any) => r.body.type === 'message' && r.body.from?.id === drafter.id);
  const before = (await fromDrafter()).length;
  await deliverBotToBot(jared.id, drafter.id, 'Please draft the January report.', 1);
  await waitFor(async () => (await fromDrafter()).length > before, 'report to Jared');
  const msg = (await fromDrafter()).at(-1)!.body as any;
  assert.match(msg.text, /couldn't finish/);
  assert.ok(!isWaiting(jared.id, drafter.id));
});
