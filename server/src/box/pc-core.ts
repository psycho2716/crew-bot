/**
 * PC control: the fixed set of things a Bot may do on the user's own PC (the one running the Crewbot desktop
 * app), and the rules that keep that set fixed. Shared by the server (server/src/agent/pc-control.ts) and the
 * desktop app (apps/desktop/src/pc.ts, bundled by esbuild), so both sides check the same way.
 * No server or Electron imports here.
 *
 * Owner's choices (2026-12-18): set actions only (no free mouse, keyboard or commands); printing and the power
 * actions ask the user first, the rest just happen; turning a PC on from off is out of scope.
 */

export const PC_ACTIONS = [
  'status', 'list_apps', 'open_app', 'open', 'print', 'notify', 'screenshot', 'volume',
  'lock', 'sleep', 'restart', 'shutdown', 'cancel_shutdown',
] as const;
export type PcAction = (typeof PC_ACTIONS)[number];

/** Actions that show an Allow / Deny card in the chat first (unless the user chose "always allow" for one). */
export const PC_ASK: Record<string, string> = {
  print: 'print',
  lock: 'lock your PC',
  sleep: 'put your PC to sleep',
  restart: 'restart your PC (open apps close without saving)',
  shutdown: 'shut down your PC (open apps close without saving)',
};

/** Seconds Windows waits before a restart or shutdown, so the user can still cancel it. */
export const POWER_DELAY_S = 60;
/** Biggest file a Bot may send from its computer to the PC. */
export const MAX_PC_FILE_BYTES = 10 * 1024 * 1024;

/**
 * The only file types a Bot may open or print on the PC: documents, pictures, audio and video. An allowlist,
 * because any installed app can register more types that run code when opened (.py, .ahk, macro-enabled Office
 * files, disk images…), so a list of bad types can never be complete. Folders are allowed too (the desktop app
 * checks that a path without one of these types really is a folder).
 */
const OPENABLE_EXT = new Set([
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'rtf', 'txt', 'log', 'csv', 'md', 'json',
  'png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'tif', 'tiff', 'heic',
  'mp3', 'wav', 'm4a', 'ogg', 'flac', 'mp4', 'mov', 'mkv', 'avi', 'wmv', 'webm',
]);

export class PcError extends Error {
  constructor(message: string) { super(message); this.name = 'PcError'; }
}

/** The type of the last part of a path. Windows ignores trailing dots and spaces, so "run.exe. " is an .exe. */
export const fileExt = (p: string) => ((p.replace(/[\s.]+$/, '').split(/[\\/]/).pop() ?? '').toLowerCase().match(/\.([a-z0-9-]+)$/)?.[1] ?? '');
/** A file of a type that may be opened or printed. */
export const isOpenableFile = (p: string) => OPENABLE_EXT.has(fileExt(p));
const NOT_OPENABLE = 'Only documents, pictures, audio and video can be opened or printed this way, not programs, scripts, macro files or disk images. Use open_app for installed apps.';

/**
 * A path on the PC that may be opened or printed: an absolute local path (C:\...), no network share, no
 * alternate data stream, and either an openable file type or no type at all (a folder, which the desktop app
 * checks). Returns the path or throws.
 */
export function checkPcPath(raw: unknown): string {
  const p = String(raw ?? '').trim().replace(/\//g, '\\');
  if (!/^[A-Za-z]:\\/.test(p)) throw new PcError('Give a full path on the PC, like C:\\Users\\you\\Documents\\report.pdf.');
  if (p.length > 400 || /[\0<>"|?*]/.test(p) || p.indexOf(':', 2) !== -1) throw new PcError('That isn’t a valid file path.');
  if (fileExt(p) && !isOpenableFile(p)) throw new PcError(NOT_OPENABLE);
  return p;
}

/** A web address that may be opened in the PC's browser: http and https only (other schemes launch apps). */
export function checkPcUrl(raw: unknown): string {
  let u: URL;
  try { u = new URL(String(raw ?? '').trim()); } catch { throw new PcError('That isn’t a valid web address.'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new PcError('Only http and https links can be opened.');
  return u.toString();
}

/** A name for a file sent from a Bot's computer: the last part of its path, safe for Windows. */
export function safeFileName(raw: unknown): string {
  const base = String(raw ?? '').split(/[\\/]/).pop() ?? '';
  const name = base.replace(/[\0-\x1f<>:"|?*]/g, '_').replace(/^[\s.]+|[\s.]+$/g, '').slice(0, 120);
  if (!name) throw new PcError('The file needs a name.');
  if (!isOpenableFile(name)) throw new PcError(NOT_OPENABLE);
  return name;
}

export interface PcApp { name: string; id: string }

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * Find an installed app by the name the Bot gave. An exact name wins; otherwise the apps whose names contain all
 * the words. One match is used; several are returned so the Bot (or the user) can pick.
 */
export function matchApps(want: string, apps: PcApp[]): { app?: PcApp; candidates: PcApp[] } {
  const w = norm(want);
  if (!w) return { candidates: [] };
  const exact = apps.filter((a) => norm(a.name) === w);
  if (exact.length === 1) return { app: exact[0], candidates: exact };
  const words = w.split(' ');
  const hits = apps.filter((a) => { const n = norm(a.name); return words.every((x) => n.includes(x)); });
  if (!exact.length && hits.length === 1) return { app: hits[0], candidates: hits };
  return { candidates: (exact.length ? exact : hits).slice(0, 15) };
}

export interface PcFile { name: string; data: Buffer }

/** One PC action after checking, ready to send to the desktop app. */
export interface PcRequest {
  action: PcAction;
  app?: string;
  path?: string;
  url?: string;
  title?: string;
  text?: string;
  level?: number;
  mute?: boolean;
  /** A file brought over from the Bot's computer (the desktop app saves it, then opens or prints it). */
  file?: PcFile;
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/**
 * Check a Bot's arguments for one action. `file` stands in for path when the server brought a file over.
 * Throws PcError with a message the Bot can act on.
 */
export function checkPcRequest(args: any, file?: PcFile): PcRequest {
  const action = String(args?.action ?? '') as PcAction;
  if (!PC_ACTIONS.includes(action)) throw new PcError(`Unknown action. Use one of: ${PC_ACTIONS.join(', ')}.`);
  switch (action) {
    case 'open_app': {
      const app = str(args.app, 100);
      if (!app) throw new PcError('Say which app to open (its name, as in the Start menu).');
      return { action, app };
    }
    case 'open': {
      if (file) return { action, file: { name: safeFileName(file.name), data: file.data } };
      if (args.url) return { action, url: checkPcUrl(args.url) };
      return { action, path: checkPcPath(args.path) };
    }
    case 'print': {
      if (file) return { action, file: { name: safeFileName(file.name), data: file.data } };
      const p = checkPcPath(args.path);
      if (!isOpenableFile(p)) throw new PcError('Give a document or picture file to print.');
      return { action, path: p };
    }
    case 'notify': {
      const text = str(args.text, 300);
      if (!text) throw new PcError('Give the notification text.');
      return { action, title: str(args.title, 80) || 'Crewbot', text };
    }
    case 'volume': {
      if (typeof args.mute === 'boolean') return { action, mute: args.mute };
      const level = Number(args.level);
      if (args.level == null || !Number.isFinite(level) || level < 0 || level > 100) throw new PcError('Give a volume level from 0 to 100, or mute true/false.');
      return { action, level: Math.round(level) };
    }
    default:
      return { action };
  }
}

/**
 * What the approval card says: "PC: <what>", where <what> names the PC and, for printing, the file.
 * The card shows the part after "PC: " as "Allow <Bot> to <what>?".
 */
export function pcActionTitle(req: { action: string; path?: string; from_computer?: string }, device: string): string {
  const what = PC_ASK[req.action] ?? req.action.replace(/_/g, ' ');
  const target = req.from_computer || req.path;
  const name = target ? String(target).split(/[\\/]/).pop()!.replace(/: /g, ' ') : '';
  if (req.action === 'print') return `PC: print${name ? ` “${name}”` : ''} on ${device}`;
  return `PC: ${what} (${device})`;
}
