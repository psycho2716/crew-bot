import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';

/**
 * PC control: a Bot acts on the user's own PC through the desktop app. These tests use a fake desktop app and
 * never touch the real PC. They cover the shared checks (pc-core), the routing on the host socket, what needs
 * the user's approval, and that an app connected only for PC control gets no Docker calls.
 */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-pc-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.DATABASE_URL = 'memory://';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.TEAMMATES_NO_SCHEDULER = '1';
process.env.LOCAL_DOCKER = '0';

const { db, now } = await import('../src/db.js');
const { newSessionToken, SESSION_COOKIE } = await import('../src/lib/auth.js');
const host = await import('../src/box/host.js');
const pc = await import('../src/box/pc-core.js');
const { policyFor } = await import('../src/agent/tools.js');
const { runPcControl } = await import('../src/agent/pc-control.js');

const server = createServer((_req, res) => { res.statusCode = 404; res.end(); });
host.attachComputerHost(server);
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => server.close());

async function user(email: string) {
  const id = `u-${email.split('@')[0]}`;
  await db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, email, email, now());
  return { id, cookie: `${SESSION_COOKIE}=${await newSessionToken(id)}`, boxId: `docker:teammates-box-${id}` };
}
const carol = await user('carol@example.test');
const dave = await user('dave@example.test');
const erin = await user('erin@example.test');
await db.prepare("INSERT INTO computers(user_id,status,updated_at,orgo_id,backend) VALUES (?, 'running', ?, ?, 'docker')").run(erin.id, now(), erin.boxId);

/** A fake desktop app that records PC actions and Docker calls. */
async function fakeHost(u: { cookie: string }, hello: Record<string, unknown>, answerPc: (req: any) => any = () => ({ ok: true, value: { done: true } })) {
  const ws = new WebSocket(`${base}/api/host/connect`, { headers: { Cookie: u.cookie } });
  const pcs: any[] = [];
  const calls: any[] = [];
  let welcome: any;
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.t === 'welcome') welcome = m;
    if (m.t === 'pc') { pcs.push(m.req); ws.send(JSON.stringify({ t: 'result', id: m.id, ...answerPc(m.req) })); }
    if (m.t === 'call') { calls.push(m); ws.send(JSON.stringify({ t: 'result', id: m.id, ok: true, value: null })); }
  });
  await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
  ws.send(JSON.stringify({ t: 'hello', device: 'Home PC', version: '0.2.8', docker: { ok: true, version: '27.0', image: true }, ...hello }));
  for (let i = 0; i < 50 && !welcome; i++) await new Promise((r) => setTimeout(r, 20));
  return { ws, pcs, calls, close: () => new Promise<void>((r) => { ws.once('close', () => r()); ws.close(); }) };
}

const ctx = (userId: string) => ({ userId, botId: 'bot_x', depth: 0, enqueueBotMessage: () => {} });
const parse = (r: { output: unknown }) => JSON.parse(String(r.output));

test('paths: only local files that don’t run code', () => {
  assert.equal(pc.checkPcPath('C:/Users/me/Documents/report.pdf'), 'C:\\Users\\me\\Documents\\report.pdf');
  for (const bad of ['report.pdf', '\\\\server\\share\\a.pdf', 'C:\\x\\run.exe', 'C:\\x\\run.EXE. ', 'C:\\x\\a.bat', 'C:\\x\\s.ps1', 'C:\\x\\link.lnk', 'C:\\x\\a.txt:hidden', 'C:\\x\\a.hta']) {
    assert.throws(() => pc.checkPcPath(bad), pc.PcError, bad);
  }
  assert.equal(pc.checkPcUrl('https://example.com/a'), 'https://example.com/a');
  for (const bad of ['file:///C:/x.pdf', 'ms-settings:privacy', 'javascript:alert(1)', 'not a url']) assert.throws(() => pc.checkPcUrl(bad), pc.PcError, bad);
  assert.equal(pc.safeFileName('/root/teammates/out/Report 1.pdf'), 'Report 1.pdf');
  assert.throws(() => pc.safeFileName('/tmp/evil.cmd'), pc.PcError);
  // Only documents, pictures, audio and video: anything an installed app might run is refused.
  for (const bad of ['C:\\x\\deploy.py', 'C:\\x\\a.pyw', 'C:\\x\\m.docm', 'C:\\x\\b.xlsm', 'C:\\x\\disk.iso', 'C:\\x\\v.vhdx', 'C:\\x\\s.ahk']) {
    assert.throws(() => pc.checkPcPath(bad), pc.PcError, bad);
  }
  for (const bad of ['/r/x.py', '/r/m.docm', '/r/d.iso']) assert.throws(() => pc.safeFileName(bad), pc.PcError, bad);
  for (const ok of ['C:\\x\\a.pdf', 'C:\\x\\b.DOCX', 'C:\\x\\photo.jpg', 'C:\\Users\\me\\Documents']) assert.equal(pc.checkPcPath(ok), ok);
  assert.throws(() => pc.checkPcRequest({ action: 'print', path: 'C:\\Users\\me\\Documents' }), pc.PcError, 'a folder can’t be printed');
});

test('a file from the Bot’s computer is read back in chunks that fit one shell call', async () => {
  const { readComputerFile } = await import('../src/agent/view-image.js');
  const file = Buffer.alloc(120_000, 7);
  const calls: string[] = [];
  // A shell whose output is capped, like the real one: a too-big chunk would come back short.
  const bash = async (cmd: string) => {
    calls.push(cmd);
    const m = cmd.match(/tail -c \+(\d+) .*head -c (\d+)/)!;
    const out = file.subarray(Number(m[1]) - 1, Number(m[1]) - 1 + Number(m[2])).toString('base64');
    return { exit_code: 0, output: out.slice(0, 64_000) };
  };
  const got = await readComputerFile(bash, "/root/it's.pdf", file.length);
  assert.ok(got.equals(file));
  assert.equal(calls.length, 3);
  assert.match(calls[0], /'\/root\/it'\\''s\.pdf'/);
  await assert.rejects(readComputerFile(async () => ({ exit_code: 0, output: '' }), '/a.pdf', 10), /Read 0 of 10/);
});

test('apps: exact name wins, one partial match opens, several ask which', () => {
  const apps = [{ name: 'Word', id: 'w' }, { name: 'WordPad', id: 'wp' }, { name: 'Microsoft Excel', id: 'x' }, { name: 'Excel Viewer', id: 'xv' }];
  assert.equal(pc.matchApps('word', apps).app?.id, 'w');
  assert.equal(pc.matchApps('microsoft excel', apps).app?.id, 'x');
  assert.equal(pc.matchApps('pad', apps).app?.id, 'wp');
  const many = pc.matchApps('excel', apps);
  assert.equal(many.app, undefined);
  assert.deepEqual(many.candidates.map((a) => a.id), ['x', 'xv']);
  assert.deepEqual(pc.matchApps('photoshop', apps).candidates, []);
});

test('requests are checked before they leave the server', () => {
  assert.throws(() => pc.checkPcRequest({ action: 'run_command' }), pc.PcError);
  assert.throws(() => pc.checkPcRequest({ action: 'open', path: 'C:\\a.exe' }), pc.PcError);
  assert.throws(() => pc.checkPcRequest({ action: 'volume', level: 150 }), pc.PcError);
  assert.throws(() => pc.checkPcRequest({ action: 'volume' }), pc.PcError);
  assert.deepEqual(pc.checkPcRequest({ action: 'volume', level: 33.6 }), { action: 'volume', level: 34 });
  assert.deepEqual(pc.checkPcRequest({ action: 'open', url: 'https://x.test' }), { action: 'open', url: 'https://x.test/' });
  const f = pc.checkPcRequest({ action: 'print', from_computer: '/r/a.pdf' }, { name: '/r/a.pdf', data: Buffer.from('x') });
  assert.equal(f.file?.name, 'a.pdf');
});

test('printing and power actions ask first; the rest just run; the card names the PC', async () => {
  const h = await fakeHost(carol, { pc: true, caps: ['pc'] });
  for (const action of ['print', 'lock', 'sleep', 'restart', 'shutdown']) {
    assert.equal((await policyFor(carol.id, 'pc_control', { action, path: 'C:\\a.pdf' })).decision, 'ask', action);
  }
  for (const action of ['status', 'list_apps', 'open_app', 'open', 'notify', 'screenshot', 'volume', 'cancel_shutdown']) {
    assert.equal((await policyFor(carol.id, 'pc_control', { action })).decision, 'allow', action);
  }
  const p = await policyFor(carol.id, 'pc_control', { action: 'shutdown' });
  assert.equal(p.key, 'pc_control.shutdown');
  assert.equal(p.title, 'PC: shut down your PC (open apps close without saving) (Home PC)');
  assert.equal((await policyFor(carol.id, 'pc_control', { action: 'print', from_computer: '/root/out/Grades.pdf' })).title, 'PC: print “Grades.pdf” on Home PC');
  await db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES (?,?,'always_allow')").run(carol.id, 'pc_control.lock');
  assert.equal((await policyFor(carol.id, 'pc_control', { action: 'lock' })).decision, 'allow');
  await h.close();
});

test('a PC action reaches the user’s own desktop app and comes back', async () => {
  const h = await fakeHost(carol, { pc: true, caps: ['pc'] }, (req) => (req.action === 'open_app' ? { ok: true, value: { opened: 'Microsoft Word' } } : { ok: false, status: 400, error: 'No app called “x”' }));
  const ok = parse(await runPcControl({ action: 'open_app', app: 'word' }, ctx(carol.id)));
  assert.deepEqual(ok, { ok: true, device: 'Home PC', opened: 'Microsoft Word' });
  assert.deepEqual(h.pcs, [{ action: 'open_app', app: 'word' }]);
  const bad = parse(await runPcControl({ action: 'open', path: 'C:\\x\\a.exe' }, ctx(carol.id)));
  assert.equal(bad.ok, false);
  assert.equal(h.pcs.length, 1, 'a blocked file never reaches the PC');
  const failed = parse(await runPcControl({ action: 'list_apps' }, ctx(carol.id)));
  assert.deepEqual(failed, { ok: false, error: 'No app called “x”' });
  // Another user's Bot can't reach this PC.
  assert.match(parse(await runPcControl({ action: 'status' }, ctx(dave.id))).error, /isn’t running on your PC/);
  await h.close();
});

test('clear messages when PC control is off, the app is old, or nothing is connected', async () => {
  assert.match(parse(await runPcControl({ action: 'status' }, ctx(dave.id))).error, /desktop app isn’t running/);
  const old = await fakeHost(dave, {});
  assert.match(parse(await runPcControl({ action: 'status' }, ctx(dave.id))).error, /too old/);
  await old.close();
  const off = await fakeHost(dave, { caps: ['pc'], pc: false });
  assert.match(parse(await runPcControl({ action: 'status' }, ctx(dave.id))).error, /Let Bots use this PC/);
  assert.equal(off.pcs.length, 0);
  await off.close();
});

test('an app connected only for PC control gets no Docker calls', async () => {
  const h = await fakeHost(erin, { hosting: false, caps: ['pc'], pc: true });
  const st = await host.computerStatusFor(erin.id);
  assert.equal(st.ok, false);
  await assert.rejects(host.computerBox.getComputer(erin.boxId), /offline/);
  assert.equal(h.calls.length, 0);
  await h.close();
});

test('the same PC reconnecting with hosting turned off replaces its own old connection', async () => {
  const first = await fakeHost(erin, { caps: ['pc'], pc: true });
  const firstClosed = new Promise<number>((r) => first.ws.once('close', (code) => r(code)));
  const second = await fakeHost(erin, { hosting: false, caps: ['pc'], pc: true }, () => ({ ok: true, value: { device: 'Home PC' } }));
  assert.equal(await firstClosed, 4000); // replaced, not refused (4009)
  assert.equal(parse(await runPcControl({ action: 'status' }, ctx(erin.id))).ok, true);
  assert.equal(second.pcs.length, 1);
  await second.close();
});
