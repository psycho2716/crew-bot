import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Voice ID: the fbank front end, the decision rules, the one-time check ids, and automatic tasks. */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-voiceprint-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.DATABASE_URL = 'memory://';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.TEAMMATES_NO_SCHEDULER = '1';

const features = await import('../src/voiceprint-features.ts');
const engine = await import('../src/voiceprint-engine.ts');
const vp = await import('../src/voiceprint.ts');
const autoTask = await import('../src/agent/auto-task.ts');

const tone = (seconds: number, hz: number, amp = 0.3) => Float32Array.from({ length: Math.round(seconds * 16000) }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / 16000));

test('fbank makes one 80-bin frame per 10 ms, Kaldi framing (snip edges)', () => {
  const fb = features.fbank(tone(1, 440));
  assert.equal(fb.frames, 1 + Math.floor((16000 - 400) / 160));
  assert.equal(fb.feats.length, fb.frames * 80);
  assert.ok(fb.feats.every(Number.isFinite));
  // A 440 Hz tone puts its energy in a low mel bin, far above the top bins.
  const row = fb.feats.slice(80 * 10, 80 * 11);
  const peak = row.indexOf(Math.max(...row));
  assert.ok(peak > 5 && peak < 30, `peak bin ${peak}`);
});

test('speech frames skip silence; CMN zeroes each bin mean', () => {
  const samples = new Float32Array(16000 * 2);
  samples.set(tone(1, 300), 16000); // 1 s silence, then 1 s of sound
  const fb = features.fbank(samples);
  const keep = features.speechFrames(fb.logEnergy);
  assert.ok(keep.length > 90 && keep.length < 110, `kept ${keep.length}`);
  assert.ok(keep[0] >= 95);
  const norm = features.selectAndNormalise(fb, keep);
  for (let b = 0; b < 80; b++) {
    let m = 0;
    for (let r = 0; r < keep.length; r++) m += norm[r * 80 + b];
    assert.ok(Math.abs(m / keep.length) < 1e-3);
  }
});

test('too little speech gives no embedding (and needs no model)', async () => {
  const e = await engine.embedSamples(tone(1, 200));
  assert.equal(e.vector, null);
  assert.ok(e.speechSeconds < engine.MIN_SPEECH_SECONDS);
});

test('cosine, centroid and enrolment threshold bounds', () => {
  assert.equal(features.cosine([1, 0], [1, 0]), 1);
  assert.equal(features.cosine([1, 0], [0, 1]), 0);
  const c = features.centroid([[1, 0], [0, 1]]);
  assert.ok(Math.abs(c[0] - Math.SQRT1_2) < 1e-9);
  // Very consistent recordings: threshold capped at the default.
  const tight = vp.enrolmentStats([[1, 0.01, 0], [1, 0, 0.01], [1, 0.01, 0.01], [1, 0, 0]]);
  assert.equal(tight.threshold, vp.DEFAULT_THRESHOLD);
  // Loose recordings: threshold drops, but never below the floor.
  const loose = vp.enrolmentStats([[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 1]]);
  assert.ok(loose.threshold >= 0.45 && loose.threshold <= vp.DEFAULT_THRESHOLD);
  assert.equal(vp.statusFor(0.6, 0.55), 'verified');
  assert.equal(vp.statusFor(0.5, 0.55), 'unverified');
});

test('only an unmatched voice on an enrolled account is gated; typed text never is', () => {
  const base = { enrolled: true, source: 'dictation' as const };
  assert.equal(vp.speakerGated(undefined), false);
  assert.equal(vp.speakerGated({ ...base, status: 'verified' }), false);
  assert.equal(vp.speakerGated({ ...base, status: 'unverified' }), true);
  assert.equal(vp.speakerGated({ ...base, status: 'unknown', reason: 'too-short' }), true);
  assert.equal(vp.speakerGated({ ...base, status: 'unknown', reason: 'unavailable' }), true);
  assert.equal(vp.speakerGated({ status: 'unknown', reason: 'not-enrolled', enrolled: false, source: 'call' }), false);
  assert.match(vp.speakerNote({ ...base, status: 'unverified' })!, /NOT recognised/);
  assert.match(vp.speakerNote({ ...base, status: 'verified', source: 'call' })!, /matches/);
  assert.equal(vp.speakerNote({ status: 'unknown', enrolled: false, source: 'call' }), null);
});

test('a check id works once, for its own user only; a client cannot invent one', () => {
  const check = { status: 'verified' as const, enrolled: true, source: 'dictation' as const, score: 0.8 };
  const id = vp.issueCheck('u1', check);
  assert.equal(vp.takeCheck('u2', id), null);
  assert.deepEqual(vp.takeCheck('u1', id), check);
  assert.equal(vp.takeCheck('u1', id), null);
  assert.equal(vp.takeCheck('u1', 'verified'), null);
  assert.equal(vp.takeCheck('u1', { status: 'verified' }), null);
});

test('auto task titles drop notes and quotes; chatter is not work', () => {
  assert.equal(autoTask.taskTitle('[Voice call: Eric asked for this.]\nBook a table for two. Then email Sam.'), 'Book a table for two.');
  assert.equal(autoTask.taskTitle('[Replying to your earlier message:]\n> old text\n\ncheck the class records'), 'check the class records');
  assert.equal(autoTask.taskTitle('   '), 'Task');
  assert.ok(autoTask.taskTitle('x'.repeat(300)).length <= 90);
  assert.equal(autoTask.isWorkBatch(['react', 'load_tools']), false);
  assert.equal(autoTask.isWorkBatch(['ask_user']), false);
  assert.equal(autoTask.isWorkBatch(['load_tools', 'shell']), true);
  assert.equal(autoTask.isWorkBatch(['GOOGLEDRIVE_FIND_FILE']), true);
});

test('a restart closes automatic tasks left working, and leaves the model\'s own tasks alone', async () => {
  const { db, now } = await import('../src/db.ts');
  const { createBot } = await import('../src/bots.ts');
  await db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_vp', 'vp@test.local', 'VP', now());
  const bot = await createBot('usr_vp', { name: 'Greg', label: 'Worker' });
  const auto = await autoTask.startAutoTask('usr_vp', bot.id, 'Check the class records.');
  await db.prepare("INSERT INTO tasks(id,bot_id,title,state,created_at,updated_at) VALUES ('task_own',?,'Own task','working',?,?)").run(bot.id, now(), now());
  await autoTask.closeInterruptedAutoTasks();
  const state = async (id: string) => ((await db.prepare('SELECT state FROM tasks WHERE id=?').get(id)) as { state: string }).state;
  assert.equal(await state(auto), 'needs_input');
  assert.equal(await state('task_own'), 'working');
});

test('a request that failed before any task was made is listed as failed, with the error', async () => {
  const { db } = await import('../src/db.ts');
  const { createBot } = await import('../src/bots.ts');
  const bot = await createBot('usr_vp', { name: 'Jared', label: 'Chief of Staff' });
  const id = await autoTask.recordFailedTask('usr_vp', bot.id, 'Can you check the current weather today in Romblon?', "I hit an error and couldn't finish: 404 No endpoints found");
  const row = await db.prepare('SELECT title, state, note FROM tasks WHERE id=?').get(id) as { title: string; state: string; note: string };
  assert.equal(row.state, 'failed');
  assert.match(row.title, /weather today in Romblon/);
  assert.match(row.note, /404 No endpoints found/);
});

test('a reply to a Bot waiting on the user continues that task; private values never reach a title', async () => {
  const { db, now } = await import('../src/db.ts');
  const { createBot } = await import('../src/bots.ts');
  const bot = await createBot('usr_vp', { name: 'Gina', label: 'Worker' });
  const first = await autoTask.startAutoTask('usr_vp', bot.id, 'Grade the 16 submissions.');
  await autoTask.settleAutoTask('usr_vp', bot.id, first, 'needs_input', 'Asked you a question');
  const notReply = await autoTask.startAutoTask('usr_vp', bot.id, 'Summarise the meeting notes from Monday and send them to the team.');
  assert.notEqual(notReply, first, 'a new request (or another Bot\'s) starts its own task');
  await autoTask.dropAutoTask('usr_vp', bot.id, notReply);
  assert.equal(autoTask.looksLikeReply('Yes'), true);
  assert.equal(autoTask.looksLikeReply('[Answer to "Which class?"] IT2210'), true);
  const again = await autoTask.startAutoTask('usr_vp', bot.id, 'Yes', { reply: true });
  assert.equal(again, first, '"Yes" continues the task instead of starting a new one');
  const row = await db.prepare('SELECT title, state FROM tasks WHERE id=?').get(first) as { title: string; state: string };
  assert.equal(row.title, 'Grade the 16 submissions.');
  assert.equal(row.state, 'working');
  await autoTask.settleAutoTask('usr_vp', bot.id, first, 'done', 'Finished');
  const fresh = await autoTask.startAutoTask('usr_vp', bot.id, 'email: [secret GOOGLE_USERNAME] password: [secret PASSWORD]', { reply: true });
  assert.notEqual(fresh, first, 'a finished task is not reused');
  const t = (await db.prepare('SELECT title FROM tasks WHERE id=?').get(fresh) as { title: string }).title;
  assert.ok(!/secret/i.test(t), t);
  void now;
});

test('answering an approval puts the waiting task back to work straight away', async () => {
  const { db, now } = await import('../src/db.ts');
  const { createBot } = await import('../src/bots.ts');
  const bot = await createBot('usr_vp', { name: 'Heather', label: 'Daily Weather Brief' });
  const id = await autoTask.startAutoTask('usr_vp', bot.id, "What's the current weather for today?");
  await autoTask.settleAutoTask('usr_vp', bot.id, id, 'needs_input', 'Waiting for your approval');
  await db.prepare('INSERT INTO pending_turns(bot_id,state) VALUES (?,?)').run(bot.id, JSON.stringify({ calls: [], outputs: [], autoTaskId: id }));
  const row = async () => await db.prepare('SELECT state, note FROM tasks WHERE id=?').get(id) as { state: string; note: string };

  await autoTask.resumeWaitingTask('usr_vp', bot.id, true);
  assert.equal((await row()).state, 'working');
  assert.doesNotMatch((await row()).note, /Waiting for your approval/);

  await autoTask.settleAutoTask('usr_vp', bot.id, id, 'needs_input', 'Waiting for your approval');
  await autoTask.resumeWaitingTask('usr_vp', bot.id, false);
  assert.equal((await row()).state, 'working');

  // Nothing pending (or no automatic task in it): nothing changes.
  await db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(bot.id);
  await autoTask.settleAutoTask('usr_vp', bot.id, id, 'done', 'Sunny');
  await autoTask.resumeWaitingTask('usr_vp', bot.id, true);
  assert.equal((await row()).state, 'done');
  void now;
});
