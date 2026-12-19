import { screen } from 'electron';
import { overlay } from './pc-overlay';

/**
 * The Crewbot mascot by the pointer: it pops out beside the cursor when the summon bar opens, keeps the user
 * company while Crewbot listens, thinks, speaks or works on this PC, flies over to whatever a Bot points at, and
 * leaves when it's all done. It is drawn on the click-through overlay (static/buddy.js), so it never takes clicks
 * or focus and stays out of screenshots.
 *
 * This decides when it shows and feeds it the pointer about 60 times a second, but only while it's up.
 */

export type BuddyMood = 'idle' | 'listening' | 'thinking' | 'speaking' | 'working';
const MOODS: readonly BuddyMood[] = ['idle', 'listening', 'thinking', 'speaking', 'working'];

const POLL_MS = 16;
/** It stays this long after the last thing a Bot did on the PC. */
const LINGER_MS = 4000;
/** Time for its exit before the layer may hide. */
const EXIT_MS = 700;

let enabled = true;
let barOpen = false;
let mood: BuddyMood = 'idle';
let busyUntil = 0;
let on = false;
let poll: NodeJS.Timeout | null = null;
let recheck: NodeJS.Timeout | null = null;
let offTimer: NodeJS.Timeout | null = null;
let lastCursor = '';
/** On, and the page has been told so: until then a point or tap waits here. */
let shown = false;
let pending: object | null = null;

export const isBuddyMood = (v: unknown): v is BuddyMood => typeof v === 'string' && (MOODS as readonly string[]).includes(v);

function wanted() {
  return enabled && (barOpen || mood !== 'idle' || Date.now() < busyUntil);
}

function feed() {
  const p = screen.getCursorScreenPoint();
  const b = overlay.bounds();
  const inside = p.x >= b.x && p.y >= b.y && p.x < b.x + b.width && p.y < b.y + b.height;
  const key = `${p.x},${p.y},${inside}`;
  if (key === lastCursor) return;
  lastCursor = key;
  overlay.toBuddy({ t: 'cursor', x: p.x - b.x, y: p.y - b.y, inside });
}

async function start() {
  on = true;
  if (offTimer) { clearTimeout(offTimer); offTimer = null; }
  await overlay.holdForBuddy(true);
  if (!on) return;
  lastCursor = '';
  feed();
  overlay.toBuddy({ t: 'on', mood });
  shown = true;
  if (pending) { overlay.toBuddy(pending); pending = null; }
  poll ??= setInterval(feed, POLL_MS);
}

function stop() {
  on = false;
  shown = false;
  pending = null;
  if (poll) { clearInterval(poll); poll = null; }
  overlay.toBuddy({ t: 'off' });
  if (offTimer) clearTimeout(offTimer);
  offTimer = setTimeout(() => { offTimer = null; if (!on) void overlay.holdForBuddy(false); }, EXIT_MS);
}

function update() {
  const want = wanted();
  if (want && !on) void start();
  else if (!want && on) stop();
  if (recheck) { clearTimeout(recheck); recheck = null; }
  const left = busyUntil - Date.now();
  if (on && left > 0) recheck = setTimeout(update, left + 50);
}

function send(msg: object) {
  if (shown) overlay.toBuddy(msg);
  else pending = msg;
}

/** Fractions of the primary screen (as the PC tools use) to a point on the overlay. */
function toPoint(fx: number, fy: number) {
  const b = overlay.bounds();
  return { x: fx * b.width, y: fy * b.height };
}

export const buddy = {
  /** The tray's "Show Crewbot by the pointer". */
  setEnabled(v: boolean) { enabled = v; update(); },
  /** The summon bar opened or closed. */
  barShown(open: boolean) { barOpen = open; update(); },
  /** What Crewbot is doing, from the summon bar. */
  setMood(m: BuddyMood) {
    if (m === mood) return;
    mood = m;
    if (on) overlay.toBuddy({ t: 'mood', mood });
    update();
  },
  /** A Bot did something on this PC: show up, and stay a little while. */
  working() { busyUntil = Math.max(busyUntil, Date.now() + LINGER_MS); update(); },
  /** Fly beside a spot a Bot points at (fractions of the primary screen) for a few seconds. */
  pointAt(fx: number, fy: number, seconds: number) {
    const ms = Math.min(15, Math.max(1, seconds)) * 1000;
    busyUntil = Math.max(busyUntil, Date.now() + ms);
    update();
    send({ t: 'point', ...toPoint(fx, fy), ms });
  },
  /** A Bot clicked here: a quick hop over and a press. */
  tapAt(fx: number, fy: number) {
    buddy.working();
    send({ t: 'tap', ...toPoint(fx, fy) });
  },
  shutdown() {
    enabled = false;
    if (poll) { clearInterval(poll); poll = null; }
    if (recheck) { clearTimeout(recheck); recheck = null; }
    if (offTimer) { clearTimeout(offTimer); offTimer = null; }
    on = false;
    shown = false;
  },
};
