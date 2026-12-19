import { BrowserWindow, screen } from 'electron';
import path from 'node:path';
import type { MarkKind } from '../../../server/src/box/pc-core';

/**
 * The layer a Bot points on: a transparent, click-through window over the primary screen that draws rings, frames,
 * underlines and arrows where the Bot says, with short labels and a caption. It never takes focus or clicks, and it
 * is left out of screen captures, so the Bot's next screenshot shows the user's screen without its own marks.
 * The Crewbot mascot (buddy.ts, static/buddy.js) is drawn on the same layer, so the window shows while either the
 * marks or the mascot are up.
 */

const PAGE = path.join(__dirname, '..', 'static', 'overlay.html');
const PRELOAD = path.join(__dirname, 'overlay-preload.js');

/** A mark ready to draw: its box as fractions of the primary screen. */
export interface OverlayMark { kind: MarkKind; box: [number, number, number, number]; label?: string }

let win: BrowserWindow | null = null;
let loaded: Promise<void> | null = null;
let hideTimer: NodeJS.Timeout | null = null;
let ready = false;
let marksUp = false;
let buddyUp = false;

function syncVisible() {
  if (!win || win.isDestroyed()) return;
  if (marksUp || buddyUp) { if (!win.isVisible()) win.showInactive(); } else win.hide();
}

function overlayWindow(): Promise<BrowserWindow> {
  const b = screen.getPrimaryDisplay().bounds;
  if (win && !win.isDestroyed()) {
    win.setBounds(b);
    return loaded!.then(() => win!);
  }
  win = new BrowserWindow({
    ...b, show: false, frame: false, transparent: true, resizable: false, movable: false, focusable: false,
    skipTaskbar: true, hasShadow: false, alwaysOnTop: true, fullscreenable: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, preload: PRELOAD },
  });
  win.setIgnoreMouseEvents(true);
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setContentProtection(true);
  win.on('closed', () => { win = null; loaded = null; ready = false; });
  ready = false;
  loaded = win.loadFile(PAGE).then(() => { ready = true; });
  return loaded.then(() => win!);
}

export const overlay = {
  async show(marks: OverlayMark[], say: string | undefined, seconds: number) {
    const w = await overlayWindow();
    // JSON is a JavaScript literal: the page gets the marks as data, never as code.
    await w.webContents.executeJavaScript(`window.drawMarks(${JSON.stringify({ marks, say, seconds })})`);
    marksUp = true;
    syncVisible();
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => { marksUp = false; syncVisible(); }, seconds * 1000 + 600);
  },
  async clear() {
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    marksUp = false;
    if (!win || win.isDestroyed()) return;
    await win.webContents.executeJavaScript('window.clearMarks()').catch(() => {});
    syncVisible();
  },
  /** Keep the layer up for the mascot (or let it go once the marks are gone too). Loads the page if needed. */
  async holdForBuddy(on: boolean) {
    buddyUp = on;
    if (on) await overlayWindow();
    syncVisible();
  },
  /** A message for the mascot's page; dropped while the page isn't loaded. */
  toBuddy(msg: unknown) {
    if (ready && win && !win.isDestroyed()) win.webContents.send('overlay:buddy', msg);
  },
  /** The screen the layer covers, in screen coordinates (the primary display). */
  bounds() { return screen.getPrimaryDisplay().bounds; },
  destroy() { if (win && !win.isDestroyed()) win.destroy(); },
};
