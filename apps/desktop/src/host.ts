import net from 'node:net';
import os from 'node:os';
import WebSocket from 'ws';
import { boxNameFor, DOCKER_PREFIX, DockerError, makeDocker, type DockerBackend } from '../../../server/src/box/docker-core';
import { PC_SCREEN_CAP, PC_SUMMON_CAP, checkPcRequest, type PcRequest } from '../../../server/src/box/pc-core';

/**
 * Computer Host: runs the user's Bot computers in Docker on this PC for a Crewbot server in the cloud.
 * Connects out to <server>/api/host/connect with the signed-in session; the protocol is described in
 * server/src/box/host.ts. Only the calls in METHODS run, and only on this user's own computer.
 * The same connection carries PC control (pc.ts) when the user turned on "Let Bots use this PC"; an app that only
 * does PC control tells the server it isn't hosting, so it gets no Docker calls.
 */

export type HostState =
  | { kind: 'off' }
  | { kind: 'signed-out' }
  | { kind: 'connecting' }
  | { kind: 'online'; docker: DockerStatus }
  | { kind: 'replaced' }
  | { kind: 'error'; message: string };

interface DockerStatus { ok: boolean; version?: string; error?: string; image: boolean }
interface WelcomeDocker { image: string; resolution: string; ramGb: number; cpu: number }

export interface HostOptions {
  serverUrl: () => string;
  /** The session cookie for the server, or null when signed out. */
  sessionCookie: () => Promise<string | null>;
  /** Folder with the desktop image's Dockerfile (shipped with the app). */
  buildDir: string;
  version: string;
  onState: (s: HostState) => void;
  /** "Run Bot computers on this PC" is on. */
  hosting: () => boolean;
  /** "Let Bots use this PC" is on. */
  pcEnabled: () => boolean;
  /** Run one PC action (already checked again here). */
  runPc: (req: PcRequest) => Promise<unknown>;
}

/** Keep in step with HOST_METHODS in server/src/box/host.ts. */
const METHODS = new Set([
  'createComputer', 'getComputer', 'start', 'resume', 'suspend', 'vncPassword',
  'listScreens', 'createScreen', 'getScreen', 'deleteScreen',
  'screenshot', 'click', 'move', 'drag', 'type', 'key', 'scroll', 'bash', 'writeFile', 'fileExists',
]);

const pack = (v: unknown): unknown => {
  if (Buffer.isBuffer(v)) return { $b64: v.toString('base64') };
  if (Array.isArray(v)) return v.map(pack);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, pack(x)]));
  return v;
};
const unpack = (v: any): any => {
  if (v && typeof v === 'object' && !Array.isArray(v) && typeof v.$b64 === 'string' && Object.keys(v).length === 1) return Buffer.from(v.$b64, 'base64');
  if (Array.isArray(v)) return v.map(unpack);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unpack(x)]));
  return v;
};

const DEFAULTS: WelcomeDocker = { image: 'teammates-desktop:5', resolution: '1280x800x24', ramGb: 8, cpu: 2 };

/** The server says how to build computers; anything outside these limits falls back to the defaults. */
function safeDocker(d: any): WelcomeDocker {
  const num = (v: unknown, lo: number, hi: number, dflt: number) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : dflt);
  return {
    image: typeof d?.image === 'string' && /^teammates-desktop:[A-Za-z0-9._-]{1,40}$/.test(d.image) ? d.image : DEFAULTS.image,
    resolution: typeof d?.resolution === 'string' && /^\d{3,4}x\d{3,4}x(16|24|32)$/.test(d.resolution) ? d.resolution : DEFAULTS.resolution,
    ramGb: num(d?.ramGb, 1, 64, DEFAULTS.ramGb),
    cpu: num(d?.cpu, 0.5, 32, DEFAULTS.cpu),
  };
}

export function startComputerHost(opts: HostOptions) {
  let ws: WebSocket | null = null;
  let enabled = false;
  let userId: string | null = null;
  let backend: DockerBackend = make(DEFAULTS);
  let backendKey = JSON.stringify(DEFAULTS);
  let lastStatus = '';
  let retryMs = 2000;
  let retryTimer: NodeJS.Timeout | null = null;
  let statusTimer: NodeJS.Timeout | null = null;
  let upgraded = false;
  let state: HostState = { kind: 'off' };
  let forceNext = false;

  function make(d: WelcomeDocker) {
    return makeDocker({ image: d.image, buildDir: () => opts.buildDir, resolution: d.resolution, ramGb: d.ramGb, cpu: d.cpu });
  }
  const setState = (s: HostState) => { state = s; opts.onState(s); };
  const wsBase = () => opts.serverUrl().replace(/^http/, 'ws');

  function schedule(ms = retryMs) {
    if (!enabled || retryTimer) return;
    retryTimer = setTimeout(() => { retryTimer = null; void connect(); }, ms);
    retryMs = Math.min(retryMs * 2, 60_000);
  }

  async function connect() {
    if (!enabled || ws) return;
    const cookie = await opts.sessionCookie();
    if (!cookie) { setState({ kind: 'signed-out' }); return schedule(15_000); }
    setState({ kind: 'connecting' });
    const docker = await backend.dockerStatus().catch((e) => ({ ok: false, image: false, error: String(e?.message ?? e) }));
    const sock = new WebSocket(`${wsBase()}/api/host/connect`, { headers: { Cookie: cookie }, maxPayload: 200 * 1024 * 1024, handshakeTimeout: 15_000 });
    ws = sock;
    const force = forceNext;
    forceNext = false;
    sock.on('open', () => sock.send(JSON.stringify({ t: 'hello', device: os.hostname(), version: opts.version, docker, force, hosting: opts.hosting(), caps: ['pc', PC_SCREEN_CAP, PC_SUMMON_CAP], pc: opts.pcEnabled() })));
    sock.on('message', (data, isBinary) => { if (!isBinary) void onMessage(sock, data.toString()); });
    sock.on('unexpected-response', (_req, res) => {
      if (res.statusCode === 401) setState({ kind: 'signed-out' });
      else setState({ kind: 'error', message: `Server answered ${res.statusCode}` });
      sock.terminate();
    });
    sock.on('close', (code) => {
      if (ws === sock) ws = null;
      if (statusTimer) { clearInterval(statusTimer); statusTimer = null; }
      // Another PC took over, or one with Docker is already hosting: don't fight it (the tray offers to take over).
      if (code === 4000 || code === 4009) { setState({ kind: 'replaced' }); return; }
      if (state.kind === 'online' || state.kind === 'connecting') setState({ kind: 'connecting' });
      schedule();
    });
    sock.on('error', () => { /* close follows */ });
  }

  async function sendStatus(force = false) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const docker = await backend.dockerStatus().catch((e) => ({ ok: false, image: false, error: String(e?.message ?? e) }));
    const key = JSON.stringify(docker);
    if (force || key !== lastStatus) { lastStatus = key; ws.send(JSON.stringify({ t: 'status', docker })); }
    setState({ kind: 'online', docker });
  }

  async function onMessage(sock: WebSocket, text: string) {
    let m: any;
    try { m = JSON.parse(text); } catch { return; }
    if (m.t === 'welcome') {
      userId = String(m.userId);
      retryMs = 2000;
      const d = safeDocker(m.docker);
      if (JSON.stringify(d) !== backendKey) { backend = make(d); backendKey = JSON.stringify(d); }
      await sendStatus(true);
      statusTimer = setInterval(() => void sendStatus(), 60_000);
      if (!upgraded && opts.hosting()) { upgraded = true; backend.upgradeStaleBoxes().catch(() => {}); }
      return;
    }
    if (!userId) return;
    const ownId = DOCKER_PREFIX + boxNameFor(userId);
    if (m.t === 'call') {
      const reply = (r: object) => { if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ t: 'result', id: m.id, ...r })); };
      try {
        const method = String(m.method);
        const args = unpack(Array.isArray(m.args) ? m.args : []);
        if (!METHODS.has(method)) throw new DockerError(400, `Not allowed: ${method}`);
        if (!opts.hosting()) throw new DockerError(503, 'This PC doesn’t run Bot computers (turned off in the tray menu)');
        let value: unknown;
        if (method === 'createComputer') value = await backend.dockerBox.createComputer(userId);
        else {
          if (args[0] !== ownId) throw new DockerError(403, 'That computer doesn’t belong to this account');
          value = await (backend.dockerBox as any)[method](...args);
        }
        reply({ ok: true, value: pack(value) });
        if (method === 'createComputer' || method === 'start') void sendStatus();
      } catch (e: any) {
        reply({ ok: false, status: e?.status ?? 500, error: String(e?.message ?? e).slice(0, 500) });
      }
      return;
    }
    if (m.t === 'pc') {
      const reply = (r: object) => { if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ t: 'result', id: m.id, ...r })); };
      try {
        if (!opts.pcEnabled()) throw new DockerError(403, 'PC control is off on this PC. Turn on “Let Bots use this PC” in the Crewbot tray menu.');
        const raw = unpack(m.req ?? {});
        const file = raw?.file && Buffer.isBuffer(raw.file.data) ? { name: String(raw.file.name ?? ''), data: raw.file.data as Buffer } : undefined;
        const value = await opts.runPc(checkPcRequest(raw, file));
        reply({ ok: true, value: pack(value) });
      } catch (e: any) {
        reply({ ok: false, status: e?.status ?? 400, error: String(e?.message ?? e).slice(0, 500) });
      }
      return;
    }
    if (m.t === 'stream') {
      const fail = (status: number, error: string) => { if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ t: 'stream-failed', token: m.token, status, error })); };
      if (typeof m.token !== 'string' || !/^[A-Za-z0-9_-]{20,}$/.test(m.token)) return;
      if (m.computerId !== ownId) return fail(403, 'That computer doesn’t belong to this account');
      try {
        if (m.kind === 'vnc') await streamVnc(m.token, ownId, String(m.screen ?? 'default'));
        else if (m.kind === 'file') await streamFile(m.token, ownId, String(m.path ?? ''));
        else fail(400, 'Unknown stream');
      } catch (e: any) {
        fail(e?.status ?? 502, String(e?.message ?? e).slice(0, 300));
      }
    }
  }

  async function openStreamSocket(token: string): Promise<WebSocket> {
    const cookie = await opts.sessionCookie();
    if (!cookie) throw new DockerError(401, 'Signed out');
    const s = new WebSocket(`${wsBase()}/api/host/stream/${token}`, { headers: { Cookie: cookie }, maxPayload: 16 * 1024 * 1024 });
    await new Promise<void>((res, rej) => { s.once('open', () => res()); s.once('error', rej); s.once('unexpected-response', (_q, r) => rej(new Error(`stream refused (${r.statusCode})`))); });
    return s;
  }

  async function streamVnc(token: string, id: string, screen: string) {
    if (!/^(default|screen-\d{3})$/.test(screen)) throw new DockerError(400, 'Unknown screen');
    const port = await backend.dockerBox.vncPort(id, screen);
    const tcp = net.connect({ host: '127.0.0.1', port });
    await new Promise<void>((res, rej) => { tcp.once('connect', () => res()); tcp.once('error', rej); });
    let s: WebSocket;
    try { s = await openStreamSocket(token); } catch (e) { tcp.destroy(); throw e; }
    tcp.on('data', (b) => { if (s.readyState === WebSocket.OPEN) s.send(b); });
    s.on('message', (d: Buffer) => tcp.write(Buffer.from(d)));
    tcp.on('close', () => s.close(1000));
    tcp.on('error', () => s.close(1011, 'vnc error'));
    s.on('close', () => tcp.destroy());
    s.on('error', () => tcp.destroy());
  }

  async function streamFile(token: string, id: string, filePath: string) {
    if (!filePath.startsWith('/') || filePath.includes('\0')) throw new DockerError(400, 'Bad path');
    if (!(await backend.dockerBox.fileExists(id, filePath))) throw new DockerError(404, 'File not found');
    const s = await openStreamSocket(token);
    const proc = backend.catFile(id, filePath);
    proc.stdout.on('data', (b: Buffer) => {
      if (s.readyState !== WebSocket.OPEN) return;
      s.send(b);
      // Back-pressure: let the socket drain before reading more.
      if (s.bufferedAmount > 8 * 1024 * 1024) {
        proc.stdout.pause();
        const t = setInterval(() => { if (s.readyState !== WebSocket.OPEN || s.bufferedAmount < 1024 * 1024) { clearInterval(t); proc.stdout.resume(); } }, 50);
      }
    });
    proc.on('close', (code) => s.close(code === 0 ? 1000 : 1011, code === 0 ? '' : 'read failed'));
    s.on('close', () => { if (proc.exitCode === null) proc.kill(); });
  }

  return {
    setEnabled(on: boolean) {
      if (on === enabled) return;
      enabled = on;
      if (on) { retryMs = 2000; void connect(); }
      else {
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        ws?.close(1000); ws = null;
        setState({ kind: 'off' });
      }
    },
    /** Reconnect now (after sign-in or sign-out, a new server address, or "take over hosting" with force). */
    reconnect(force = false) {
      forceNext = force;
      if (!enabled) return;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      retryMs = 2000;
      if (statusTimer) { clearInterval(statusTimer); statusTimer = null; }
      if (ws) { const old = ws; ws = null; old.removeAllListeners('close'); old.close(1000); }
      void connect();
    },
    state: () => state,
  };
}
