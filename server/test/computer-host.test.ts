import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';

/**
 * Computer Host: a desktop app connects over WebSocket and runs the user's Docker computer calls.
 * These tests use a fake desktop app; no Docker is needed.
 */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-host-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.DATABASE_URL = 'memory://';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.TEAMMATES_NO_SCHEDULER = '1';
process.env.LOCAL_DOCKER = '0'; // the server has no Docker of its own here, like on Railway

const { db, now } = await import('../src/db.js');
const { newSessionToken, SESSION_COOKIE } = await import('../src/lib/auth.js');
const host = await import('../src/box/host.js');
const { DockerError } = await import('../src/box/docker.js');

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
const alice = await user('alice@example.test');
const bob = await user('bob@example.test');
await db.prepare("INSERT INTO computers(user_id,status,updated_at,orgo_id,backend) VALUES (?, 'running', ?, ?, 'docker')").run(bob.id, now(), bob.boxId);

/** A fake desktop app. `answer` decides each call's result; calls and stream requests are recorded. */
async function fakeHost(u: { cookie: string }, answer: (m: any) => any = () => ({ ok: true, value: null }), hello: Record<string, unknown> = {}) {
  const ws = new WebSocket(`${base}/api/host/connect`, { headers: { Cookie: u.cookie } });
  const calls: any[] = [];
  const streams: any[] = [];
  let welcome: any;
  const closed = new Promise<number>((r) => ws.once('close', (code) => r(code)));
  ws.on('message', async (d) => {
    const m = JSON.parse(d.toString());
    if (m.t === 'welcome') welcome = m;
    if (m.t === 'call') {
      calls.push(m);
      const r = await answer(m);
      if (r !== undefined) ws.send(JSON.stringify({ t: 'result', id: m.id, ...r }));
    }
    if (m.t === 'stream') streams.push(m);
  });
  await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
  ws.send(JSON.stringify({ t: 'hello', device: 'Test PC', version: '0.1.0', docker: { ok: true, version: '27.0', image: true }, ...hello }));
  for (let i = 0; i < 50 && !welcome; i++) await new Promise((r) => setTimeout(r, 20));
  return { ws, calls, streams, welcome, closed };
}

const refusedWith = (url: string, headers: Record<string, string>) => new Promise<number>((res) => {
  const ws = new WebSocket(url, { headers });
  ws.on('unexpected-response', (_q, r) => { res(r.statusCode ?? 0); ws.terminate(); });
  ws.on('open', () => { res(101); ws.close(); });
  ws.on('error', () => {});
});

test('the host socket needs a session and refuses other sites', async () => {
  assert.equal(await refusedWith(`${base}/api/host/connect`, {}), 401);
  assert.equal(await refusedWith(`${base}/api/host/connect`, { Cookie: alice.cookie, Origin: 'https://evil.example' }), 403);
});

test('a connected desktop app runs the user’s Docker calls; Buffers survive the trip', async () => {
  const a = await fakeHost(alice, (m) => {
    if (m.method === 'createComputer') return { ok: true, value: { id: alice.boxId, status: 'running', name: 'x' } };
    if (m.method === 'bash') return { ok: true, value: { success: true, output: 'hi', exit_code: 0 } };
    if (m.method === 'writeFile') return { ok: true, value: { bytes: Buffer.from(m.args[2].$b64, 'base64').length } };
    if (m.method === 'getScreen') return { ok: false, status: 404, error: 'screen x isn’t running' };
    return { ok: true, value: null };
  });
  assert.equal(a.welcome.userId, alice.id);
  assert.equal(a.welcome.docker.image, 'teammates-desktop:5');
  const st = await host.computerStatusFor(alice.id);
  assert.deepEqual([st.ok, st.via, st.device], [true, 'desktop', 'Test PC']);

  const c = await host.computerBox.createComputer(alice.id);
  assert.equal(c.id, alice.boxId);
  assert.deepEqual(a.calls[0].args, [alice.id]);
  const r = await host.computerBox.bash(alice.boxId, 'default', 'echo hi', 30);
  assert.equal(r.output, 'hi');
  assert.deepEqual(a.calls[1].args, [alice.boxId, 'default', 'echo hi', 30]);

  const bytes = Buffer.from([0, 1, 2, 250, 255]);
  const w = await host.computerBox.writeFile(alice.boxId, '/root/x.bin', bytes);
  assert.equal(w.bytes, 5);
  assert.deepEqual(Buffer.from(a.calls[2].args[2].$b64, 'base64'), bytes);

  // Errors keep their status, so "not found" handling works as with the server's own Docker.
  await assert.rejects(host.computerBox.getScreen(alice.boxId, 'screen-100'), (e: any) => e instanceof DockerError && e.status === 404);
  a.ws.close();
  await a.closed;
});

test('one user’s calls never reach another user’s desktop app', async () => {
  const b = await fakeHost(bob, () => ({ ok: true, value: { success: true, output: 'bob', exit_code: 0 } }));
  // Alice's desktop app is offline: her computer fails fast instead of going to Bob's.
  await assert.rejects(host.computerBox.bash(alice.boxId, 'default', 'echo', 30), (e: any) => e.status === 503 && /offline/.test(e.message));
  await assert.rejects(host.computerBox.createComputer(alice.id), (e: any) => e.status === 503);
  assert.equal(b.calls.length, 0);
  // Bob's computer (from the computers table) goes to Bob's app.
  assert.equal((await host.computerBox.bash(bob.boxId, 'default', 'echo', 30)).output, 'bob');
  assert.equal(b.calls.length, 1);
  assert.equal((await host.computerStatusFor(alice.id)).ok, false);
  b.ws.close();
  await b.closed;
});

test('pending calls fail as soon as the desktop app disconnects; a newer app takes over', async () => {
  const first = await fakeHost(alice, () => undefined); // never answers
  const t0 = Date.now();
  const p = host.computerBox.bash(alice.boxId, 'default', 'sleep 100', 100);
  const failed = assert.rejects(p, (e: any) => e.status === 503); // attach now: it fails while the second app connects
  await new Promise((r) => setTimeout(r, 50));
  const second = await fakeHost(alice, () => ({ ok: true, value: { success: true, output: 'second', exit_code: 0 } }));
  await failed;
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(await first.closed, 4000);
  assert.equal((await host.computerBox.bash(alice.boxId, 'default', 'echo', 30)).output, 'second');
  const q = host.computerBox.bash(alice.boxId, 'default', 'echo', 30);
  second.ws.terminate();
  await q.catch(() => {}); // answered or failed, but never left hanging
  await second.closed;
});

test('screen and file streams go over a second socket that only the owner can open', async () => {
  const a = await fakeHost(alice, (m) => (m.method === 'fileExists' ? { ok: true, value: true } : { ok: true, value: null }));
  // VNC: the fake app echoes bytes back.
  const vnc = host.openVnc(alice.id, alice.boxId, 'default');
  for (let i = 0; i < 50 && !a.streams.length; i++) await new Promise((r) => setTimeout(r, 20));
  const req = a.streams[0];
  assert.deepEqual([req.kind, req.computerId, req.screen], ['vnc', alice.boxId, 'default']);
  // Bob can't take Alice's stream.
  assert.equal(await refusedWith(`${base}/api/host/stream/${req.token}`, { Cookie: bob.cookie }), 404);
  const s = new WebSocket(`${base}/api/host/stream/${req.token}`, { headers: { Cookie: alice.cookie } });
  s.on('message', (d) => s.send(d));
  const pipe = await vnc;
  const got = new Promise<Buffer>((r) => pipe.onData(r));
  pipe.send(Buffer.from('RFB 003.008\n'));
  assert.equal((await got).toString(), 'RFB 003.008\n');
  pipe.close();

  // Download: a one-time link, streamed from the app.
  const { url } = await host.computerBox.exportFile(alice.boxId, '/root/teammates/report.txt');
  const token = url.split('/')[3];
  const d = host.takeDownload(token)!;
  assert.equal(host.takeDownload(token), null);
  const filePipe = host.openFile(alice.id, d);
  for (let i = 0; i < 50 && a.streams.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
  const fr = a.streams[1];
  assert.deepEqual([fr.kind, fr.path], ['file', '/root/teammates/report.txt']);
  const fs2 = new WebSocket(`${base}/api/host/stream/${fr.token}`, { headers: { Cookie: alice.cookie } });
  fs2.on('open', () => { fs2.send(Buffer.from('hello ')); fs2.send(Buffer.from('file')); fs2.close(1000); });
  const fp = await filePipe;
  const chunks: Buffer[] = [];
  fp.onData((b) => chunks.push(b));
  await new Promise<void>((res, rej) => fp.onEnd((e) => (e ? rej(e) : res())));
  assert.equal(Buffer.concat(chunks).toString(), 'hello file');
  // Bob can't open Alice's download.
  await assert.rejects(host.openFile(bob.id, d), (e: any) => e.status === 404);
  a.ws.close();
  await a.closed;
});

test('a desktop app without Docker doesn’t push out one that has it, unless asked to', async () => {
  const good = await fakeHost(alice, () => ({ ok: true, value: { success: true, output: 'good', exit_code: 0 } }));
  // Another PC (the same PC reconnecting always replaces its own old connection).
  const noDocker = await fakeHost(alice, undefined, { device: 'Laptop', docker: { ok: false, image: false, error: 'Docker isn’t running' } });
  assert.equal(await noDocker.closed, 4009);
  assert.equal((await host.computerBox.bash(alice.boxId, 'default', 'echo', 30)).output, 'good');
  const forced = await fakeHost(alice, undefined, { docker: { ok: false, image: false }, force: true });
  assert.equal(await good.closed, 4000);
  assert.equal((await host.computerStatusFor(alice.id)).ok, false);
  forced.ws.close();
  await forced.closed;
});
