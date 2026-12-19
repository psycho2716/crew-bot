import { BrowserWindow, screen } from 'electron';
import path from 'node:path';
import type { MarkKind } from '../../../server/src/box/pc-core';

/**
 * The layer a Bot points on: a transparent, click-through window over the primary screen that draws rings, frames,
 * underlines and arrows where the Bot says, with short labels and a caption. It never takes focus or clicks, and it
 * is left out of screen captures, so the Bot's next screenshot shows the user's screen without its own marks.
 */

const PAGE = path.join(__dirname, '..', 'static', 'overlay.html');

/** A mark ready to draw: its box as fractions of the primary screen. */
export interface OverlayMark { kind: MarkKind; box: [number, number, number, number]; label?: string }

let win: BrowserWindow | null = null;
let loaded: Promise<void> | null = null;
let hideTimer: NodeJS.Timeout | null = null;

function overlayWindow(): Promise<BrowserWindow> {
  const b = screen.getPrimaryDisplay().bounds;
  if (win && !win.isDestroyed()) {
    win.setBounds(b);
    return loaded!.then(() => win!);
  }
  win = new BrowserWindow({
    ...b, show: false, frame: false, transparent: true, resizable: false, movable: false, focusable: false,
    skipTaskbar: true, hasShadow: false, alwaysOnTop: true, fullscreenable: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  win.setIgnoreMouseEvents(true);
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setContentProtection(true);
  win.on('closed', () => { win = null; loaded = null; });
  loaded = win.loadFile(PAGE);
  return loaded.then(() => win!);
}

export const overlay = {
  async show(marks: OverlayMark[], say: string | undefined, seconds: number) {
    const w = await overlayWindow();
    // JSON is a JavaScript literal: the page gets the marks as data, never as code.
    await w.webContents.executeJavaScript(`window.drawMarks(${JSON.stringify({ marks, say, seconds })})`);
    w.showInactive();
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => { if (win && !win.isDestroyed()) win.hide(); }, seconds * 1000 + 600);
  },
  async clear() {
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    if (!win || win.isDestroyed()) return;
    await win.webContents.executeJavaScript('window.clearMarks()').catch(() => {});
    win.hide();
  },
  destroy() { if (win && !win.isDestroyed()) win.destroy(); },
};
