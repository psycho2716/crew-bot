import { spawn } from 'node:child_process';
import crypto from 'node:crypto';

/**
 * Local Linux computer in Docker. Mirrors the parts of the Orgo API the app uses, so computer.ts,
 * tools and the screen viewer work unchanged. Computer ids look like "docker:<container name>".
 * Screens: 'default' is display :99; 'screen-N' is display :N (N = 100..102). Each has a VNC port.
 *
 * This file has no server imports: the server (box/docker.ts) and the desktop app's Computer Host
 * (apps/desktop) both build their Docker backend from it with makeDocker().
 */

export const DOCKER_PREFIX = 'docker:';
export const isDockerId = (id: string | null | undefined) => !!id && id.startsWith(DOCKER_PREFIX);
const nameOf = (id: string) => id.slice(DOCKER_PREFIX.length);
/** Container name of a user's computer. */
export const boxNameFor = (userId: string) => `teammates-box-${userId.replace(/[^a-zA-Z0-9_.-]/g, '').slice(-24)}`;

export interface DockerConfig {
  /** Image tag, e.g. teammates-desktop:3. */
  image: string;
  /** Folder with the desktop image's Dockerfile (docker/desktop). Read only when the image must be built. */
  buildDir: () => string;
  /** Screen size, "WIDTHxHEIGHTxDEPTH". */
  resolution: string;
  ramGb: number;
  cpu: number;
}

export class DockerError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** Build the Docker backend for one configuration. */
export function makeDocker(cfg: DockerConfig) {
  interface RunResult { code: number; stdout: string; stderr: string }

  /** Run the docker CLI. Never throws on a non-zero exit; callers decide. */
  function docker(args: string[], opts: { input?: string | Buffer; timeoutMs?: number; maxBytes?: number } = {}): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      const p = spawn('docker', args, { windowsHide: true });
      let stdout = '';
      let stderr = '';
      const max = opts.maxBytes ?? 64 * 1024 * 1024;
      const timer = setTimeout(() => { p.kill('SIGKILL'); }, opts.timeoutMs ?? 60_000);
      p.stdout.on('data', (d) => { if (stdout.length < max) stdout += d; });
      p.stderr.on('data', (d) => { if (stderr.length < 200_000) stderr += d; });
      p.on('error', (e: any) => { clearTimeout(timer); reject(e?.code === 'ENOENT' ? new DockerError(503, 'Docker isn’t installed or not on PATH') : e); });
      p.on('close', (code, signal) => { clearTimeout(timer); resolve({ code: code ?? (signal ? 124 : 1), stdout, stderr }); });
      if (opts.input !== undefined) p.stdin.end(opts.input);
      else p.stdin.end();
    });
  }

  async function must(args: string[], opts?: Parameters<typeof docker>[1]): Promise<string> {
    const r = await docker(args, opts);
    if (r.code !== 0) {
      const msg = (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ');
      throw new DockerError(/No such (container|object)/i.test(msg) ? 404 : 500, `docker ${args[0]}: ${msg || `exit ${r.code}`}`);
    }
    return r.stdout;
  }

  // ---------- availability ----------

  let availCache: { at: number; ok: boolean; version?: string; error?: string } | null = null;

  /** Is a Docker engine reachable from this server? Cached for a minute. */
  async function dockerStatus(): Promise<{ ok: boolean; version?: string; error?: string; image: boolean }> {
    if (!availCache || Date.now() - availCache.at > 60_000) {
      try {
        const r = await docker(['version', '--format', '{{.Server.Version}}'], { timeoutMs: 8000 });
        availCache = r.code === 0 ? { at: Date.now(), ok: true, version: r.stdout.trim() } : { at: Date.now(), ok: false, error: (r.stderr.trim().split('\n').pop() || 'Docker isn’t running') };
      } catch (e: any) {
        availCache = { at: Date.now(), ok: false, error: e?.message ?? String(e) };
      }
    }
    const image = availCache.ok ? (await docker(['image', 'inspect', cfg.image, '--format', '{{.Id}}'], { timeoutMs: 8000 })).code === 0 : false;
    return { ok: availCache.ok, version: availCache.version, error: availCache.error, image };
  }

  let building: Promise<void> | null = null;
  /** Build the desktop image once (first use takes a few minutes). */
  function ensureImage(): Promise<void> {
    if (building) return building;
    building = (async () => {
      if ((await docker(['image', 'inspect', cfg.image, '--format', '{{.Id}}'], { timeoutMs: 15_000 })).code === 0) return;
      console.log(`[docker] building ${cfg.image} from ${cfg.buildDir()} (first run, takes a few minutes)`);
      const t0 = Date.now();
      await must(['build', '-t', cfg.image, cfg.buildDir()], { timeoutMs: 30 * 60_000 });
      console.log(`[docker] built ${cfg.image} in ${Math.round((Date.now() - t0) / 1000)}s`);
    })().finally(() => { building = null; });
    return building;
  }

  // ---------- screens ----------

  const displayOf = (screen?: string) => (!screen || screen === 'default' ? 99 : Number(screen.replace('screen-', '')));
  const screenIdOf = (n: number) => (n === 99 ? 'default' : `screen-${n}`);
  const [W, H] = cfg.resolution.split('x').map(Number);

  /** Run a shell command in the container on a screen's display. */
  async function sh(id: string, screen: string | undefined, command: string, opts: { input?: string | Buffer; timeoutMs?: number } = {}) {
    return docker(['exec', '-i', '-e', `DISPLAY=:${displayOf(screen)}`, '-w', '/root', nameOf(id), 'bash', '-lc', command], opts);
  }

  async function shOk(id: string, screen: string | undefined, command: string, opts: { input?: string | Buffer; timeoutMs?: number } = {}) {
    const r = await sh(id, screen, command, opts);
    if (r.code !== 0) throw new DockerError(r.code === 124 ? 504 : 500, (r.stderr || r.stdout).trim().slice(-300) || `exit ${r.code}`);
    return r.stdout;
  }

  const BTN: Record<string, number> = { left: 1, middle: 2, right: 3 };
  const int = (n: unknown) => Math.round(Number(n) || 0);

  /** Stream a file out of the container (used by the download route). */
  function catFile(id: string, filePath: string) {
    return spawn('docker', ['exec', nameOf(id), 'cat', '--', filePath], { windowsHide: true });
  }

  // ---------- the Orgo-shaped API ----------

  const STATUS: Record<string, string> = { running: 'running', paused: 'suspended', exited: 'stopped', created: 'stopped', dead: 'error', restarting: 'starting', removing: 'error' };

  async function waitReady(id: string) {
    for (let i = 0; i < 60; i++) {
      const r = await docker(['exec', nameOf(id), 'test', '-S', '/tmp/.X11-unix/X99'], { timeoutMs: 10_000 });
      if (r.code === 0) return;
      await new Promise((res) => setTimeout(res, 500));
    }
    throw new DockerError(504, 'The local computer didn’t start its screen in time');
  }

  /**
   * A container built from an older image (e.g. the Debian one before the Ubuntu switch) is replaced.
   * Bot files and browser profiles live in the `<name>-data` volume, so they carry over.
   * Returns true if the container was removed and must be created again.
   */
  async function replaceIfStale(name: string): Promise<boolean> {
    const r = await docker(['inspect', '--format', '{{.Config.Image}}', name], { timeoutMs: 10_000 });
    if (r.code !== 0) return false;
    if (r.stdout.trim() === cfg.image) return false;
    await ensureImage();
    console.log(`[docker] moving ${name} from ${r.stdout.trim()} to ${cfg.image} (its data volume is kept)`);
    await must(['rm', '-f', name], { timeoutMs: 60_000 });
    return true;
  }

  const userOfBox = async (name: string) =>
    (await docker(['inspect', '--format', '{{index .Config.Labels "teammates.user"}}', name], { timeoutMs: 10_000 })).stdout.trim();

  const dockerBox = {
    async createComputer(userId: string) {
      await ensureImage();
      const name = boxNameFor(userId);
      const id = DOCKER_PREFIX + name;
      await replaceIfStale(name);
      // Reuse a container left from an earlier setup.
      const existing = await docker(['inspect', '--format', '{{.State.Status}}', name], { timeoutMs: 10_000 });
      if (existing.code !== 0) {
        const password = crypto.randomBytes(6).toString('base64url').slice(0, 8);
        await must([
          'run', '-d', '--name', name, '--hostname', 'teammates', '--shm-size', '1g',
          '--label', 'teammates.user=' + userId,
          '-e', `VNC_PASSWORD=${password}`, '-e', `RESOLUTION=${cfg.resolution}`,
          '-p', '127.0.0.1::5900', '-p', '127.0.0.1::5901', '-p', '127.0.0.1::5902', '-p', '127.0.0.1::5903',
          '-v', `${name}-data:/root/teammates`,
          '--memory', `${cfg.ramGb}g`, '--cpus', String(cfg.cpu),
          cfg.image,
        ], { timeoutMs: 120_000 });
      } else if (existing.stdout.trim() === 'paused') await must(['unpause', name]);
      else if (existing.stdout.trim() !== 'running') await must(['start', name]);
      await waitReady(id);
      return { id, status: 'running', name };
    },
    async getComputer(id: string) {
      const out = await must(['inspect', '--format', '{{.State.Status}}', nameOf(id)], { timeoutMs: 10_000 });
      return { id, status: STATUS[out.trim()] ?? 'starting', name: nameOf(id), asleep: null as null };
    },
    async start(id: string) {
      const name = nameOf(id);
      const user = await userOfBox(name);
      if (user && await replaceIfStale(name)) { await dockerBox.createComputer(user); return { ok: true }; }
      await must(['start', name]); await waitReady(id); return { ok: true };
    },
    async resume(id: string) {
      const user = await userOfBox(nameOf(id));
      if (user && await replaceIfStale(nameOf(id))) { await dockerBox.createComputer(user); return { ok: true }; }
      const st = (await docker(['inspect', '--format', '{{.State.Status}}', nameOf(id)])).stdout.trim();
      if (st === 'paused') await must(['unpause', nameOf(id)]);
      else if (st !== 'running') await must(['start', nameOf(id)]);
      await waitReady(id);
      return { ok: true };
    },
    async suspend(id: string) { await must(['pause', nameOf(id)]); return { ok: true }; },
    async vncPassword(id: string) {
      const envs = JSON.parse(await must(['inspect', '--format', '{{json .Config.Env}}', nameOf(id)])) as string[];
      const password = (envs.find((e) => e.startsWith('VNC_PASSWORD=')) ?? '').slice('VNC_PASSWORD='.length);
      return { password, desktop_api_token: '' };
    },
    /** Host port the screen's VNC server is published on. */
    async vncPort(id: string, screen: string): Promise<number> {
      const out = await must(['port', nameOf(id), `${5900 + displayOf(screen) - 99}/tcp`]);
      const m = out.match(/:(\d+)\s*$/m);
      if (!m) throw new DockerError(500, 'VNC port isn’t published');
      return Number(m[1]);
    },

    async listScreens(id: string) {
      const out = await shOk(id, undefined, 'teammates-screen list');
      return out.split(/\s+/).filter(Boolean).map(Number).filter((n) => n >= 99 && n <= 102).sort((a, b) => a - b)
        .map((n) => ({ id: screenIdOf(n), display: `:${n}`, width: W, height: H, default: n === 99 }));
    },
    async createScreen(id: string) {
      const used = new Set((await dockerBox.listScreens(id)).map((s) => displayOf(s.id)));
      const n = [100, 101, 102].find((x) => !used.has(x));
      if (!n) throw new DockerError(409, 'All 4 screens are in use');
      await shOk(id, undefined, `teammates-screen start ${n}`);
      return { id: screenIdOf(n), display: `:${n}`, width: W, height: H, default: false };
    },
    async getScreen(id: string, screen: string) {
      const n = displayOf(screen);
      const r = await sh(id, undefined, `test -S /tmp/.X11-unix/X${n}`);
      if (r.code !== 0) throw new DockerError(404, `screen ${screen} isn't running`);
      return { id: screenIdOf(n), display: `:${n}`, width: W, height: H, default: n === 99 };
    },
    async deleteScreen(id: string, screen: string) { await shOk(id, undefined, `teammates-screen stop ${displayOf(screen)}`); },

    async screenshot(id: string, screen?: string) {
      const out = await shOk(id, screen, `xdpyinfo | awk '/dimensions/{print $2; exit}'; import -window root -quality 75 jpeg:- | base64 -w0`, { timeoutMs: 30_000 });
      const [dims, image] = out.split('\n');
      const [w, h] = (dims ?? '').split('x').map(Number);
      return { image: (image ?? '').trim(), mime_type: 'image/jpeg', width: w || W, height: h || H };
    },
    click: (id: string, screen: string | undefined, b: { x: number; y: number; button?: string; double?: boolean }) =>
      shOk(id, screen, `xdotool mousemove ${int(b.x)} ${int(b.y)} click ${b.double ? '--repeat 2 --delay 80 ' : ''}${BTN[b.button ?? 'left'] ?? 1}`),
    move: (id: string, screen: string | undefined, b: { x: number; y: number }) => shOk(id, screen, `xdotool mousemove ${int(b.x)} ${int(b.y)}`),
    drag: (id: string, screen: string | undefined, b: { start_x: number; start_y: number; end_x: number; end_y: number }) =>
      shOk(id, screen, `xdotool mousemove ${int(b.start_x)} ${int(b.start_y)} mousedown 1 sleep 0.15 mousemove ${int(b.end_x)} ${int(b.end_y)} sleep 0.15 mouseup 1`),
    // Text goes over stdin, so nothing in it is interpreted by the shell.
    type: (id: string, screen: string | undefined, text: string) => shOk(id, screen, 'xdotool type --delay 8 --file -', { input: text, timeoutMs: 120_000 }),
    key: (id: string, screen: string | undefined, key: string) => {
      const keys = key.split(/\s+/).filter(Boolean).map((k) => k.replace(/[^A-Za-z0-9_+\-]/g, ''));
      return shOk(id, screen, `xdotool key --clearmodifiers -- ${keys.join(' ')}`);
    },
    scroll: (id: string, screen: string | undefined, b: { x: number; y: number; direction: 'up' | 'down'; amount: number }) =>
      shOk(id, screen, `xdotool mousemove ${int(b.x)} ${int(b.y)} click --repeat ${Math.min(Math.max(int(b.amount) || 3, 1), 30)} --delay 40 ${b.direction === 'up' ? 4 : 5}`),
    async bash(id: string, screen: string | undefined, command: string, timeout = 120) {
      // The command is passed as one argv entry (no host shell), and stderr is merged like Orgo's API.
      const r = await sh(id, screen, `{\n${command}\n} 2>&1`, { timeoutMs: (timeout + 5) * 1000 });
      const timedOut = r.code === 124 || r.code === 137;
      return { success: r.code === 0, output: (r.stdout + (r.stderr ? `\n${r.stderr}` : '')).trimEnd() + (timedOut ? '\n[timed out]' : ''), exit_code: r.code };
    },
    /** Write bytes to a file in the container. The data goes over stdin, so any size works (no command-line limit). */
    async writeFile(id: string, filePath: string, data: Buffer) {
      const f = `'${filePath.replace(/'/g, `'\\''`)}'`;
      const out = await shOk(id, undefined, `mkdir -p "$(dirname -- ${f})" && cat > ${f} && wc -c < ${f}`, { input: data, timeoutMs: 300_000 });
      const bytes = Number(out.trim().split('\n').pop());
      if (bytes !== data.length) throw new DockerError(500, `Wrote ${bytes || 0} of ${data.length} bytes to ${filePath}`);
      return { bytes };
    },
    /** True if the file exists in the container (the server turns it into a one-time download link). */
    async fileExists(id: string, filePath: string) {
      const r = await sh(id, undefined, `test -f '${filePath.replace(/'/g, `'\\''`)}'`);
      return r.code === 0;
    },
  };

  /**
   * At server start: running computers still on an older image are moved to the current one (Ubuntu),
   * keeping their data volume. Stopped or paused ones are moved the next time they start.
   */
  async function upgradeStaleBoxes() {
    const ls = await docker(['ps', '--filter', 'label=teammates.user', '--format', '{{.Names}}\t{{.Image}}'], { timeoutMs: 15_000 });
    if (ls.code !== 0) return;
    const stale = ls.stdout.split('\n').map((l) => l.trim().split('\t')).filter(([n, img]) => n?.startsWith('teammates-box-') && img && img !== cfg.image);
    for (const [name] of stale) {
      try {
        const user = await userOfBox(name);
        if (!user) continue;
        if (await replaceIfStale(name)) await dockerBox.createComputer(user);
      } catch (e) {
        console.warn(`[docker] couldn't upgrade ${name}:`, (e as Error).message);
      }
    }
  }

  return { dockerBox, dockerStatus, ensureImage, catFile, upgradeStaleBoxes, labelOf: userOfBox };
}

export type DockerBackend = ReturnType<typeof makeDocker>;
export type DockerBox = DockerBackend['dockerBox'];
