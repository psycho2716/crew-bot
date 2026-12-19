import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { PcError } from '../../../server/src/box/pc-core';

/**
 * A long-lived PowerShell process that compiles C# once and then answers one JSON command per line, so each call
 * costs milliseconds rather than the seconds a fresh PowerShell and compile take. Calls run one at a time, in
 * order. It stops after IDLE_MS without calls and starts again on the next one. Used for the mouse and keyboard
 * (pc-input.ts) and for UI Automation (pc-uia.ts).
 */

const IDLE_MS = 2 * 60_000;
const CALL_TIMEOUT_MS = 120_000;
const START_TIMEOUT_MS = 30_000;

type Waiter = { resolve: (v: string) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export class PsHelper {
  /** @param script the PowerShell loop: prints {"ready":true}, then one JSON answer per JSON command line. */
  constructor(private readonly script: string, private readonly name: string) {}

  private proc: ChildProcessWithoutNullStreams | null = null;
  private ready: Promise<void> | null = null;
  private buf = '';
  private waiters: Waiter[] = [];
  private idle: NodeJS.Timeout | null = null;
  private chain: Promise<unknown> = Promise.resolve();

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    const encoded = Buffer.from(this.script, 'utf16le').toString('base64');
    const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true });
    this.proc = proc;
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d: string) => this.onData(d));
    proc.stderr.on('data', () => { /* PowerShell reports errors on stdout as JSON; stray stderr is ignored */ });
    const stop = (why: string) => { if (this.proc === proc) this.stop(new PcError(why)); };
    proc.on('exit', () => stop(`The ${this.name} stopped.`));
    proc.on('error', (e) => stop(`Couldn’t start the ${this.name}: ${e.message}`));
    this.ready = this.next(START_TIMEOUT_MS).then(() => undefined);
    return this.ready;
  }

  private onData(d: string) {
    this.buf += d;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line.startsWith('{')) continue;
      const w = this.waiters.shift();
      if (!w) continue;
      clearTimeout(w.timer);
      w.resolve(line);
    }
  }

  private next(timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.stop(new PcError(`The ${this.name} didn’t answer in time.`)), timeoutMs);
      this.waiters.push({ resolve, reject, timer });
    });
  }

  private stop(err: Error) {
    for (const w of this.waiters.splice(0)) { clearTimeout(w.timer); w.reject(err); }
    if (this.idle) { clearTimeout(this.idle); this.idle = null; }
    const p = this.proc;
    this.proc = null;
    this.ready = null;
    this.buf = '';
    if (p && p.exitCode === null) { try { p.stdin.end(); p.kill(); } catch { /* already gone */ } }
  }

  /** Run one command; commands run one at a time, in order. */
  call(cmd: Record<string, unknown>): Promise<string> {
    const job = this.chain.then(async () => {
      await this.start();
      if (this.idle) clearTimeout(this.idle);
      const answer = this.next(CALL_TIMEOUT_MS);
      this.proc!.stdin.write(`${JSON.stringify(cmd)}\n`);
      const line = await answer;
      this.idle = setTimeout(() => this.stop(new PcError('idle')), IDLE_MS);
      let res: { ok?: boolean; r?: string; error?: string };
      try { res = JSON.parse(line); } catch { throw new PcError(`The ${this.name} gave an unreadable answer.`); }
      if (!res.ok) throw new PcError(String(res.error ?? 'The action didn’t work.').slice(0, 300));
      return String(res.r ?? '');
    });
    this.chain = job.catch(() => undefined);
    return job;
  }

  shutdown() { this.stop(new PcError('The app is closing.')); }
}

