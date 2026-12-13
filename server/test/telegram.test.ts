import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

/**
 * Telegram bridge against a mocked Bot API: linking, chat filtering, routing into the Bot's chat,
 * attachments, reply splitting / formatting, inline-keyboard answers and disconnecting.
 * No real Telegram account is contacted (TELEGRAM_API_URL points at a local server).
 */

const TOKEN = '123456789:AAFakeTokenForTestsOnly_abcdefghijklmn';
const OWNER = 111;
const STRANGER = 222;

interface Call { method: string; params: any }
const calls: Call[] = [];
const pending: any[] = [];
let updateId = 1;
let msgId = 1000;

const mock = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const url = req.url ?? '';
  if (url.startsWith(`/file/bot${TOKEN}/`)) { res.end(Buffer.from('fake-jpeg-bytes')); return; }
  const m = /^\/bot([^/]+)\/(\w+)$/.exec(url);
  const reply = (body: unknown) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); };
  if (!m || m[1] !== TOKEN) return reply({ ok: false, error_code: 401, description: 'Unauthorized' });
  const method = m[2];
  const params = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
  if (method !== 'getUpdates') calls.push({ method, params });
  switch (method) {
    case 'getMe': return reply({ ok: true, result: { id: 999, is_bot: true, username: 'test_cos_bot', first_name: 'CoS' } });
    case 'getUpdates': {
      if (!pending.length) await new Promise((r) => setTimeout(r, 30));
      const out = pending.splice(0).map((u) => ({ update_id: updateId++, ...u }));
      return reply({ ok: true, result: out });
    }
    case 'sendMessage': return reply({ ok: true, result: { message_id: msgId++, chat: { id: params.chat_id }, text: params.text } });
    case 'getFile': return reply({ ok: true, result: { file_id: params.file_id, file_path: 'photos/p.jpg', file_size: 15 } });
    default: return reply({ ok: true, result: true });
  }
});
await new Promise<void>((r) => mock.listen(0, '127.0.0.1', r));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-tg-'));
Object.assign(process.env, {
  TELEGRAM_API_URL: `http://127.0.0.1:${(mock.address() as AddressInfo).port}`,
  TELEGRAM_POLL_TIMEOUT: '0',
  DB_PATH: path.join(tmp, 'test.db'),
  DATABASE_URL: 'memory://',
  COMPOSIO_API_KEY: 'test',
  SESSION_SECRET: 'test-secret-test-secret-test-secret',
  TEAMMATES_ATTACHMENTS_DIR: path.join(tmp, 'attachments'),
  TEAMMATES_NO_SCHEDULER: '1',
});
delete process.env.XAI_API_KEY;

// Everything printed must be free of the token.
const logged: string[] = [];
for (const k of ['log', 'warn', 'error'] as const) {
  const orig = console[k].bind(console);
  console[k] = (...a: unknown[]) => { logged.push(a.map(String).join(' ')); orig(...a); };
}

const { db, now } = await import('../src/db.js');
const { createBot } = await import('../src/bots.js');
const { appendRow, getRow, listRows } = await import('../src/store.js');
const { initTelegram, telegramApi, toTelegramHtml, splitMarkdown, stopPolling } = await import('../src/telegram.js');

const userId = 'usr_tgtest';
await db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, 'tg@test.local', 'Tester', now());
await db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run('sess_tg', userId, now(), now() + 3600_000);
const bot = await createBot(userId, { name: 'Chief', isPrimary: true }) as { id: string };
const cookie = 'teammates_session=sess_tg';
const api = (method: string, p = '/', body?: unknown) =>
  telegramApi.request(p, { method, headers: { cookie, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, json: (await r.json()) as any }));

const waitFor = async <T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, what: string, ms = 3000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};
const sent = (pred: (c: Call) => boolean = () => true) => calls.filter((c) => c.method === 'sendMessage' && pred(c));
const userRows = async () => (await listRows(bot.id)).filter((r: any) => r.kind === 'message' && r.body.role === 'user');
const msg = (chatId: number, extra: Record<string, unknown>) => ({ message: { message_id: msgId++, date: 0, chat: { id: chatId, type: 'private' }, from: { id: chatId, first_name: chatId === OWNER ? 'Owner' : 'Eve' }, ...extra } });

after(() => {
  stopPolling(userId);
  mock.close();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

await initTelegram();

test('rejects a malformed token without calling Telegram', async () => {
  const r = await api('PUT', '/', { token: 'nope' });
  assert.equal(r.status, 400);
  assert.equal(calls.length, 0);
});

test('saves a token checked with getMe and offers a one-time link', async () => {
  const r = await api('PUT', '/', { token: TOKEN });
  assert.equal(r.status, 200);
  assert.equal(r.json.connected, true);
  assert.equal(r.json.linked, false);
  assert.equal(r.json.botUsername, 'test_cos_bot');
  assert.match(r.json.linkUrl, /^https:\/\/t\.me\/test_cos_bot\?start=[\w-]+$/);
  assert.ok(calls.some((c) => c.method === 'getMe'));
  assert.ok(!JSON.stringify(r.json).includes(TOKEN), 'token is never sent to the browser');
  const stored = await db.prepare('SELECT token_enc FROM telegram_links WHERE user_id=?').get(userId) as any;
  assert.ok(!String(stored.token_enc).includes(TOKEN), 'token is stored encrypted');
});

test('only /start with the right code links a chat', async () => {
  const code = (await api('GET')).json.linkCode as string;
  pending.push(msg(STRANGER, { text: '/start wrong-code' }));
  pending.push(msg(STRANGER, { text: 'hi, let me in' }));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await api('GET')).json.linked, false);
  assert.equal(sent().length, 0, 'strangers get no reply');
  assert.equal((await userRows()).length, 0);

  pending.push(msg(OWNER, { text: `/start ${code}` }));
  await waitFor(() => sent((c) => c.params.chat_id === OWNER).length, 'link confirmation');
  const s = (await api('GET')).json;
  assert.equal(s.linked, true);
  assert.equal(s.chatName, 'Owner');
  assert.equal(s.linkUrl, null);

  // The used code can't link another chat.
  pending.push(msg(STRANGER, { text: `/start ${code}` }));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(sent((c) => c.params.chat_id === STRANGER).length, 0);
});

test('linked-chat messages go into the Bot chat; others are ignored', async () => {
  pending.push(msg(STRANGER, { text: 'ignore me' }));
  pending.push(msg(OWNER, { text: 'Hello from Telegram' }));
  const row = await waitFor(async () => (await userRows()).find((r: any) => r.body.text === 'Hello from Telegram'), 'user row');
  assert.ok(row);
  assert.ok(!(await userRows()).some((r: any) => r.body.text === 'ignore me'));
  await waitFor(() => calls.some((c) => c.method === 'sendChatAction' && c.params.chat_id === OWNER && c.params.action === 'typing'), 'typing indicator');
});

test('photos arrive as attachments', async () => {
  pending.push(msg(OWNER, { photo: [{ file_id: 'small', file_size: 5 }, { file_id: 'big', file_size: 15 }], caption: 'look' }));
  const row: any = await waitFor(async () => (await userRows()).find((r: any) => r.body.text === 'look'), 'photo row');
  assert.equal(row.body.attachments?.length, 1);
  assert.equal(row.body.attachments[0].mime, 'image/jpeg');
  assert.ok(calls.some((c) => c.method === 'getFile' && c.params.file_id === 'big'), 'downloads the largest size');
});

test('long Bot replies are split under 4096 chars and formatted as safe HTML', async () => {
  const before = sent().length;
  const para = 'Some **bold** text with <tags> & `code`. '.repeat(40);
  const long = Array.from({ length: 8 }, () => para).join('\n\n');
  await appendRow(bot.id, 'message', { type: 'message', role: 'assistant', text: long });
  await waitFor(() => sent().length >= before + 3, 'split reply');
  const parts = sent().slice(before);
  for (const p of parts) {
    assert.ok(p.params.text.length <= 4096);
    assert.equal(p.params.parse_mode, 'HTML');
    assert.equal(p.params.chat_id, OWNER);
    assert.ok(!/<tags>/.test(p.params.text), 'raw < is escaped');
  }
  assert.ok(parts[0].params.text.includes('<b>bold</b>'));
});

test('a streaming update is not sent; a rewrite of a sent row is not sent twice', async () => {
  // Earlier tests' replies may still be on their way; start counting once they've settled.
  for (let last = -1; last !== sent().length; ) { last = sent().length; await new Promise((res) => setTimeout(res, 250)); }
  const before = sent().length;
  const r = await appendRow(bot.id, 'message', { type: 'message', role: 'assistant', text: 'partial', streaming: true });
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(sent().length, before);
  const { updateRow } = await import('../src/store.js');
  await updateRow(bot.id, r.seq, { type: 'message', role: 'assistant', text: 'final answer', streaming: false });
  await waitFor(() => sent().length === before + 1, 'final reply');
  await updateRow(bot.id, r.seq, { type: 'message', role: 'assistant', text: 'final answer', streaming: false });
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(sent().length, before + 1);
});

test('question cards become inline buttons, answered only from the linked chat', async () => {
  const card = await appendRow(bot.id, 'card', { type: 'card', card: 'question', question: 'Which day?', options: ['Monday', 'Tuesday'], status: 'pending' } as any);
  const q = await waitFor(() => sent((c) => !!c.params.reply_markup?.inline_keyboard).find((c) => String(c.params.text).includes('Which day?')), 'question message');
  const buttons = q.params.reply_markup.inline_keyboard.flat();
  assert.deepEqual(buttons.map((b: any) => b.text), ['Monday', 'Tuesday']);
  const tue = buttons[1].callback_data as string;

  pending.push({ callback_query: { id: 'cq1', from: { id: STRANGER }, message: { message_id: 1, chat: { id: STRANGER } }, data: tue } });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(((await getRow(bot.id, card.seq))!.body as any).status, 'pending');

  pending.push({ callback_query: { id: 'cq2', from: { id: OWNER }, message: { message_id: 1, chat: { id: OWNER } }, data: tue } });
  await waitFor(async () => ((await getRow(bot.id, card.seq))!.body as any).status === 'answered', 'answered card');
  assert.equal(((await getRow(bot.id, card.seq))!.body as any).answer, 'Tuesday');
  // The card is saved before the callback is acknowledged, so wait for the acknowledgement too.
  await waitFor(() => calls.some((c) => c.method === 'answerCallbackQuery' && c.params.callback_query_id === 'cq2'), 'callback answered');
  await waitFor(() => calls.some((c) => c.method === 'editMessageReplyMarkup'), 'buttons removed');
});

test('approval cards get Allow / Deny buttons', async () => {
  const id = 'apr_tgtest';
  const row = await appendRow(bot.id, 'card', { type: 'card', card: 'approval', approvalId: id, title: 'Send email', detail: 'to bob', status: 'pending' } as any);
  await db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES (?,?,?,?,?,?,?)').run(id, bot.id, row.seq, 'call1', 'gmail_send', 'pending', now());
  const m = await waitFor(() => sent((c) => String(c.params.text).includes('Send email')).at(-1), 'approval message');
  const data = m.params.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data);
  assert.deepEqual(data, [`ap:${id}:a`, `ap:${id}:A`, `ap:${id}:d`]);
  pending.push({ callback_query: { id: 'cq3', from: { id: OWNER }, message: { message_id: 1, chat: { id: OWNER } }, data: `ap:${id}:d` } });
  await waitFor(async () => (await db.prepare('SELECT status FROM approvals WHERE id=?').get(id) as any).status === 'denied', 'denied approval');
});

test('markdown helpers', () => {
  assert.equal(toTelegramHtml('a <b> & **c**'), 'a &lt;b&gt; &amp; <b>c</b>');
  assert.equal(toTelegramHtml('```js\nif (a<b) x()\n```'), '<pre><code class="language-js">if (a&lt;b) x()</code></pre>');
  assert.equal(toTelegramHtml('[site](https://x.y/?a=1&b=2)'), '<a href="https://x.y/?a=1&amp;b=2">site</a>');
  const parts = splitMarkdown('```\n' + 'line\n'.repeat(2000) + '```', 3500);
  assert.ok(parts.length > 1);
  for (const p of parts) {
    assert.ok(p.length <= 3500 + 8);
    assert.equal((p.match(/```/g) ?? []).length % 2, 0, 'code fences stay balanced');
  }
});

test('disconnect forgets the token and stops replying', async () => {
  const r = await api('DELETE');
  assert.equal(r.json.connected, false);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM telegram_links').get()).n, 0);
  const before = calls.length;
  await appendRow(bot.id, 'message', { type: 'message', role: 'assistant', text: 'anyone there?' });
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(calls.slice(before).filter((c) => c.method === 'sendMessage').length, 0);
});

test('the token never appears in logs', () => {
  assert.ok(!logged.some((l) => l.includes(TOKEN)));
});
