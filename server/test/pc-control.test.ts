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

test('screen actions: coordinates in screenshot pixels, keys by name, text capped', () => {
  assert.deepEqual(pc.shotSize(1920, 1080), { width: 1600, height: 900 });
  assert.deepEqual(pc.shotSize(1280, 720), { width: 1280, height: 720 });
  assert.deepEqual(pc.toFraction(0, 0, { width: 1600, height: 900 }), { fx: 0.5 / 1600, fy: 0.5 / 900 });
  assert.throws(() => pc.toFraction(1600, 10, { width: 1600, height: 900 }), /off the screen/);
  assert.deepEqual(pc.parseKeys('ctrl+s'), [0x11, 0x53]);
  assert.deepEqual(pc.parseKeys('Return'), [0x0d]);
  assert.deepEqual(pc.parseKeys('alt+F4'), [0x12, 0x73]);
  assert.deepEqual(pc.parseKeys('win+d'), [0x5b, 0x44]);
  assert.throws(() => pc.parseKeys('ctrl+banana'), /Unknown key/);
  assert.deepEqual(pc.checkPcRequest({ action: 'click', x: 10, y: 20 }), { action: 'click', x: 10, y: 20, button: 'left', double: false });
  assert.deepEqual(pc.checkPcRequest({ action: 'key', keys: 'ctrl+l' }), { action: 'key', vks: [0x11, 0x4c] });
  assert.deepEqual(pc.checkPcRequest({ action: 'type', text: 'a\r\nb' }), { action: 'type', text: 'a\nb' });
  assert.throws(() => pc.checkPcRequest({ action: 'click', x: -1, y: 2 }), pc.PcError);
  assert.throws(() => pc.checkPcRequest({ action: 'click', x: 1.5, y: 2 }), pc.PcError);
  assert.throws(() => pc.checkPcRequest({ action: 'scroll', x: 1, y: 2, direction: 'sideways' }), pc.PcError);
  assert.throws(() => pc.checkPcRequest({ action: 'type', text: 'x'.repeat(pc.MAX_TYPE_CHARS + 1) }), /at most/);
});

test('mouse and keyboard ask once, then that Bot may use them for 30 minutes; the camera asks every time', async () => {
  const { grantScreenControl } = await import('../src/agent/pc-control.js');
  const h = await fakeHost(erin, { pc: true, caps: ['pc', pc.PC_SCREEN_CAP] });
  const p = await policyFor(erin.id, 'pc_control', { action: 'click', x: 1, y: 1 }, 'bot_a');
  assert.equal(p.decision, 'ask');
  assert.equal(p.key, pc.PC_SCREEN_KEY);
  assert.equal((await policyFor(erin.id, 'pc_control', { action: 'type', text: 'x' }, 'bot_a')).key, pc.PC_SCREEN_KEY, 'one key for all screen actions');
  grantScreenControl('bot_a');
  for (const action of ['click', 'move', 'drag', 'scroll', 'type', 'key']) {
    assert.equal((await policyFor(erin.id, 'pc_control', { action }, 'bot_a')).decision, 'allow', action);
  }
  assert.equal((await policyFor(erin.id, 'pc_control', { action: 'click' }, 'bot_b')).decision, 'ask', 'the grant is for one Bot');
  grantScreenControl('bot_c', Date.now() - pc.SCREEN_GRANT_MS - 1);
  assert.equal((await policyFor(erin.id, 'pc_control', { action: 'click' }, 'bot_c')).decision, 'ask', 'grants run out');
  await db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES (?,?,'always_allow')").run(erin.id, pc.PC_SCREEN_KEY);
  assert.equal((await policyFor(erin.id, 'pc_control', { action: 'click' }, 'bot_b')).decision, 'ask', 'no standing rule for mouse and keyboard');
  assert.equal((await policyFor(erin.id, 'pc_control', { action: 'click' })).decision, 'ask', 'turns nobody sent always ask');
  await db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES (?,?,'always_allow')").run(erin.id, pc.PC_CAMERA_KEY);
  assert.equal((await policyFor(erin.id, 'pc_control', { action: 'camera' }, 'bot_a')).decision, 'ask', 'the camera always asks');
  assert.equal((await policyFor(erin.id, 'pc_control', { action: 'devices' }, 'bot_a')).decision, 'allow');
  await h.close();
});

test('a click returns the fresh screenshot, and an old desktop app is told to update', async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const old = await fakeHost(carol, { pc: true, caps: ['pc'] });
  assert.match(parse(await runPcControl({ action: 'click', x: 1, y: 1 }, ctx(carol.id))).error, /0\.2\.9/);
  assert.equal(old.pcs.length, 0);
  await old.close();
  const h = await fakeHost(carol, { pc: true, caps: ['pc', pc.PC_SCREEN_CAP] }, () => ({ ok: true, value: { did: 'Clicked at (5, 6).', image: { $b64: jpeg.toString('base64') }, width: 1600, height: 900 } }));
  const r = await runPcControl({ action: 'click', x: 5, y: 6 }, ctx(carol.id));
  assert.ok(Array.isArray(r.output));
  const [caption, image] = r.output as any[];
  assert.match(caption.text, /^Clicked at \(5, 6\)\. The screen of the PC \(Home PC\) now, 1600x900px/);
  assert.equal(image.image_url, `data:image/jpeg;base64,${jpeg.toString('base64')}`);
  assert.deepEqual(h.pcs, [{ action: 'click', x: 5, y: 6, button: 'left', double: false }]);
  await h.close();
});

test('the desktop app accepts the request the server checked, and nothing looser', () => {
  for (const raw of [{ action: 'key', keys: 'ctrl+shift+t' }, { action: 'drag', x: 1, y: 2, to_x: 30, to_y: 40 }, { action: 'scroll', x: 5, y: 5, direction: 'up', amount: 4 }, { action: 'click', x: 3, y: 4, button: 'right', double: true }]) {
    const once = pc.checkPcRequest(raw);
    assert.deepEqual(pc.checkPcRequest(JSON.parse(JSON.stringify(once))), once, raw.action);
  }
  assert.throws(() => pc.checkPcRequest({ action: 'key', vks: [0x11, 0x07] }), /aren’t allowed/);
  assert.throws(() => pc.checkPcRequest({ action: 'key', vks: [] }), /aren’t allowed/);
  assert.throws(() => pc.checkPcRequest({ action: 'key', vks: [0x41, 0x41, 0x41, 0x41, 0x41, 0x41] }), /aren’t allowed/);
  assert.throws(() => pc.checkPcRequest({ action: 'key', vks: ['0x41'] }), /aren’t allowed/);
});

test('typing a saved key on the PC asks every time, even during a grant', async () => {
  const { grantScreenControl } = await import('../src/agent/pc-control.js');
  const vault = await import('../src/vault.js');
  const h = await fakeHost(erin, { pc: true, caps: ['pc', pc.PC_SCREEN_CAP] });
  await vault.saveSecret(erin.id, { botId: null, name: 'MAIL_PASSWORD', value: 'hunter2-sentinel' });
  grantScreenControl('bot_s');
  assert.equal((await policyFor(erin.id, 'pc_control', { action: 'type', text: 'hello' }, 'bot_s')).decision, 'allow');
  const p = await policyFor(erin.id, 'pc_control', { action: 'type', text: 'pw: $MAIL_PASSWORD' }, 'bot_s');
  assert.equal(p.decision, 'ask');
  assert.equal(p.title, 'PC: type your saved key MAIL_PASSWORD on Home PC');
  assert.ok(!p.title.includes('hunter2'), 'the card never shows the value');
  await h.close();
});

test('a turn the user started from the desktop shortcut uses the screen without asking; saved keys, camera and power still ask', async () => {
  const vault = await import('../src/vault.js');
  const h = await fakeHost(dave, { pc: true, caps: ['pc', pc.PC_SCREEN_CAP, pc.PC_SUMMON_CAP] });
  await vault.saveSecret(dave.id, { botId: null, name: 'BANK_PIN', value: 'pin-sentinel' });
  const ask = async (args: any, summoned: boolean) => (await policyFor(dave.id, 'pc_control', args, 'bot_sum', { summoned })).decision;
  for (const args of [{ action: 'click', x: 1, y: 1 }, { action: 'type', text: 'hi' }, { action: 'click_text', text: 'Save' }, { action: 'click_control', id: 3 }, { action: 'fill', field: 'Name', text: 'Ada' }]) {
    assert.equal(await ask(args, true), 'allow', `summoned ${args.action}`);
    assert.equal(await ask(args, false), 'ask', `not summoned ${args.action}`);
  }
  assert.equal(await ask({ action: 'type', text: '$BANK_PIN' }, true), 'ask', 'typing a saved key asks even when summoned');
  assert.equal(await ask({ action: 'fill', field: 'PIN', text: '$BANK_PIN' }, true), 'ask', 'filling a saved key asks even when summoned');
  assert.equal(await ask({ action: 'camera' }, true), 'ask');
  assert.equal(await ask({ action: 'lock' }, true), 'ask');
  for (const action of ['read_window', 'show', 'clear']) assert.equal(await ask({ action, marks: [{ kind: 'point', x: 1, y: 1 }] }, false), 'allow', `${action} only looks or points`);
  await h.close();
});

test('window actions and pointing are checked before they leave the server', () => {
  assert.deepEqual(pc.checkPcRequest({ action: 'click_text', text: ' Save ', near: 'File' }), { action: 'click_text', text: 'Save', near: 'File' });
  assert.deepEqual(pc.checkPcRequest({ action: 'click_control', id: 12 }), { action: 'click_control', id: 12 });
  assert.throws(() => pc.checkPcRequest({ action: 'click_control', id: 0 }), pc.PcError);
  assert.throws(() => pc.checkPcRequest({ action: 'click_text', text: '' }), pc.PcError);
  assert.throws(() => pc.checkPcRequest({ action: 'fill', text: 'x' }), pc.PcError, 'fill needs a field');
  assert.throws(() => pc.checkPcRequest({ action: 'fill', field: 'Bio', text: 'x'.repeat(pc.MAX_TYPE_CHARS + 1) }), /at most/);
  const shown = pc.checkPcRequest({ action: 'show', marks: [{ kind: 'ring', text: 'Send', label: 'here' }, { kind: 'point', x: 5, y: 6 }], say: 'Click Send' });
  assert.equal(shown.marks?.length, 2);
  assert.equal(shown.seconds, 15);
  assert.throws(() => pc.checkPcRequest({ action: 'show', marks: [] }), pc.PcError);
  assert.throws(() => pc.checkPcRequest({ action: 'show', marks: Array.from({ length: pc.MAX_MARKS + 1 }, () => ({ kind: 'point', x: 1, y: 1 })) }), pc.PcError);
  assert.throws(() => pc.checkPcRequest({ action: 'show', marks: [{ kind: 'scribble', x: 1, y: 1 }] }), pc.PcError);
  assert.throws(() => pc.checkPcRequest({ action: 'show', marks: [{ kind: 'frame', x: 1, y: 1 }] }), pc.PcError, 'a frame needs a size');
  for (const raw of [{ action: 'click_text', text: 'OK' }, { action: 'fill', field: 'Name', text: 'Ada' }, { action: 'show', marks: [{ kind: 'underline', x: 1, y: 2, w: 30, h: 4 }] }]) {
    const once = pc.checkPcRequest(raw);
    assert.deepEqual(pc.checkPcRequest(JSON.parse(JSON.stringify(once))), once, `desktop re-check: ${raw.action}`);
  }
});

test('reading windows and pointing need desktop app 0.3.0', async () => {
  const old = await fakeHost(carol, { pc: true, caps: ['pc', pc.PC_SCREEN_CAP] });
  assert.match(parse(await runPcControl({ action: 'read_window' }, ctx(carol.id))).error, /0\.3\.0/);
  assert.equal(old.pcs.length, 0);
  await old.close();
  const h = await fakeHost(carol, { pc: true, caps: ['pc', pc.PC_SCREEN_CAP, pc.PC_SUMMON_CAP] }, () => ({ ok: true, value: { app: 'Notepad', controls: [{ id: 1, role: 'button', label: 'Save' }] } }));
  const r = parse(await runPcControl({ action: 'read_window' }, ctx(carol.id)));
  assert.equal(r.ok, true);
  assert.equal(r.controls[0].label, 'Save');
  await h.close();
});
