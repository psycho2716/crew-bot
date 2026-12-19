import { BrowserWindow, globalShortcut, ipcMain, screen, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { buddy, isBuddyMood } from './buddy';
import { uia } from './pc-uia';
import { startKeyWatcher, type FrontWindow, type KeyWatcher, type TalkEvent } from './summon-keys';

/**
 * Call Crewbot from anywhere: a small bar that floats over whatever app the user is in.
 *   - Hold Ctrl+Alt to talk; let go to send (summon-keys.ts reads the keys). The bar shows without taking focus,
 *     so the user's app stays in front and the Bot sees what they see.
 *   - Ctrl+Shift+Space opens the bar to type; again (or Esc) hides it.
 * The bar is the hosted web app's summon page (web/src/summon), signed in with the same cookie as the main window,
 * and it talks to the user's primary Bot ("chief of staff"); the conversation also shows in the app.
 * Messages sent from it are "summoned": the Bot is told which app and window the user is in, and may act on the
 * screen without an approval card (typing saved keys, the webcam and power actions still ask).
 */

const TYPE_SHORTCUT = 'Control+Shift+Space';
const WIDTH = 600;
const MIN_HEIGHT = 64;
const MAX_HEIGHT = 560;
const MARGIN = 28;

export interface SummonDeps {
  serverUrl: () => string;
  isServerPage: (url: string) => boolean;
  openExternal: (url: string) => void;
  preload: string;
  icon: string;
  /** The key watcher gave up: show why (the tray). */
  onProblem: (why: string) => void;
}

type Mode = 'type' | 'talk';
/** What the bar's page gets: the bar opening (and over which window), or the talk key let go. */
type SummonEvent =
  | { type: 'open'; mode: Mode; app?: string; title?: string }
  | { type: 'talk'; state: 'up' | 'cancel' };

let deps: SummonDeps | null = null;
let bar: BrowserWindow | null = null;
let watcher: KeyWatcher | null = null;
let height = MIN_HEIGHT;
let shortcutOk = false;
/** The window the bar was opened over, for the page to send with the message. */
let openedOver: FrontWindow | null = null;

function place() {
  if (!bar) return;
  const at = screen.getCursorScreenPoint();
  const area = screen.getDisplayNearestPoint(at).workArea;
  bar.setBounds({
    x: Math.round(area.x + (area.width - WIDTH) / 2),
    y: Math.round(area.y + area.height - height - MARGIN),
    width: WIDTH, height,
  });
}

function barUrl() { return `${deps!.serverUrl()}/#summon`; }

function ensureBar(): BrowserWindow {
  if (bar && !bar.isDestroyed()) {
    // The server address may have changed since the bar was made.
    if (!deps!.isServerPage(bar.webContents.getURL())) bar.loadURL(barUrl());
    return bar;
  }
  bar = new BrowserWindow({
    width: WIDTH, height, show: false, frame: false, transparent: true, resizable: false, maximizable: false,
    minimizable: false, fullscreenable: false, skipTaskbar: true, hasShadow: false, alwaysOnTop: true, icon: deps!.icon,
    title: 'Crewbot',
    webPreferences: {
      preload: deps!.preload, contextIsolation: true, sandbox: true, nodeIntegration: false,
      // Keep listening for replies and playing speech while it's in the background.
      backgroundThrottling: false,
    },
  });
  bar.setAlwaysOnTop(true, 'pop-up-menu');
  // Left out of screen captures, so the Bot's screenshots show the user's app, not the bar over it.
  bar.setContentProtection(true);
  bar.setVisibleOnAllWorkspaces(true);
  bar.webContents.on('will-navigate', (e, url) => {
    if (deps!.isServerPage(url)) return;
    e.preventDefault();
    deps!.openExternal(url);
  });
  bar.webContents.setWindowOpenHandler(({ url }) => { deps!.openExternal(url); return { action: 'deny' }; });
  // The mascot by the pointer comes out while the bar is up (buddy.ts).
  bar.on('show', () => buddy.barShown(true));
  bar.on('hide', () => buddy.barShown(false));
  bar.on('closed', () => { bar = null; buddy.barShown(false); });
  bar.loadURL(barUrl());
  return bar;
}

function send(ev: SummonEvent) {
  const w = ensureBar();
  const go = () => w.webContents.send('summon:event', ev);
  if (w.webContents.isLoading()) w.webContents.once('did-finish-load', go);
  else go();
}

function open(mode: Mode) {
  ensureBar();
  openedOver = watcher?.lastWindow() ?? null;
  place();
  if (mode === 'talk') bar!.showInactive();
  else {
    bar!.show();
    bar!.focus();
    // Keyboard focus into the page too, so typing goes straight into the box.
    bar!.webContents.focus();
  }
  send({ type: 'open', mode, ...(openedOver ? { app: openedOver.app, title: openedOver.title } : {}) });
}

function hide() {
  if (bar && !bar.isDestroyed()) bar.hide();
}

function onTalk(e: TalkEvent) {
  if (e === 'down') open('talk');
  else if (bar?.isVisible()) send({ type: 'talk', state: e });
}

function toggleTyping() {
  if (bar?.isVisible() && bar.isFocused()) hide();
  else open('type');
}

// ---------- IPC from the bar's page only ----------

const fromBar = (e: IpcMainEvent | IpcMainInvokeEvent) =>
  !!bar && !bar.isDestroyed() && e.sender === bar.webContents && deps!.isServerPage(e.senderFrame?.url ?? '');

function listen() {
  ipcMain.on('summon:hide', (e) => { if (fromBar(e)) hide(); });
  ipcMain.on('summon:height', (e, h: unknown) => {
    if (!fromBar(e) || typeof h !== 'number' || !Number.isFinite(h)) return;
    height = Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, h)));
    const b = bar!.getBounds();
    // Grow upwards: the bar's bottom edge stays put.
    bar!.setBounds({ x: b.x, y: b.y + b.height - height, width: WIDTH, height });
  });
  // What Crewbot is doing, for the mascot's face: one of a few words, nothing else is accepted.
  ipcMain.on('summon:buddy', (e, mood: unknown) => { if (fromBar(e) && isBuddyMood(mood)) buddy.setMood(mood); });
  ipcMain.handle('summon:status', (e) => (fromBar(e) ? { shortcut: shortcutOk ? TYPE_SHORTCUT : null, talk: 'Ctrl+Alt' } : null));
}

// ---------- on and off ----------

export const summon = {
  /** Call once, after the app is ready. */
  init(d: SummonDeps) {
    deps = d;
    listen();
    uia.trackWindow(() => watcher?.lastWindow()?.hwnd ?? 0);
  },
  /** Turn the shortcuts on or off (the tray's "Call Crewbot from anywhere"). Returns a problem to show, if any. */
  setEnabled(on: boolean): string | null {
    if (!on) {
      watcher?.stop();
      watcher = null;
      if (shortcutOk) globalShortcut.unregister(TYPE_SHORTCUT);
      shortcutOk = false;
      hide();
      return null;
    }
    watcher ??= startKeyWatcher(onTalk, (why) => { watcher = null; deps!.onProblem(why); });
    if (!shortcutOk) shortcutOk = globalShortcut.register(TYPE_SHORTCUT, toggleTyping);
    return shortcutOk ? null : 'Ctrl+Shift+Space is taken by another app; hold Ctrl+Alt to talk still works.';
  },
  shutdown() {
    watcher?.stop();
    watcher = null;
    globalShortcut.unregisterAll();
    if (bar && !bar.isDestroyed()) bar.destroy();
  },
};
