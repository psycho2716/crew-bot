import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Key cards (request_secret): the typed value reaches only the encrypted vault, never the card, the
 * transcript or the Bot's prompt. Also: every Bot can use every saved key and login, and a reply that
 * is only a "[Stay silent]" note is recognised.
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-secretcard-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.DATABASE_URL = 'memory://';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.TEAMMATES_NO_SCHEDULER = '1';

const { db, now } = await import('../src/db.js');
const { initSubagents } = await import('../src/agent/subagents.js');
const { createBot } = await import('../src/bots.js');
const { listRows, getRow } = await import('../src/store.js');
const { toolMap } = await import('../src/agent/tools.js');
const { saveSecretCard } = await import('../src/messages.js');
const { saveSecret, secretValues, secretPromptLines, reservedSecretName } = await import('../src/vault.js');
const { saveLogin, listLogins, loginForHost } = await import('../src/logins.js');
const { isSilenceNote } = await import('../src/agent/recovery.js');

initSubagents();

const userId = 'usr_secretcard';
await db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, 'sc@test.local', 'Tester', now());
const ada = await createBot(userId, { name: 'Ada', isPrimary: true });
const bee = await createBot(userId, { name: 'Bee' });

const VALUE = 'sk-test-0123456789abcdefghijklmnop';
const queued: { id: string; text: string }[] = [];
const fakeEnqueue = (id: string, t: any) => { queued.push({ id, text: String(t.text ?? '') }); };

const ctx = (botId: string) => ({ userId, botId, depth: 0, enqueueBotMessage: async () => {} }) as any;

async function askForKey(fields: any[], extra: Record<string, unknown> = {}) {
  const tool = toolMap.get('request_secret')!;
  const res = await tool.impl({ service: 'Brave Search API', reason: 'To set up the Brave MCP server on my computer.', fields, ...extra }, ctx(ada.id));
  const rows = await listRows(ada.id);
  const card = [...rows].reverse().find((r) => r.body.type === 'card' && (r.body as any).card === 'secret')!;
  return { res, card };
}

test('request_secret shows a key card and ends the turn', async () => {
  const { res, card } = await askForKey([{ name: 'brave api key', label: 'API key', placeholder: 'BSA...' }]);
  assert.equal(res.endTurn, true);
  const body = card.body as any;
  assert.equal(body.status, 'pending');
  assert.deepEqual(body.fields.map((f: any) => f.name), ['BRAVE_API_KEY']);
  assert.equal(body.shared, false);
});

test('request_secret refuses a name the shell relies on', async () => {
  const tool = toolMap.get('request_secret')!;
  const res = await tool.impl({ service: 'X', reason: 'y', fields: [{ name: 'LD_PRELOAD', label: 'Key' }] }, ctx(ada.id));
  assert.match(String(res.output), /used by the system/);
  assert.ok(reservedSecretName('PATH'));
  assert.equal(reservedSecretName('GITHUB_TOKEN'), null);
  await assert.rejects(saveSecret(userId, { botId: null, name: 'PATH', value: 'x' }), /used by the system/);
});

test('saving keeps the value only in the vault, once, under the names on the card', async () => {
  const { card } = await askForKey([{ name: 'SEARCH_KEY', label: 'API key' }]);
  queued.length = 0;
  // A client trying to add its own name is ignored: only the card's fields are saved.
  const err = await saveSecretCard(userId, ada, card.seq, { values: { SEARCH_KEY: `  ${VALUE}  `, EVIL_EXTRA: 'nope' } }, { enqueue: fakeEnqueue });
  assert.equal(err, null);

  const saved = (await getRow(ada.id, card.seq))!.body as any;
  assert.equal(saved.status, 'saved');
  assert.deepEqual(saved.saved.map((s: any) => s.name), ['SEARCH_KEY']);
  assert.ok(!JSON.stringify(saved).includes(VALUE), 'the card never holds the value');
  assert.ok(!JSON.stringify(await listRows(ada.id)).includes(VALUE), 'no row holds the value');

  assert.equal(queued.length, 1);
  assert.equal(queued[0].id, ada.id);
  assert.match(queued[0].text, /\$SEARCH_KEY/);
  assert.ok(!queued[0].text.includes(VALUE), 'the Bot is told the name, not the value');

  assert.equal((await secretValues(userId, ada.id)).get('SEARCH_KEY'), VALUE, 'stored trimmed');
  assert.equal((await secretValues(userId, ada.id)).get('EVIL_EXTRA'), undefined);
  const raw = await db.prepare("SELECT value_enc FROM secrets WHERE user_id=? AND name='SEARCH_KEY'").get(userId) as any;
  assert.ok(!String(raw.value_enc).includes(VALUE), 'encrypted at rest');
  assert.ok(!(await secretPromptLines(userId, ada.id)).includes(VALUE));

  const again = await saveSecretCard(userId, ada, card.seq, { values: { SEARCH_KEY: 'other' } }, { enqueue: fakeEnqueue });
  assert.match(String(again), /already used/);
  assert.equal((await secretValues(userId, ada.id)).get('SEARCH_KEY'), VALUE, 'a second submit changes nothing');
  assert.equal(queued.length, 1);
});

test('a required key left empty is refused and the card stays open', async () => {
  const { card } = await askForKey([{ name: 'NEEDED_KEY', label: 'Token' }, { name: 'MAYBE_KEY', label: 'Org id', optional: true }]);
  const err = await saveSecretCard(userId, ada, card.seq, { values: { MAYBE_KEY: 'org' } }, { enqueue: fakeEnqueue });
  assert.match(String(err), /Fill in: Token/);
  assert.equal(((await getRow(ada.id, card.seq))!.body as any).status, 'pending');
});

test('the shared box on the card decides who gets the key', async () => {
  const { card } = await askForKey([{ name: 'TEAM_KEY', label: 'Key' }]);
  assert.equal(await saveSecretCard(userId, ada, card.seq, { values: { TEAM_KEY: 'team-value-123' }, shared: true }, { enqueue: fakeEnqueue }), null);
  const row = await db.prepare("SELECT bot_id FROM secrets WHERE user_id=? AND name='TEAM_KEY'").get(userId) as any;
  assert.equal(row.bot_id, null);
});

test('every Bot can use every saved key; its own wins a name clash', async () => {
  await saveSecret(userId, { botId: ada.id, name: 'ONLY_ADA', value: 'ada-secret-1' });
  assert.equal((await secretValues(userId, bee.id)).get('ONLY_ADA'), 'ada-secret-1', 'Bee sees a key saved for Ada');
  assert.match(await secretPromptLines(userId, bee.id), /\$ONLY_ADA/);
  await saveSecret(userId, { botId: null, name: 'CLASH', value: 'shared-value' });
  await saveSecret(userId, { botId: bee.id, name: 'CLASH', value: 'bee-value' });
  await saveSecret(userId, { botId: ada.id, name: 'CLASH', value: 'ada-value' });
  assert.equal((await secretValues(userId, bee.id)).get('CLASH'), 'bee-value');
  assert.equal((await secretValues(userId, ada.id)).get('CLASH'), 'ada-value');
});

test('every Bot can use every saved login; its own comes first on the same site', async () => {
  await saveLogin(userId, { botId: ada.id, site: 'example.com', label: 'Ada account', username: 'ada', password: 'pw-ada-1' });
  assert.ok((await listLogins(userId, bee.id)).some((l) => l.site === 'example.com'), 'Bee sees a login saved for Ada');
  assert.equal((await loginForHost(userId, bee.id, 'example.com')).login?.username, 'ada');
  await saveLogin(userId, { botId: bee.id, site: 'example.com', label: 'Bee account', username: 'bee', password: 'pw-bee-1' });
  assert.equal((await loginForHost(userId, bee.id, 'example.com')).login?.username, 'bee');
  assert.equal((await loginForHost(userId, ada.id, 'example.com')).login?.username, 'ada');
});

test('a "[Stay silent]" note is recognised, a real reply is not', () => {
  for (const s of ['[Stay silent; no reply sent.]', '(no reply)', '*stays quiet*', 'NO_REPLY', '[Nothing to report]', '[Silent]']) assert.ok(isSilenceNote(s), s);
  for (const s of ['Done. [no reply needed for X] but here is the list', '[Link](https://x.com)', '(See above)', '**Summary**: ok', 'Nothing new today.']) assert.ok(!isSilenceNote(s), s);
});

test('send_to_bot refuses a silence note', async () => {
  const sent: string[] = [];
  const res = await toolMap.get('send_to_bot')!.impl({ bot_name: 'Bee', message: '[Stay silent; no reply sent.]' }, { ...ctx(ada.id), enqueueBotMessage: async (_f: string, _t: string, text: string) => { sent.push(text); } });
  assert.equal(sent.length, 0);
  assert.match(String(res.output), /stay_silent/);
});

test('a website password is never asked on a key card or a question card; saved logins are named instead', async () => {
  await saveLogin(userId, { botId: null, site: 'accounts.google.com', label: 'School Google', username: 'me@school.edu', password: 'pw-google-1' });
  const before = (await listRows(ada.id)).length;

  const viaKey = await toolMap.get('request_secret')!.impl({ service: 'Google Account', reason: 'Sign in to Deskmate', fields: [{ name: 'GOOGLE_EMAIL', label: 'Google account email' }, { name: 'GOOGLE_PASSWORD', label: 'Google account password' }] }, ctx(ada.id));
  assert.match(String(viaKey.output), /fill_saved_login/);
  assert.match(String(viaKey.output), /accounts\.google\.com/);
  assert.notEqual(viaKey.endTurn, true);

  const viaQuestion = await toolMap.get('ask_user')!.impl({ question: 'Please enter your Google account email and password', fields: [{ label: 'email' }, { label: 'password' }] }, ctx(ada.id));
  assert.match(String(viaQuestion.output), /fill_saved_login/);
  assert.notEqual(viaQuestion.endTurn, true);
  assert.equal((await listRows(ada.id)).length, before, 'no card was shown');
});

test('an account email next to an API token is still fine on a key card', async () => {
  const res = await toolMap.get('request_secret')!.impl({ service: 'Jira', reason: 'Read tickets', fields: [{ name: 'JIRA_EMAIL', label: 'Account email' }, { name: 'JIRA_API_TOKEN', label: 'API token' }] }, ctx(ada.id));
  assert.equal(res.endTurn, true);
});

test('a database or app password is fine on a key card; only website sign-ins are refused', async () => {
  const db1 = await toolMap.get('request_secret')!.impl({ service: 'Postgres MCP server', reason: 'Connect to the reporting database', fields: [{ name: 'DB_PASSWORD', label: 'Database password' }] }, ctx(ada.id));
  assert.equal(db1.endTurn, true);
  const site = await toolMap.get('request_secret')!.impl({ service: 'Deskmate', reason: 'Sign in to download submissions', fields: [{ name: 'DESKMATE_PASSWORD', label: 'Password' }] }, ctx(ada.id));
  assert.match(String(site.output), /fill_saved_login/);
});
