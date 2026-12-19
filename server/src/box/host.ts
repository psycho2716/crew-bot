import crypto from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import net from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { db } from '../db.js';
import { env } from '../env.js';
import { userFromCookieHeader } from '../lib/auth.js';
import { DOCKER_IMAGE, DockerError, catFile, dockerBox, dockerStatus } from './docker.js';

/**
 * Computer Host: local Docker computers on the user's own PC, run by the Crewbot desktop app.
 *
 * When the server runs in the cloud (Railway) it has no Docker. The desktop app connects out to
 * /api/host/connect with the user's session cookie and runs the same Docker code (docker-core.ts)
 * on the PC. Calls for a "docker:" computer go to its owner's connected desktop app first, then to
 * the server's own Docker (a self-hosted server), and otherwise fail with "your desktop app is offline".
 *
 * Protocol (JSON text frames on the control socket):
 *   host → server  {t:'hello', device, version, docker, force?, hosting?, caps?, pc?}  first message;
 *                  docker = {ok, version?, error?, image}. hosting: the app runs Bot computers (missing = true, for
 *                  older apps). caps: what the app understands (['pc'] from 0.2.8). pc: "Let Bots use this PC" is on.
 *                  A newer app takes over from an older one, except that an app without Docker (or not hosting)
 *                  doesn't push out one that hosts with Docker unless force is set (closed with 4009).
 *   server → host  {t:'welcome', userId, docker:{image, resolution, ramGb, cpu}}   how to build computers
 *   host → server  {t:'status', docker}                      when Docker starts or stops
 *   server → host  {t:'call', id, method, args}               one Docker call (allow-listed on the host)
 *   host → server  {t:'result', id, ok, value?, status?, error?}
 *   server → host  {t:'stream', token, kind:'vnc'|'file', computerId, screen?, path?}
 *   host → server  {t:'stream-failed', token, status?, error}
 *   server → host  {t:'pc', id, req}                         one PC action (pc-core.ts), answered with {t:'result'}
 * Buffers travel as {$b64: '...'}. For a stream the host opens a second WebSocket to
 * /api/host/stream/<token> and pipes raw bytes (a VNC connection, or a file's contents), so screen
 * traffic never delays calls.
 */

export interface HostDockerStatus { ok: boolean; version?: string; error?: string; image: boolean }
export interface ComputerStatus extends HostDockerStatus { via: 'desktop' | 'server'; device?: string }

interface Pending { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
interface Host {
  ws: WebSocket;
  userId: string;
  device: string;
  version: string;
  docker: HostDockerStatus;
  /** Runs Bot computers. An app connected only for PC control gets no Docker calls. */
  hosting: boolean;
  caps: string[];
  /** The user turned on "Let Bots use this PC" in this app's tray menu. */
  pc: boolean;
  pending: Map<number, Pending>;
  nextId: number;
}

const hosts = new Map<string, Host>();
const OFFLINE = 'Your desktop app is offline. Open Crewbot on the PC that runs your Bots’ computers.';

// ---------- Buffers over JSON ----------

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

// ---------- which Docker runs a computer ----------

/** The server's own Docker is used unless LOCAL_DOCKER=0 (set it on a cloud server to skip the probe). */
async function serverDockerOk(): Promise<boolean> {
  if (process.env.LOCAL_DOCKER === '0') return false;
  return (await dockerStatus()).ok;
}

const owners = new Map<string, string>();
/** The user who owns a computer, from the computers table (cached). */
async function ownerOf(computerId: string): Promise<string | null> {
  const hit = owners.get(computerId);
  if (hit) return hit;
  const r = await db.prepare('SELECT user_id FROM computers WHERE orgo_id=? OR local_id=? LIMIT 1').get(computerId, computerId) as any;
  if (r?.user_id) owners.set(computerId, r.user_id);
  return r?.user_id ?? null;
}

export const hostFor = (userId: string) => hosts.get(userId) ?? null;
/** The connected desktop app, only if it runs Bot computers. */
const hostingFor = (userId: string) => { const h = hosts.get(userId); return h?.hosting ? h : null; };

/** Where this user's local computers run right now, for Settings and for switching to Local Docker. */
export async function computerStatusFor(userId: string): Promise<ComputerStatus> {
  const h = hostingFor(userId);
  if (h) return { ...h.docker, via: 'desktop', device: h.device };
  if (process.env.LOCAL_DOCKER !== '0') {
    const d = await dockerStatus();
    if (d.ok) return { ...d, via: 'server' };
  }
  return { ok: false, image: false, via: 'desktop', error: 'Open the Crewbot desktop app on your PC (with Docker Desktop running) to run Bot computers there.' };
}

function send(h: Host, msg: Record<string, unknown>, what: string, timeoutMs: number): Promise<any> {
  if (h.ws.readyState !== WebSocket.OPEN) return Promise.reject(new DockerError(503, OFFLINE));
  const id = ++h.nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { h.pending.delete(id); reject(new DockerError(504, `The desktop app didn’t answer ${what} in time`)); }, timeoutMs);
    h.pending.set(id, { resolve, reject, timer });
    h.ws.send(JSON.stringify({ ...msg, id }));
  });
}

const call = (h: Host, method: string, args: unknown[], timeoutMs: number) => send(h, { t: 'call', method, args: pack(args) }, method, timeoutMs);

/** Why PC control isn't available for this user right now, or null when it is. */
export function pcUnavailable(userId: string): string | null {
  const h = hosts.get(userId);
  if (!h) return 'The Crewbot desktop app isn’t running on your PC. Open it (and sign in) so Bots can use the PC.';
  if (!h.caps.includes('pc')) return 'Your Crewbot desktop app is too old for PC control. Update it from the tray menu (Check for updates).';
  if (!h.pc) return `PC control is off on ${h.device}. Turn on “Let Bots use this PC” in the Crewbot tray menu.`;
  return null;
}

/** The user's connected desktop app says it can do `cap` (newer actions are listed as capabilities). */
export function pcHasCap(userId: string, cap: string): boolean {
  return !!hosts.get(userId)?.caps.includes(cap);
}

/** Run one PC action (already checked with checkPcRequest) on the user's connected desktop app. */
export function callPc(userId: string, req: unknown, timeoutMs = 90_000): Promise<{ device: string; value: any }> {
  const why = pcUnavailable(userId);
  if (why) return Promise.reject(new DockerError(503, why));
  const h = hosts.get(userId)!;
  return send(h, { t: 'pc', req: pack(req) }, 'the PC action', timeoutMs).then((value) => ({ device: h.device, value }));
}

function timeoutFor(method: string, args: unknown[]): number {
  switch (method) {
    case 'createComputer': return 35 * 60_000; // the first start builds the image
    case 'start': case 'resume': return 10 * 60_000;
    case 'bash': return ((Number(args[3]) || 120) + 30) * 1000;
    case 'writeFile': case 'type': return 6 * 60_000;
    case 'screenshot': return 60_000;
    default: return 2 * 60_000;
  }
}

/** The Docker calls a desktop app may be asked to run (keep in step with apps/desktop/src/host.ts). */
export const HOST_METHODS = [
  'createComputer', 'getComputer', 'start', 'resume', 'suspend', 'vncPassword',
  'listScreens', 'createScreen', 'getScreen', 'deleteScreen',
  'screenshot', 'click', 'move', 'drag', 'type', 'key', 'scroll', 'bash', 'writeFile', 'fileExists',
] as const;
type Method = (typeof HOST_METHODS)[number];

/** Run one Docker call for a computer on its owner's desktop app, or else on the server's Docker. */
async function run(computerId: string, method: Method, args: unknown[]): Promise<any> {
  const owner = await ownerOf(computerId);
  const h = owner ? hostingFor(owner) : null;
  if (h) return call(h, method, [computerId, ...args], timeoutFor(method, [computerId, ...args]));
  if (await serverDockerOk()) return (dockerBox as any)[method](computerId, ...args);
  throw new DockerError(503, OFFLINE);
}

const via = (method: Method) => (computerId: string, ...args: unknown[]) => run(computerId, method, args);

/**
 * The local-computer API (same shape as dockerBox) used by orgo.ts and computer.ts. Each call goes
 * to the owner's desktop app or the server's own Docker.
 */
export const computerBox = {
  async createComputer(userId: string): Promise<{ id: string; status: string; name: string }> {
    const h = hostingFor(userId);
    const c = h ? await call(h, 'createComputer', [userId], timeoutFor('createComputer', [])) : (await serverDockerOk()) ? await dockerBox.createComputer(userId) : null;
    if (!c) throw new DockerError(503, OFFLINE);
    owners.set(c.id, userId);
    return c;
  },
  getComputer: via('getComputer'),
  start: via('start'),
  resume: via('resume'),
  suspend: via('suspend'),
  vncPassword: via('vncPassword'),
  listScreens: via('listScreens'),
  createScreen: via('createScreen'),
  getScreen: via('getScreen'),
  deleteScreen: via('deleteScreen'),
  screenshot: via('screenshot'),
  click: via('click'),
  move: via('move'),
  drag: via('drag'),
  type: via('type'),
  key: via('key'),
  scroll: via('scroll'),
  bash: via('bash'),
  writeFile: via('writeFile'),
  /** A one-time download link for a file on the computer (served by /api/local-files). */
  async exportFile(computerId: string, filePath: string) {
    if (!(await run(computerId, 'fileExists', [filePath]))) throw new DockerError(404, 'File not found');
    const userId = await ownerOf(computerId);
    const token = crypto.randomBytes(24).toString('base64url');
    downloads.set(token, { computerId, path: filePath, userId, exp: Date.now() + 10 * 60_000 });
    for (const [k, v] of downloads) if (v.exp < Date.now()) downloads.delete(k);
    return { url: `/api/local-files/${token}/${encodeURIComponent(filePath.split('/').pop() ?? 'file')}` };
  },
};

// ---------- downloads ----------

/** One-time download links. The token is the permission (like before); it remembers whose computer it is. */
const downloads = new Map<string, { computerId: string; path: string; userId: string | null; exp: number }>();

export function takeDownload(token: string) {
  const d = downloads.get(token);
  downloads.delete(token);
  return d && d.exp > Date.now() ? d : null;
}

/** A byte stream from a computer: a file's contents, or a VNC connection. */
export interface Pipe {
  send(b: Buffer): void;
  close(): void;
  onData(f: (b: Buffer) => void): void;
  onEnd(f: (err?: Error) => void): void;
}

/** Anything with Node stream events: a TCP socket or a child process's stdout. */
interface Evented { on(event: string, listener: (...args: any[]) => void): unknown; destroy?(): void }

function socketPipe(sock: Evented, write?: (b: Buffer) => void): Pipe {
  let ended = false;
  const ends: ((e?: Error) => void)[] = [];
  const end = (e?: Error) => { if (ended) return; ended = true; for (const f of ends) f(e); };
  sock.on('end', () => end());
  sock.on('close', () => end());
  sock.on('error', (e: Error) => end(e));
  return {
    send: (b) => write?.(b),
    close: () => sock.destroy?.(),
    onData: (f) => { sock.on('data', (b: Buffer) => f(Buffer.from(b))); },
    onEnd: (f) => { if (ended) f(); else ends.push(f); },
  };
}

/** Open a file on a computer for download. */
export async function openFile(userId: string, d: { computerId: string; path: string }): Promise<Pipe> {
  const owner = await ownerOf(d.computerId);
  if (owner !== userId) throw new DockerError(404, 'File not found');
  if (hostingFor(userId)) return openStream(userId, { kind: 'file', computerId: d.computerId, path: d.path });
  if (!(await serverDockerOk())) throw new DockerError(503, OFFLINE);
  const proc = catFile(d.computerId, d.path);
  const p = socketPipe(proc.stdout);
  return { ...p, close: () => proc.kill() };
}

/** Connect to a screen's VNC server (the relay in vnc.ts does the RFB handshake over this). */
export async function openVnc(userId: string, computerId: string, screen: string): Promise<Pipe> {
  if (hostingFor(userId)) return openStream(userId, { kind: 'vnc', computerId, screen });
  if (!(await serverDockerOk())) throw new DockerError(503, OFFLINE);
  const port = await dockerBox.vncPort(computerId, screen);
  const sock = net.connect({ host: '127.0.0.1', port });
  await new Promise<void>((res, rej) => { sock.once('connect', () => res()); sock.once('error', rej); });
  return socketPipe(sock, (b) => sock.write(b));
}

// ---------- streams: a second WebSocket from the desktop app per VNC session or download ----------

interface StreamWait { userId: string; resolve: (ws: WebSocket) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
const streamWaits = new Map<string, StreamWait>();

function openStream(userId: string, req: { kind: 'vnc' | 'file'; computerId: string; screen?: string; path?: string }): Promise<Pipe> {
  const h = hostingFor(userId);
  if (!h || h.ws.readyState !== WebSocket.OPEN) return Promise.reject(new DockerError(503, OFFLINE));
  const token = crypto.randomBytes(24).toString('base64url');
  return new Promise<WebSocket>((resolve, reject) => {
    const timer = setTimeout(() => { streamWaits.delete(token); reject(new DockerError(504, 'The desktop app didn’t open the connection in time')); }, 30_000);
    streamWaits.set(token, { userId, resolve, reject, timer });
    h.ws.send(JSON.stringify({ t: 'stream', token, ...req }));
  }).then((ws) => {
    let ended = false;
    const ends: ((e?: Error) => void)[] = [];
    const end = (e?: Error) => { if (ended) return; ended = true; for (const f of ends) f(e); };
    ws.on('close', (code, reason) => end(code === 1000 || code === 1005 ? undefined : new Error(String(reason) || `closed ${code}`)));
    ws.on('error', (e) => end(e));
    return {
      send: (b: Buffer) => { if (ws.readyState === WebSocket.OPEN) ws.send(b); },
      close: () => { try { ws.close(); } catch { /* */ } },
      onData: (f: (b: Buffer) => void) => { ws.on('message', (d: Buffer) => f(Buffer.from(d))); },
      onEnd: (f: (e?: Error) => void) => { if (ended) f(); else ends.push(f); },
    };
  });
}

function failStream(token: string, err: Error) {
  const w = streamWaits.get(token);
  if (!w) return;
  streamWaits.delete(token);
  clearTimeout(w.timer);
  w.reject(err);
}

// ---------- the WebSocket endpoints ----------

const sameHost = (origin: string, host: string | undefined) => {
  try { return !!host && new URL(origin).host === host; } catch { return false; }
};

function refuse(socket: import('node:stream').Duplex, status: string) {
  socket.write(`HTTP/1.1 ${status}\r\n\r\n`);
  socket.destroy();
}

function dropHost(h: Host, why: string) {
  if (hosts.get(h.userId) === h) hosts.delete(h.userId);
  for (const p of h.pending.values()) { clearTimeout(p.timer); p.reject(new DockerError(503, why)); }
  h.pending.clear();
  for (const [token, w] of streamWaits) if (w.userId === h.userId) failStream(token, new DockerError(503, why));
}

function onHostMessage(h: Host, raw: string) {
  let m: any;
  try { m = JSON.parse(raw); } catch { return; }
  if (m.t === 'result') {
    const p = h.pending.get(m.id);
    if (!p) return;
    h.pending.delete(m.id);
    clearTimeout(p.timer);
    if (m.ok) p.resolve(unpack(m.value));
    else p.reject(new DockerError(Number(m.status) || 500, String(m.error ?? 'The desktop app couldn’t do that')));
  } else if (m.t === 'status' && m.docker) {
    h.docker = sanitizeStatus(m.docker);
  } else if (m.t === 'stream-failed' && typeof m.token === 'string') {
    if (streamWaits.get(m.token)?.userId === h.userId) failStream(m.token, new DockerError(Number(m.status) || 502, String(m.error ?? 'Couldn’t connect')));
  }
}

const sanitizeStatus = (d: any): HostDockerStatus => ({
  ok: !!d?.ok, image: !!d?.image,
  version: typeof d?.version === 'string' ? d.version.slice(0, 40) : undefined,
  error: typeof d?.error === 'string' ? d.error.slice(0, 300) : undefined,
});

export function attachComputerHost(server: Server) {
  const control = new WebSocketServer({ noServer: true, maxPayload: 200 * 1024 * 1024 });
  const streams = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });

  server.on('upgrade', async (req: IncomingMessage, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const isControl = url.pathname === '/api/host/connect';
    const stream = url.pathname.match(/^\/api\/host\/stream\/([A-Za-z0-9_-]{20,})$/);
    if (!isControl && !stream) return; // not ours
    // A browser page on another site must not ride the session cookie (the desktop app sends no Origin).
    const origin = req.headers.origin;
    if (origin && !env.trustedOrigins.includes(origin) && !sameHost(origin, req.headers.host)) return refuse(socket, '403 Forbidden');
    const user = await userFromCookieHeader(req.headers.cookie);
    if (!user) return refuse(socket, '401 Unauthorized');

    if (stream) {
      const w = streamWaits.get(stream[1]);
      if (!w || w.userId !== user.id) return refuse(socket, '404 Not Found');
      streamWaits.delete(stream[1]);
      clearTimeout(w.timer);
      streams.handleUpgrade(req, socket, head, (ws) => w.resolve(ws));
      return;
    }

    control.handleUpgrade(req, socket, head, (ws) => {
      let h: Host | null = null;
      const hello = setTimeout(() => ws.close(4400, 'hello expected'), 10_000);
      const ping = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.ping(); }, 25_000);
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const text = data.toString();
        if (h) return onHostMessage(h, text);
        let m: any;
        try { m = JSON.parse(text); } catch { return ws.close(4400, 'bad hello'); }
        if (m?.t !== 'hello') return ws.close(4400, 'hello expected');
        clearTimeout(hello);
        const old = hosts.get(user.id);
        const hosting = m?.hosting !== false;
        const device = String(m.device ?? 'PC').replace(/[^\p{L}\p{N} ._'()-]/gu, '').slice(0, 60) || 'PC';
        // The same PC reconnecting (say, after a tray setting changed) always takes over its own old connection.
        if (old && old.device !== device && old.hosting && old.docker.ok && !(hosting && m?.docker?.ok) && !m.force) return ws.close(4009, 'another PC with Docker is hosting');
        if (old) { dropHost(old, 'Another desktop app took over'); try { old.ws.close(4000, 'replaced by another desktop app'); } catch { /* */ } }
        h = {
          ws, userId: user.id, pending: new Map(), nextId: 0,
          device,
          version: String(m.version ?? '').slice(0, 20),
          docker: sanitizeStatus(m.docker),
          hosting,
          caps: Array.isArray(m.caps) ? m.caps.filter((c: unknown) => typeof c === 'string').slice(0, 20) : [],
          pc: m.pc === true,
        };
        hosts.set(user.id, h);
        ws.send(JSON.stringify({ t: 'welcome', userId: user.id, docker: { image: DOCKER_IMAGE, resolution: env.orgoResolution, ramGb: env.orgoRamGb, cpu: env.orgoCpu } }));
        console.log(`[host] desktop app connected for user=${user.id} (${h.device}, Docker ${h.docker.ok ? h.docker.version ?? 'ok' : 'not running'})`);
      });
      ws.on('close', () => {
        clearTimeout(hello);
        clearInterval(ping);
        if (h) { dropHost(h, 'Your desktop app disconnected'); console.log(`[host] desktop app disconnected for user=${h.userId}`); }
      });
      ws.on('error', () => { /* close follows */ });
    });
  });
}

/** For tests: forget cached computer owners. */
export function resetHostCachesForTests() { owners.clear(); }
