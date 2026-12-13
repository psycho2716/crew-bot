import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Links (and the file/folder IDs in them) are never hidden; real keys and card numbers still are. */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-privacy-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.DATABASE_URL = 'memory://';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.TEAMMATES_NO_SCHEDULER = '1';

const { db, now } = await import('../src/db.js');
const { createBot } = await import('../src/bots.js');
const { protectMessage } = await import('../src/privacy.js');
const { findSensitive } = await import('../src/privacy-detect.js');
const { saveSecret } = await import('../src/vault.js');

await db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_p', 'p@example.test', 'Pat', now());
const bot = await createBot('usr_p', { name: 'Keeper', label: 'Files' });

const FOLDER = '1qGkZ8vXw3Lm9TbR2yNcP5dHf7JsA0eUo'; // the shape of a Google Drive folder ID
const DOC = '1Zx9Kq3VbN7mLp2Wt5Rc8Yd4Hg6Jf0SaE1uIo3PkQw7T'; // a Docs/Sheets ID

test('Drive, Docs and Sheets links are left whole', async () => {
  for (const text of [
    `Upload it to https://drive.google.com/drive/folders/${FOLDER} please`,
    `The sheet: https://docs.google.com/spreadsheets/d/${DOC}/edit#gid=0`,
    `see www.example.com/files/${DOC}?card=4111111111111111`,
  ]) {
    const r = await protectMessage('usr_p', bot.id, text);
    assert.equal(r.text, text);
    assert.equal(r.hidden.length, 0);
  }
});

test('a bare file or folder ID named as one is not a secret', () => {
  for (const text of [`folder id ${FOLDER}`, `Drive file: ${DOC}`, `the doc ${DOC} is final`]) {
    assert.deepEqual(findSensitive(text), [], text);
  }
});

test('real keys, random tokens and card numbers are still hidden', async () => {
  const r = await protectMessage('usr_p', bot.id, 'my key is sk-proj-abcDEF1234567890abcDEF1234567890 and card 4111 1111 1111 1111');
  assert.ok(!r.text.includes('sk-proj-abcDEF'));
  assert.ok(!r.text.includes('4111 1111 1111 1111'));
  const t = await protectMessage('usr_p', bot.id, 'token: Zq8XkP3mW9rT2vL7nB4cY6hJ1dF5gS0aQe');
  assert.match(t.text, /\[secret /);
});

test('a value saved earlier stays readable inside a link, but is hidden on its own', async () => {
  await saveSecret('usr_p', { botId: bot.id, name: 'OLD_SECRET', value: FOLDER, service: 'Secret', note: 'test' });
  const link = `https://drive.google.com/drive/folders/${FOLDER}`;
  const r = await protectMessage('usr_p', bot.id, `Open ${link} and also ${FOLDER}`);
  assert.equal(r.text, `Open ${link} and also [secret OLD_SECRET]`);
});
