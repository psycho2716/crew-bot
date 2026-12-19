/**
 * PC control: the fixed set of things a Bot may do on the user's own PC (the one running the Crewbot desktop
 * app), and the rules that keep that set fixed. Shared by the server (server/src/agent/pc-control.ts) and the
 * desktop app (apps/desktop/src/pc.ts, bundled by esbuild), so both sides check the same way.
 * No server or Electron imports here.
 *
 * Owner's choices: on 2026-12-18, set actions only; printing and the power actions ask the user first, the rest
 * just happen; turning a PC on from off is out of scope. On 2026-12-19 the owner asked for full screen control
 * (mouse and keyboard, like a Bot's own computer) and for the PC's hardware (a webcam photo, a list of connected
 * devices). Default chosen 2026-12-19, owner not yet asked: screen control asks once, then that Bot may use it for
 * SCREEN_GRANT_MS in turns the user sent; the webcam asks every time. With the mouse and keyboard a Bot can open
 * any program the user can (Win+R, a terminal), so a grant is as strong as running commands as the user.
 * Owner's choices on 2026-12-19 for calling Crewbot up from anywhere (Ctrl+Shift+Space types, holding Ctrl+Alt
 * talks): the primary Bot answers; in a turn started that way, screen actions run without asking (typing a saved
 * key, the webcam and the power actions still ask); the Bot can read the front window's controls through UI
 * Automation, click and fill them by their visible words, and point at things on the screen while it talks.
 */

export const PC_ACTIONS = [
  'status', 'list_apps', 'open_app', 'open', 'print', 'notify', 'screenshot', 'volume',
  'lock', 'sleep', 'restart', 'shutdown', 'cancel_shutdown',
  'click', 'move', 'drag', 'scroll', 'type', 'key', 'cursor', 'devices', 'camera',
  'read_window', 'click_text', 'click_control', 'fill', 'show', 'clear',
] as const;
export type PcAction = (typeof PC_ACTIONS)[number];

/** Mouse and keyboard actions: one approval covers them all, for SCREEN_GRANT_MS. */
export const PC_SCREEN_ACTIONS: ReadonlySet<string> = new Set(['click', 'move', 'drag', 'scroll', 'type', 'key', 'click_text', 'click_control', 'fill']);
/** Policy key for all screen actions, and for the webcam. */
export const PC_SCREEN_KEY = 'pc_control.screen';
export const PC_CAMERA_KEY = 'pc_control.camera';
/** How long one "Allow" lets a Bot use the PC's mouse and keyboard. */
export const SCREEN_GRANT_MS = 30 * 60_000;
/** The desktop-app capability that says it knows the screen and hardware actions (0.2.9 and later). */
export const PC_SCREEN_CAP = 'pc-screen';
/** The capability for reading and acting on windows by their controls, and drawing on the screen (0.3.0 and later). */
export const PC_SUMMON_CAP = 'pc-summon';
/** Most marks one show action draws. */
export const MAX_MARKS = 8;
export const MARK_KINDS = ['point', 'ring', 'frame', 'underline'] as const;
export type MarkKind = (typeof MARK_KINDS)[number];
/** Something to point at: a place in the last screenshot's pixels, or words shown on the screen. */
export interface PcMark { kind: MarkKind; x?: number; y?: number; w?: number; h?: number; text?: string; label?: string }
/** Longest text one type action may send. */
export const MAX_TYPE_CHARS = 4000;

/** Actions that show an Allow / Deny card in the chat first (unless the user chose "always allow" for one). */
export const PC_ASK: Record<string, string> = {
  print: 'print',
  lock: 'lock your PC',
  sleep: 'put your PC to sleep',
  restart: 'restart your PC (open apps close without saving)',
  shutdown: 'shut down your PC (open apps close without saving)',
  click: 'use your PC’s mouse and keyboard for 30 minutes',
  move: 'use your PC’s mouse and keyboard for 30 minutes',
  drag: 'use your PC’s mouse and keyboard for 30 minutes',
  scroll: 'use your PC’s mouse and keyboard for 30 minutes',
  type: 'use your PC’s mouse and keyboard for 30 minutes',
  key: 'use your PC’s mouse and keyboard for 30 minutes',
  click_text: 'use your PC’s mouse and keyboard for 30 minutes',
  click_control: 'use your PC’s mouse and keyboard for 30 minutes',
  fill: 'use your PC’s mouse and keyboard for 30 minutes',
  camera: 'take a photo with your PC’s camera',
};

/** The policy key for one action: screen actions share one, the rest are per action. */
export const pcPolicyKey = (action: string) => (PC_SCREEN_ACTIONS.has(action) ? PC_SCREEN_KEY : action === 'camera' ? PC_CAMERA_KEY : `pc_control.${action}`);

/** Longest side of a PC screenshot, in pixels. Screen actions take coordinates in this picture's pixels. */
export const SHOT_MAX = 1600;

/** The size of the screenshot of a display of `width` x `height`: the frame a Bot's coordinates are in. */
export function shotSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, SHOT_MAX / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * A point in screenshot pixels as fractions of the screen (0 to 1), aimed at the middle of the pixel, so the
 * desktop app can place it on the real screen whatever its resolution and scaling. Throws when off the picture.
 */
export function toFraction(x: number, y: number, shot: { width: number; height: number }): { fx: number; fy: number } {
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= shot.width || y >= shot.height) {
    throw new PcError(`(${x}, ${y}) is off the screen. Use pixels of the last screenshot: x 0 to ${shot.width - 1}, y 0 to ${shot.height - 1}.`);
  }
  return { fx: (x + 0.5) / shot.width, fy: (y + 0.5) / shot.height };
}

/** Windows virtual-key codes for key names. Names follow the Bot computer's computer_key (X11 keysyms) plus common words. */
const VK: Record<string, number> = {
  ctrl: 0x11, control: 0x11, control_l: 0x11, control_r: 0x11, shift: 0x10, shift_l: 0x10, shift_r: 0x10,
  alt: 0x12, alt_l: 0x12, alt_r: 0x12, win: 0x5b, super: 0x5b, super_l: 0x5b, meta: 0x5b, cmd: 0x5b,
  return: 0x0d, enter: 0x0d, kp_enter: 0x0d, tab: 0x09, escape: 0x1b, esc: 0x1b, backspace: 0x08, space: 0x20,
  delete: 0x2e, del: 0x2e, insert: 0x2d, home: 0x24, end: 0x23, page_up: 0x21, prior: 0x21, pageup: 0x21,
  page_down: 0x22, next: 0x22, pagedown: 0x22, left: 0x25, up: 0x26, right: 0x27, down: 0x28,
  caps_lock: 0x14, capslock: 0x14, print: 0x2c, printscreen: 0x2c, menu: 0x5d, pause: 0x13,
  minus: 0xbd, equal: 0xbb, plus: 0xbb, comma: 0xbc, period: 0xbe, slash: 0xbf, backslash: 0xdc, semicolon: 0xba,
  apostrophe: 0xde, bracketleft: 0xdb, bracketright: 0xdd, grave: 0xc0,
  volume_up: 0xaf, volume_down: 0xae, volume_mute: 0xad, media_play_pause: 0xb3,
};
const PUNCT_VK: Record<string, number> = { '-': 0xbd, '=': 0xbb, ',': 0xbc, '.': 0xbe, '/': 0xbf, '\\': 0xdc, ';': 0xba, "'": 0xde, '[': 0xdb, ']': 0xdd, '`': 0xc0 };
/** Keys Windows needs marked "extended" to tell them from their number-pad twins. */
export const EXTENDED_VK: ReadonlySet<number> = new Set([0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2d, 0x2e, 0x5b, 0x5d, 0x2c]);

/** A key combination such as "ctrl+s", "Return" or "alt+F4" as virtual-key codes, pressed in order. Throws on an unknown key. */
export function parseKeys(raw: unknown): number[] {
  const combo = String(raw ?? '').trim();
  if (!combo || combo.length > 60) throw new PcError('Give the keys to press, like "Return", "ctrl+s" or "alt+tab".');
  const parts = combo === '+' ? ['+'] : combo.split('+').map((k) => k.trim()).filter(Boolean);
  if (!parts.length || parts.length > 5) throw new PcError('Give one key, or up to five joined with "+", like "ctrl+shift+t".');
  return parts.map((k) => {
    const low = k.toLowerCase();
    if (/^[a-z0-9]$/.test(low)) return low.toUpperCase().charCodeAt(0);
    const f = low.match(/^f([1-9]|1[0-9]|2[0-4])$/);
    if (f) return 0x6f + Number(f[1]);
    if (PUNCT_VK[k] != null) return PUNCT_VK[k];
    const vk = VK[low];
    if (vk == null) throw new PcError(`Unknown key “${k}”. Use names like Return, Tab, Escape, BackSpace, Delete, Up, Page_Down, F5, ctrl, shift, alt, win, or a letter or digit.`);
    return vk;
  });
}

/** Every virtual key parseKeys can produce: the desktop app accepts only these when it checks a request again. */
const KNOWN_VKS: ReadonlySet<number> = new Set([
  ...Object.values(VK), ...Object.values(PUNCT_VK),
  ...Array.from({ length: 26 }, (_, i) => 0x41 + i), ...Array.from({ length: 10 }, (_, i) => 0x30 + i),
  ...Array.from({ length: 24 }, (_, i) => 0x70 + i),
]);

/**
 * Keys for a key action: a name like "ctrl+s" from a Bot, or the key codes the server already worked out, which
 * is what the desktop app receives and checks again.
 */
function keysOf(args: any): number[] {
  if (args.keys == null && Array.isArray(args.vks)) {
    const vks = args.vks;
    if (!vks.length || vks.length > 5 || !vks.every((v: unknown) => typeof v === 'number' && KNOWN_VKS.has(v))) {
      throw new PcError('Those keys aren’t allowed.');
    }
    return [...vks];
  }
  return parseKeys(args.keys);
}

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
  /** Screen actions: a point in the last screenshot's pixels (to: the drag's end). */
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  button?: 'left' | 'right' | 'middle';
  double?: boolean;
  direction?: 'up' | 'down' | 'left' | 'right';
  amount?: number;
  /** type: the text (the server has already filled in $SECRET names). key: the virtual-key codes. */
  vks?: number[];
  /** camera: which camera, by part of its name. */
  camera?: string;
  /** fill: the field, by its label, placeholder or name as shown. */
  field?: string;
  /** click_text: words near the one to click, when the same words appear more than once. */
  near?: string;
  /** click_control: the control's number from the last read_window. */
  id?: number;
  /** show: what to point at, a caption, and how long it stays. */
  marks?: PcMark[];
  say?: string;
  seconds?: number;
}

const int = (v: unknown, what: string): number => {
  const n = Number(v);
  if (v == null || v === '' || !Number.isInteger(n) || n < 0 || n > 20_000) throw new PcError(`Give ${what} as a whole number of pixels from the last screenshot.`);
  return n;
};

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

function checkMark(m: any): PcMark {
  const kind = String(m?.kind ?? '') as MarkKind;
  if (!MARK_KINDS.includes(kind)) throw new PcError(`Each mark's kind is ${MARK_KINDS.join(', ')}.`);
  const label = str(m.label, 60);
  const extra = label ? { label } : {};
  const text = str(m.text, 150);
  if (text) return { kind, text, ...extra };
  const at = { x: int(m.x, 'the mark’s x'), y: int(m.y, 'the mark’s y') };
  if (kind === 'point' && m.w == null && m.h == null) return { kind, ...at, ...extra };
  const w = int(m.w, 'the mark’s w'), h = int(m.h, 'the mark’s h');
  if (w < 1 || h < 1) throw new PcError('A mark’s w and h are at least 1 pixel.');
  return { kind, ...at, w, h, ...extra };
}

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
    case 'click': {
      const button = args.button == null ? 'left' : String(args.button);
      if (button !== 'left' && button !== 'right' && button !== 'middle') throw new PcError('button is left, right or middle.');
      return { action, x: int(args.x, 'x'), y: int(args.y, 'y'), button, double: args.double === true };
    }
    case 'move':
      return { action, x: int(args.x, 'x'), y: int(args.y, 'y') };
    case 'drag':
      // to_x/to_y from a Bot; toX/toY when the desktop app checks the server's request again.
      return { action, x: int(args.x, 'x'), y: int(args.y, 'y'), toX: int(args.to_x ?? args.toX, 'to_x'), toY: int(args.to_y ?? args.toY, 'to_y') };
    case 'scroll': {
      const direction = String(args.direction ?? '');
      if (!['up', 'down', 'left', 'right'].includes(direction)) throw new PcError('direction is up, down, left or right.');
      const amount = args.amount == null ? 3 : Number(args.amount);
      if (!Number.isInteger(amount) || amount < 1 || amount > 30) throw new PcError('amount is how many wheel steps, 1 to 30.');
      return { action, x: int(args.x, 'x'), y: int(args.y, 'y'), direction: direction as PcRequest['direction'], amount };
    }
    case 'type': {
      const text = typeof args.text === 'string' ? args.text.replace(/\r\n?/g, '\n') : '';
      if (!text) throw new PcError('Give the text to type.');
      if (text.length > MAX_TYPE_CHARS) throw new PcError(`That’s ${text.length} characters; type at most ${MAX_TYPE_CHARS} at a time.`);
      return { action, text };
    }
    case 'key':
      return { action, vks: keysOf(args) };
    case 'click_text': {
      const text = str(args.text, 150);
      if (!text) throw new PcError('Give the words shown on the thing to click, like "Save" or "Sign in".');
      const near = str(args.near, 150);
      return near ? { action, text, near } : { action, text };
    }
    case 'click_control': {
      const id = Number(args.id);
      if (!Number.isInteger(id) || id < 1 || id > 2000) throw new PcError('Give id: the control’s number from your last read_window.');
      return { action, id };
    }
    case 'fill': {
      const field = str(args.field, 150);
      if (!field) throw new PcError('Give field: the label, placeholder or name of the box to fill, as shown on the screen.');
      const text = typeof args.text === 'string' ? args.text.replace(/\r\n?/g, '\n') : '';
      if (text.length > MAX_TYPE_CHARS) throw new PcError(`That’s ${text.length} characters; fill at most ${MAX_TYPE_CHARS} at a time.`);
      return { action, field, text };
    }
    case 'show': {
      const raw = Array.isArray(args.marks) ? args.marks : [];
      if (!raw.length || raw.length > MAX_MARKS) throw new PcError(`Give marks: 1 to ${MAX_MARKS} things to point at.`);
      const marks = raw.map(checkMark);
      const say = str(args.say, 200);
      const secs = args.seconds == null ? 15 : Number(args.seconds);
      if (!Number.isFinite(secs) || secs < 2 || secs > 60) throw new PcError('seconds is 2 to 60.');
      return { action, marks, ...(say ? { say } : {}), seconds: Math.round(secs) };
    }
    case 'camera': {
      const camera = str(args.camera, 80);
      return camera ? { action, camera } : { action };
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
