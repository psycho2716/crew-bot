import { db, now } from './db.js';
import { env } from './env.js';
import { hub } from './lib/hub.js';
import { orgo, OrgoError } from './orgo.js';
import { DockerError, dockerBox, dockerStatus } from './box/docker.js';
import { getBotRow, getLive, setLive } from './store.js';
import type { ComputerState } from './types.js';

/**
 * One Linux computer per user (the "box"), and all of the user's Bots share its main screen: the chief
 * (primary) Bot's desktop. One Bot drives the screen at a time: a Bot that needs it while another is
 * mid-task waits its turn. Shell commands and files don't need the screen, so they never wait.
 */

const SHARED_SCREEN = 'default';
/** A Bot keeps the screen while its turn runs, until it has left it alone this long. */
const HOLD_IDLE_MS = 2 * 60_000;
/** Longest a Bot waits for the screen before giving up with a message. */
const MAX_WAIT_MS = 10 * 60_000;
const inflight = new Map<string, Promise<string>>();

/** Per-bot Chrome profiles and Library files live under this directory on the box. */
export const BOX_ROOT = '/root/teammates';
/**
 * pgrep/pkill pattern for a bot's Chrome processes, whichever box root they were started under.
 * "profile[s]" keeps the pattern from matching the shell command that contains it.
 */
export const chromeProfilePattern = (botId: string) => `user-data-dir=.*/profile[s]/${botId}`;

/** Local DevTools port for a Bot's Chrome (inside its own computer only), used to read the page address and by Playwright. */
export function devtoolsPort(botId: string): number {
  let h = 0;
  for (const ch of botId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return 9300 + (h % 600);
}

/** X display for a screen id. */
export const displayFor = (screen: string) => (screen === 'default' ? ':99' : `:${screen.replace('screen-', '')}`);

/**
 * Shell script that makes sure the Bot's Chrome runs on the screen with its DevTools port. With a URL it opens
 * it (in a new tab when Chrome is already running); without one it only starts Chrome if needed and waits for
 * the DevTools port. A Chrome started without the port is restarted with it; the profile, and so every
 * signed-in session, is kept.
 */
export function chromeScript(botId: string, screen: string, url?: string): string {
  const port = devtoolsPort(botId);
  const pat = chromeProfilePattern(botId);
  const launch = (target: string) =>
    `setsid nohup google-chrome --no-sandbox --no-first-run --no-default-browser-check --disable-dev-shm-usage --password-store=basic ` +
    `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port} ` +
    `--user-data-dir="$P" --start-maximized ${target} >/tmp/chrome-${botId}.log 2>&1 < /dev/null & `;
  // The profile path is assembled in a variable ("profile""s") so this shell's own command line never
  // matches the pkill pattern; otherwise pkill would kill this script before Chrome restarts.
  const head =
    `export DISPLAY=${displayFor(screen)}; P="${BOX_ROOT}/profile""s/${botId}"; mkdir -p "$P"; ` +
    `if pgrep -f "${pat}" >/dev/null && ! curl -s -m 2 http://127.0.0.1:${port}/json/version >/dev/null; then pkill -f "${pat}"; sleep 1.5; fi; `;
  if (url) return head + `pgrep -f "${pat}" >/dev/null || rm -f "$P"/Singleton*; ` + launch(`'${url.replace(/'/g, '%27')}'`) + `sleep 4; `;
  return (
    head +
    `pgrep -f "${pat}" >/dev/null || { rm -f "$P"/Singleton*; ${launch('about:blank')}}; ` +
    `for i in $(seq 1 40); do curl -s -m 1 http://127.0.0.1:${port}/json/version >/dev/null && break; sleep 0.5; done; `
  );
}

const linkedBoxes = new Set<string>();
/**
 * Boxes created before the rename keep their data in /root/grokbot. Point BOX_ROOT at it once per box
 * (a symlink, so nothing moves and running Chrome profiles stay intact).
 */
export async function linkLegacyBoxRoot(computerId: string): Promise<void> {
  if (linkedBoxes.has(computerId)) return;
  try {
    await orgo.bash(computerId, undefined, `if [ -d /root/grokbot ] && [ ! -e ${BOX_ROOT} ]; then ln -s /root/grokbot ${BOX_ROOT}; fi; echo ok`, 30);
    linkedBoxes.add(computerId);
  } catch { /* retried on the next call */ }
}

function rowFor(userId: string) {
  let r = db.prepare('SELECT * FROM computers WHERE user_id=?').get(userId) as any;
  if (!r) {
    db.prepare("INSERT INTO computers(user_id,status,updated_at) VALUES (?, 'absent', ?)").run(userId, now());
    r = db.prepare('SELECT * FROM computers WHERE user_id=?').get(userId);
  }
  return r;
}

function setStatus(userId: string, status: ComputerState['status'], extra: { orgoId?: string; error?: string | null } = {}) {
  db.prepare('UPDATE computers SET status=?, orgo_id=COALESCE(?, orgo_id), error=?, updated_at=? WHERE user_id=?').run(status, extra.orgoId ?? null, extra.error ?? null, now(), userId);
  hub.emit(userId, { type: 'computer', state: computerState(userId) });
}

export type Backend = 'orgo' | 'docker';
export const defaultBackend = (): Backend => (env.orgoKey ? 'orgo' : 'docker');
export const backendOf = (r: any): Backend => (r?.backend === 'docker' || r?.backend === 'orgo' ? r.backend : defaultBackend());

export function computerState(userId: string): ComputerState {
  const r = rowFor(userId);
  const screens = (db.prepare('SELECT bot_id, screen_id FROM screens WHERE user_id=?').all(userId) as any[]).map((s) => ({ botId: s.bot_id, screenId: s.screen_id }));
  return { status: r.status, orgoId: r.orgo_id, error: r.error, screens, backend: backendOf(r) };
}

const notFound = (e: any) => (e instanceof OrgoError || e instanceof DockerError) && e.status === 404;

/**
 * Switch where this user's computer runs. The current computer is left as it is (asleep), and its id
 * is kept so switching back picks it up again. Bots get new screens on the other computer.
 */
export async function setBackend(userId: string, backend: Backend): Promise<ComputerState> {
  const r = rowFor(userId);
  const cur = backendOf(r);
  if (backend === 'orgo' && !env.orgoKey) throw new Error('Add ORGO_API_KEY to the server’s .env to use Orgo cloud computers');
  if (backend === 'docker') {
    const d = await dockerStatus();
    if (!d.ok) throw new Error(`Docker isn’t available on this server: ${d.error ?? 'not running'}`);
  }
  if (cur === backend) {
    if (!r.backend) db.prepare('UPDATE computers SET backend=? WHERE user_id=?').run(backend, userId);
    return computerState(userId);
  }
  if (inflight.has(userId)) throw new Error('The computer is starting. Try again in a moment.');
  if (r.orgo_id && r.status === 'running') await suspendComputer(userId, 'switching backend').catch(() => {});
  const keep = cur === 'orgo' ? 'cloud_id' : 'local_id';
  const next = backend === 'orgo' ? r.cloud_id : r.local_id;
  db.prepare(`UPDATE computers SET ${keep}=COALESCE(orgo_id, ${keep}), orgo_id=?, backend=?, status=?, error=NULL, updated_at=? WHERE user_id=?`)
    .run(next ?? null, backend, next ? 'suspended' : 'absent', now(), userId);
  db.prepare('DELETE FROM screens WHERE user_id=?').run(userId);
  console.log(`[computer] user=${userId} switched ${cur} -> ${backend}`);
  hub.emit(userId, { type: 'computer', state: computerState(userId) });
  return computerState(userId);
}

let workspaceId = env.orgoWorkspaceId;
async function ensureWorkspace(): Promise<string> {
  if (workspaceId) return workspaceId;
  const ws = await orgo.workspaces();
  const list = Array.isArray(ws) ? ws : ws.workspaces ?? ws.projects ?? [];
  if (!list.length) throw new Error('No Orgo workspace available for this key');
  workspaceId = list[0].id;
  (env as any).orgoWorkspaceId = workspaceId;
  return workspaceId;
}

function mapStatus(s: string): ComputerState['status'] {
  if (s === 'running') return 'running';
  if (s === 'creating') return 'creating';
  if (s === 'suspended') return 'suspended';
  if (s === 'suspending') return 'suspending';
  if (s === 'resuming') return 'resuming';
  if (s === 'frozen' || s === 'stopped') return 'stopped';
  if (s === 'error') return 'error';
  return 'starting';
}

/** Make sure the user's box exists and is running. Returns the Orgo computer UUID. */
export function ensureComputer(userId: string): Promise<string> {
  const existing = inflight.get(userId);
  if (existing) return existing;
  const p = (async () => {
    await suspending.get(userId)?.catch(() => {});
    const r = rowFor(userId);
    try {
      if (!r.orgo_id && backendOf(r) === 'docker') {
        setStatus(userId, 'creating');
        const c = await dockerBox.createComputer(userId);
        db.prepare('UPDATE computers SET backend=? WHERE user_id=?').run('docker', userId);
        setStatus(userId, 'running', { orgoId: c.id });
        await prepareBox(c.id);
        return c.id;
      }
      if (!r.orgo_id) {
        if (!env.orgoKey) throw new Error('Orgo isn’t set up on this server. Choose “Local Docker” in Settings → Computer.');
        await ensureWorkspace();
        setStatus(userId, 'creating');
        const user = db.prepare('SELECT email FROM users WHERE id=?').get(userId) as any;
        const name = `teammates-${(user?.email ?? userId).split('@')[0].replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 30)}-${userId.slice(-6)}`;
        const c = await orgo.createComputer(name, `teammates-box-${userId}`);
        setStatus(userId, mapStatus(c.status), { orgoId: c.id });
        await prepareBox(c.id);
        setStatus(userId, 'running', { orgoId: c.id });
        return c.id;
      }
      const c = await orgo.getComputer(r.orgo_id);
      if (c.status === 'running') {
        if (r.status !== 'running') setStatus(userId, 'running');
        return c.id;
      }
      if (c.status === 'suspended' || c.status === 'suspending' || c.asleep) {
        const t0 = Date.now();
        console.log(`[computer] resume user=${userId} computer=${c.id} (was ${c.status}${c.asleep ? `, asleep in ${c.asleep.where}` : ''})`);
        setStatus(userId, 'resuming');
        // Let an in-flight suspend settle first; resuming mid-suspend can be rejected.
        for (let i = 0; i < 40 && (await orgo.getComputer(c.id)).status === 'suspending'; i++) await new Promise((res) => setTimeout(res, 3000));
        await orgo.resume(c.id);
        await waitRunning(c.id);
        console.log(`[computer] resumed user=${userId} in ${Math.round((Date.now() - t0) / 1000)}s`);
      } else if (c.status === 'frozen' || c.status === 'stopped' || c.status === 'error') {
        setStatus(userId, 'starting');
        await orgo.start(c.id);
        await waitRunning(c.id);
      } else {
        setStatus(userId, mapStatus(c.status));
        await waitRunning(c.id);
      }
      setStatus(userId, 'running');
      return c.id;
    } catch (e: any) {
      if (notFound(e)) {
        // Computer was deleted out from under us: forget it so the next call recreates it.
        db.prepare("UPDATE computers SET orgo_id=NULL, status='absent' WHERE user_id=?").run(userId);
        db.prepare('DELETE FROM screens WHERE user_id=?').run(userId);
      }
      setStatus(userId, 'error', { error: String(e?.message ?? e) });
      throw e;
    } finally {
      inflight.delete(userId);
    }
  })();
  inflight.set(userId, p);
  return p;
}

async function waitRunning(id: string, timeoutMs = 240_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const c = await orgo.getComputer(id);
    if (c.status === 'running') return;
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error('Timed out waiting for the computer to start');
}

/** First-boot setup: a profile dir for per-bot Chrome sessions. */
async function prepareBox(id: string) {
  try {
    await orgo.bash(id, undefined, `mkdir -p ${BOX_ROOT}/profiles ${BOX_ROOT}/files && (which google-chrome || which chromium || which chromium-browser || which firefox) 2>/dev/null`, 60);
  } catch { /* non-fatal */ }
}

/** Who is driving each user's shared screen. */
const holders = new Map<string, { botId: string; at: number }>();
const retired = new Set<string>();

/**
 * The screen a Bot works on: the box's main screen, shared by all Bots. `exclusive` (clicking, typing,
 * screenshots, the browser) waits until no other Bot is mid-task on it. Watching and shell work don't.
 */
export async function screenFor(userId: string, botId: string, opts: { exclusive?: boolean } = {}): Promise<{ computerId: string; screenId: string }> {
  const computerId = await ensureComputer(userId);
  await linkLegacyBoxRoot(computerId);
  await retireExtraScreens(userId, computerId);
  if (opts.exclusive) await takeScreen(userId, botId, computerId);
  const had = db.prepare('SELECT screen_id FROM screens WHERE bot_id=?').get(botId) as any;
  db.prepare('INSERT OR REPLACE INTO screens(bot_id,user_id,screen_id,last_used_at) VALUES (?,?,?,?)').run(botId, userId, SHARED_SCREEN, now());
  if (had?.screen_id !== SHARED_SCREEN) hub.emit(userId, { type: 'computer', state: computerState(userId) });
  return { computerId, screenId: SHARED_SCREEN };
}

/** Wait for the shared screen, then hold it. The previous Bot's browser windows are closed (its profile stays). */
async function takeScreen(userId: string, botId: string, computerId: string) {
  const t0 = Date.now();
  let waiting = false;
  for (;;) {
    const h = holders.get(userId);
    const free = !h || h.botId === botId || !getLive(h.botId).isRunning || Date.now() - h.at > HOLD_IDLE_MS;
    if (free) {
      if (h && h.botId !== botId) {
        // Close the previous Bot's Chrome and its Playwright server ("[p]" keeps pkill from matching this shell).
        try {
          await orgo.bash(computerId, SHARED_SCREEN, `pkill -f "${chromeProfilePattern(h.botId)}"; pkill -f "[p]laywright-mcp --cdp-endpoint http://127.0.0.1:${devtoolsPort(h.botId)} "; true`, 20);
        } catch { /* best effort */ }
      }
      holders.set(userId, { botId, at: Date.now() });
      if (waiting) setLive(botId, { activity: { kind: 'on_its_computer', since: now() } });
      return;
    }
    if (!getLive(botId).isRunning) throw new Error('interrupted');
    const other = getBotRow(h!.botId)?.name ?? 'another Bot';
    if (Date.now() - t0 > MAX_WAIT_MS) throw new Error(`The computer is busy: ${other} has been using it for a while. Try again in a few minutes, or do this without the screen.`);
    if (!waiting) {
      waiting = true;
      setLive(botId, { activity: { kind: 'on_its_computer', detail: `Waiting for the computer (${other} is using it)`, since: now() } });
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/** Screens from when each Bot had its own: close them (once per computer) so only the shared one runs. */
async function retireExtraScreens(userId: string, computerId: string) {
  if (retired.has(computerId)) return;
  retired.add(computerId);
  try {
    for (const sc of await orgo.listScreens(computerId)) {
      if (sc.id !== SHARED_SCREEN) await orgo.deleteScreen(computerId, sc.id).catch(() => {});
    }
  } catch { /* the computer can't list screens; nothing to close */ }
  db.prepare('UPDATE screens SET screen_id=? WHERE user_id=?').run(SHARED_SCREEN, userId);
}

const suspending = new Map<string, Promise<void>>();

export function suspendComputer(userId: string, reason = 'manual'): Promise<void> {
  const existing = suspending.get(userId);
  if (existing) return existing;
  const p = (async () => {
    const r = rowFor(userId);
    if (!r.orgo_id) return;
    console.log(`[computer] suspend user=${userId} computer=${r.orgo_id} reason=${reason}`);
    setStatus(userId, 'suspending');
    try {
      await orgo.suspend(r.orgo_id);
      setStatus(userId, 'suspended');
      console.log(`[computer] suspended user=${userId}`);
    } catch (e: any) {
      console.warn(`[computer] suspend failed user=${userId}: ${e?.message ?? e}`);
      setStatus(userId, 'running', { error: String(e?.message ?? e) });
      throw e;
    }
  })();
  suspending.set(userId, p);
  p.finally(() => suspending.delete(userId)).catch(() => {});
  return p;
}

/** Refresh status from Orgo (cheap; used when the UI opens). */
export async function refreshComputer(userId: string): Promise<ComputerState> {
  const r = rowFor(userId);
  if (r.orgo_id) {
    try {
      const c = await orgo.getComputer(r.orgo_id);
      const s = mapStatus(c.asleep ? 'suspended' : c.status);
      if (s !== r.status) setStatus(userId, s);
    } catch (e: any) {
      if (notFound(e)) {
        db.prepare("UPDATE computers SET orgo_id=NULL, status='absent' WHERE user_id=?").run(userId);
        db.prepare('DELETE FROM screens WHERE user_id=?').run(userId);
      }
    }
  }
  return computerState(userId);
}
