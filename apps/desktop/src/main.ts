import { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, session, shell, type IpcMainInvokeEvent, type Rectangle } from 'electron';
import { autoUpdater } from 'electron-updater';
import { startComputerHost, type HostState } from './host';
import { runPcAction } from './pc';
import { input } from './pc-input';
import { overlay } from './pc-overlay';
import { uia } from './pc-uia';
import { buddy } from './buddy';
import { summon } from './summon';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Crewbot desktop app (Windows first). The window shows the hosted Crewbot web app, so the desktop and the browser
 * always run the same version. The app adds a tray icon, start-with-Windows, a system-browser sign-in (Google
 * refuses sign-in inside app windows) and automatic updates.
 * It also hosts the user's local Bot computers (Docker on this PC) for a server in the cloud: see host.ts.
 * And it lets the user call their primary Bot from any app: hold Ctrl+Alt to talk, Ctrl+Shift+Space to type (summon.ts).
 */

declare const __DEFAULT_SERVER_URL__: string;

const STATIC = path.join(__dirname, '..', 'static');
const ICON = path.join(STATIC, 'icon.png');

// ---------- settings ----------

interface Config { serverUrl?: string; closeToTray?: boolean; hostComputers?: boolean; pcControl?: boolean; summon?: boolean; buddy?: boolean; bounds?: Rectangle }
const configFile = () => path.join(app.getPath('userData'), 'config.json');
let config: Config = {};
function loadConfig() {
  try { config = JSON.parse(fs.readFileSync(configFile(), 'utf8')); } catch { config = {}; }
}
function saveConfig() {
  try { fs.mkdirSync(path.dirname(configFile()), { recursive: true }); fs.writeFileSync(configFile(), JSON.stringify(config, null, 2)); } catch (e) { console.warn('[config] save failed', e); }
}

function normalizeUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.origin;
  } catch { return null; }
}
const serverUrl = () => normalizeUrl(config.serverUrl ?? '') ?? normalizeUrl(__DEFAULT_SERVER_URL__) ?? 'http://localhost:8787';
const closeToTray = () => config.closeToTray !== false;
const hostComputers = () => config.hostComputers !== false;
/** "Let Bots use this PC": off until the user turns it on (Bots then open apps, print, lock, restart, use the mouse and keyboard and the webcam… on this PC). */
const pcControl = () => config.pcControl === true;
/** "Call Crewbot from anywhere": on unless turned off. */
const summonOn = () => config.summon !== false;
/** The Crewbot mascot by the pointer while Crewbot listens or works (buddy.ts). On unless turned off in the tray. */
const buddyOn = () => config.buddy !== false;
let summonProblem: string | null = null;
/** The connection to the server is needed for either job. */
const hostWanted = () => hostComputers() || pcControl();
/** Apply a change to either tray setting: the server learns of it in a fresh hello. */
function applyHostSettings() {
  const want = hostWanted();
  if (want && host.state().kind !== 'off') host.reconnect();
  else host.setEnabled(want);
}
const isServerPage = (url: string) => { try { return new URL(url).origin === serverUrl(); } catch { return false; } };
const isSetupPage = (url: string) => url.startsWith('file://') && url.includes('/static/');

// ---------- window ----------

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
/** Set after an app connection (OAuth) was handed to the system browser: refresh the app when the window comes back. */
let externalAuthPending = false;

function showSetup(reason: 'offline' | 'settings', detail = '') {
  win?.loadFile(path.join(STATIC, 'setup.html'), { query: { reason, detail, server: serverUrl() } });
}

function openExternal(url: string) {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
}

function createWindow(startHidden: boolean) {
  const b = config.bounds;
  win = new BrowserWindow({
    x: b?.x, y: b?.y, width: b?.width ?? 1280, height: b?.height ?? 820, minWidth: 900, minHeight: 600,
    show: false, backgroundColor: '#141414', icon: ICON, autoHideMenuBar: true, title: 'Crewbot',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: true },
  });
  win.once('ready-to-show', () => { if (!startHidden) win?.show(); });
  win.loadURL(serverUrl());

  win.webContents.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3 /* aborted by a new navigation */) return;
    if (isServerPage(url)) showSetup('offline', description);
  });

  // The window only shows Crewbot itself; anything else opens in the browser.
  win.webContents.on('will-navigate', (e, url) => {
    if (isServerPage(url) || isSetupPage(url)) return;
    e.preventDefault();
    openExternal(url);
  });

  // Popups: Crewbot's own pages open in a plain window (attachments, the screen viewer). App connections
  // (OAuth) start as a blank popup and then go to the provider: those move to the system browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url === 'about:blank' || url === '' || isServerPage(url)) {
      return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, icon: ICON, webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } } };
    }
    // A popup to another site is an app connection (OAuth) or a link: refresh connections when the user comes back.
    externalAuthPending = true;
    openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('did-create-window', (child) => {
    child.webContents.on('will-navigate', (e, url) => {
      if (isServerPage(url)) return;
      e.preventDefault();
      externalAuthPending = true;
      openExternal(url);
      child.close();
    });
  });

  win.on('focus', () => {
    if (!externalAuthPending || !win || !isServerPage(win.webContents.getURL())) return;
    externalAuthPending = false;
    // Same message the OAuth callback page posts: the app reloads its connections.
    win.webContents.executeJavaScript(`window.postMessage({ type: 'teammates-connected' }, location.origin)`).catch(() => {});
  });

  win.on('close', (e) => {
    if (win) { config.bounds = win.getNormalBounds(); saveConfig(); }
    if (!quitting && closeToTray()) { e.preventDefault(); win?.hide(); }
  });
  win.on('closed', () => { win = null; });
}

function showWindow() {
  if (!win) createWindow(false);
  if (win?.isMinimized()) win.restore();
  win?.show();
  win?.focus();
}

/**
 * Bring the window in front of the browser after signing in there. Windows doesn't let a background app take the
 * foreground with focus() alone (it only flashes the taskbar), so the window is made topmost for a moment.
 */
function bringToFront() {
  showWindow();
  if (!win) return;
  win.setAlwaysOnTop(true);
  win.moveTop();
  win.focus();
  setTimeout(() => win?.setAlwaysOnTop(false), 300);
}

// ---------- Computer Host: Bot computers in Docker on this PC ----------

const SESSION_COOKIE = 'teammates_session';
let lastSessionValue = '';
const host = startComputerHost({
  serverUrl,
  sessionCookie: async () => {
    const [c] = await session.defaultSession.cookies.get({ url: serverUrl(), name: SESSION_COOKIE });
    return c ? `${c.name}=${c.value}` : null;
  },
  buildDir: app.isPackaged ? path.join(process.resourcesPath, 'docker-desktop') : path.join(__dirname, '..', '..', '..', 'docker', 'desktop'),
  version: app.getVersion(),
  onState: () => buildTray(),
  hosting: hostComputers,
  pcEnabled: pcControl,
  runPc: (req) => runPcAction(req, { hosting: hostComputers() }),
});

function hostLabel(s: HostState): string {
  switch (s.kind) {
    case 'off': return 'Bot computers: off on this PC';
    case 'signed-out': return 'Bot computers: sign in to host them here';
    case 'connecting': return 'Bot computers: connecting…';
    case 'replaced': return 'Bot computers: another PC is hosting them';
    case 'error': return `Bot computers: ${s.message}`;
    case 'online': return s.docker.ok ? 'Bot computers: hosted on this PC' : 'Bot computers: start Docker Desktop to host them';
  }
}

// ---------- tray ----------

function buildTray() {
  if (!tray) {
    tray = new Tray(nativeImage.createFromPath(path.join(STATIC, 'tray.png')));
    tray.on('click', showWindow);
  }
  tray.setToolTip('Crewbot');
  const login = app.getLoginItemSettings();
  const hs = host.state();
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Crewbot', click: showWindow },
    { type: 'separator' },
    { label: hostLabel(hs), enabled: false },
    ...(hs.kind === 'replaced' ? [{ label: 'Host Bot computers on this PC instead', click: () => host.reconnect(true) }] : []),
    { label: 'Run Bot computers on this PC', type: 'checkbox', checked: hostComputers(), click: (i) => { config.hostComputers = i.checked; saveConfig(); applyHostSettings(); buildTray(); } },
    { label: 'Let Bots use this PC', type: 'checkbox', checked: pcControl(), click: (i) => { config.pcControl = i.checked; saveConfig(); applyHostSettings(); buildTray(); } },
    { label: 'Call Crewbot from anywhere (hold Ctrl+Alt to talk, Ctrl+Shift+Space to type)', type: 'checkbox', checked: summonOn(), click: (i) => { config.summon = i.checked; saveConfig(); summonProblem = summon.setEnabled(i.checked); buildTray(); } },
    ...(summonOn() && summonProblem ? [{ label: summonProblem, enabled: false }] : []),
    { label: 'Show Crewbot by the pointer while it listens or works', type: 'checkbox', checked: buddyOn(), click: (i) => { config.buddy = i.checked; saveConfig(); buddy.setEnabled(i.checked); } },
    { type: 'separator' },
    { label: 'Start with Windows', type: 'checkbox', checked: login.openAtLogin, click: (i) => { app.setLoginItemSettings({ openAtLogin: i.checked, args: ['--hidden'] }); } },
    { label: 'Keep running when the window is closed', type: 'checkbox', checked: closeToTray(), click: (i) => { config.closeToTray = i.checked; saveConfig(); } },
    { label: 'Server address…', click: () => { showWindow(); showSetup('settings'); } },
    { label: 'Check for updates', click: () => checkForUpdates(true) },
    { type: 'separator' },
    { label: 'Quit Crewbot', click: () => { quitting = true; app.quit(); } },
  ]));
}

// ---------- updates ----------

async function checkForUpdates(manual: boolean) {
  if (!app.isPackaged) {
    if (manual) dialog.showMessageBox({ type: 'info', message: 'Updates are checked in the installed app only.' });
    return;
  }
  try {
    const r = await autoUpdater.checkForUpdatesAndNotify();
    if (manual && !r?.isUpdateAvailable) dialog.showMessageBox({ type: 'info', message: `Crewbot ${app.getVersion()} is the latest version.` });
  } catch (e: any) {
    console.warn('[update]', e?.message ?? e);
    if (manual) dialog.showMessageBox({ type: 'warning', message: 'Couldn’t check for updates.', detail: String(e?.message ?? e).slice(0, 300) });
  }
}

// ---------- sign-in through the system browser ----------

let signingIn: Promise<void> | null = null;
async function signInWithBrowser(): Promise<void> {
  const base = serverUrl();
  const post = (p: string, body: unknown) => fetch(`${base}/api/auth/desktop/${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const start = await post('start', { device: os.hostname() });
  if (!start.ok) throw new Error('Couldn’t start sign-in. Check the server address.');
  const { code, secret, url, expiresInMs } = await start.json() as { code: string; secret: string; url: string; expiresInMs: number };
  if (!/^https?:\/\//i.test(url)) throw new Error('The server sent an unexpected sign-in address.');
  await shell.openExternal(url);
  const until = Date.now() + (expiresInMs || 600_000);
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 2000));
    const r = await post('claim', { code, secret }).catch(() => null);
    if (!r || r.status === 202) continue;
    if (!r.ok) throw new Error('Sign-in expired. Try again.');
    const { cookie } = await r.json() as { cookie: { name: string; value: string; maxAgeSec: number } };
    await session.defaultSession.cookies.set({
      url: base, name: cookie.name, value: cookie.value, path: '/', httpOnly: true,
      secure: base.startsWith('https://'), sameSite: 'lax', expirationDate: Math.floor(Date.now() / 1000) + cookie.maxAgeSec,
    });
    bringToFront();
    return;
  }
  throw new Error('Sign-in timed out. Try again.');
}

// ---------- IPC (checked against the page that sends it) ----------

const fromServer = (e: IpcMainInvokeEvent) => isServerPage(e.senderFrame?.url ?? '');
const fromSetup = (e: IpcMainInvokeEvent) => isSetupPage(e.senderFrame?.url ?? '');

ipcMain.handle('desktop:sign-in-browser', async (e) => {
  if (!fromServer(e)) throw new Error('not allowed');
  signingIn ??= signInWithBrowser().finally(() => { signingIn = null; });
  return signingIn;
});
ipcMain.on('desktop:version', (e) => { e.returnValue = app.getVersion(); });
ipcMain.handle('setup:get', (e) => (fromSetup(e) ? { serverUrl: serverUrl(), version: app.getVersion() } : null));
ipcMain.handle('setup:save', (e, raw: string) => {
  if (!fromSetup(e)) throw new Error('not allowed');
  const url = normalizeUrl(String(raw ?? ''));
  if (!url) throw new Error('Enter a web address that starts with https:// (or http:// for a server on this PC).');
  config.serverUrl = url;
  saveConfig();
  win?.loadURL(url);
  host.reconnect();
});
ipcMain.handle('setup:retry', (e) => { if (fromSetup(e)) win?.loadURL(serverUrl()); });

// ---------- start ----------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app.setAppUserModelId('com.crewbot.desktop');
  app.whenReady().then(() => {
    loadConfig();
    createWindow(process.argv.includes('--hidden'));
    summon.init({ serverUrl, isServerPage, openExternal, preload: path.join(__dirname, 'preload.js'), icon: ICON, onProblem: (why) => { summonProblem = why; buildTray(); } });
    summonProblem = summon.setEnabled(summonOn());
    buddy.setEnabled(buddyOn());
    buildTray();
    host.setEnabled(hostWanted());
    // Signing in or out in the window changes the session cookie: reconnect the Computer Host.
    session.defaultSession.cookies.on('changed', (_e, cookie, cause, removed) => {
      if (cookie.name !== SESSION_COOKIE) return;
      if (removed) { if (cause !== 'overwrite') { lastSessionValue = ''; host.reconnect(); } return; } // signed out
      if (cookie.value === lastSessionValue) return;
      lastSessionValue = cookie.value;
      host.reconnect();
    });
    setTimeout(() => checkForUpdates(false), 10_000);
  });
  app.on('before-quit', () => { quitting = true; });
  app.on('will-quit', () => { buddy.shutdown(); summon.shutdown(); input.shutdown(); uia.shutdown(); overlay.destroy(); });
  app.on('window-all-closed', () => { if (!closeToTray()) app.quit(); });
}
