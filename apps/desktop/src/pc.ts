import { Notification, app, desktopCapturer, screen, shell } from 'electron';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  POWER_DELAY_S, PcError, checkPcPath, checkPcUrl, isOpenableFile, matchApps, safeFileName, shotSize, toFraction, type PcApp, type PcRequest,
} from '../../../server/src/box/pc-core';
import { buddy } from './buddy';
import { takePhoto } from './pc-camera';
import { input } from './pc-input';
import { overlay, type OverlayMark } from './pc-overlay';
import { uia, type FracBox } from './pc-uia';

/**
 * PC control on this PC (Windows): runs one action a Bot asked for, from the fixed list in pc-core.ts.
 * Everything a Bot sends is checked again here. Programs are started only from the Start menu list, files that run
 * code are never opened, and no command line is built from a Bot's text (values reach PowerShell through
 * environment variables, into scripts that are fixed here). Mouse and keyboard go through pc-input.ts, the
 * webcam through pc-camera.ts.
 */

const run = (file: string, args: string[], env?: Record<string, string>, timeoutMs = 60_000) =>
  new Promise<{ code: number; out: string; err: string }>((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs, env: env ? { ...process.env, ...env } : process.env, maxBuffer: 8 * 1024 * 1024 }, (e, out, err) => {
      resolve({ code: e ? (typeof (e as any).code === 'number' ? (e as any).code : 1) : 0, out: String(out), err: String(err) });
    });
  });

/**
 * Run a fixed PowerShell script; Bot values come in as CREWBOT_* environment variables. The script goes in as
 * -EncodedCommand (UTF-16LE base64): passed as a plain argument, Windows strips its double quotes.
 */
const ps = (script: string, env?: Record<string, string>, timeoutMs?: number) =>
  run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(`$ProgressPreference='SilentlyContinue'\n${script}`, 'utf16le').toString('base64')], env, timeoutMs);

const psError = (r: { err: string; out: string }) => (r.err || r.out).replace(/\s+/g, ' ').trim().slice(0, 300);

// ---------- installed apps ----------

let appsCache: { at: number; apps: PcApp[] } | null = null;
async function listApps(): Promise<PcApp[]> {
  if (appsCache && Date.now() - appsCache.at < 5 * 60_000) return appsCache.apps;
  const r = await ps('[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-StartApps | Select-Object Name,AppID | ConvertTo-Json -Compress');
  if (r.code !== 0) throw new PcError(`Couldn’t list the apps: ${psError(r)}`);
  let raw: any;
  try { raw = JSON.parse(r.out || '[]'); } catch { throw new PcError('Couldn’t read the list of apps.'); }
  const apps = (Array.isArray(raw) ? raw : [raw])
    .filter((a: any) => typeof a?.Name === 'string' && typeof a?.AppID === 'string' && !/[\r\n"]/.test(a.AppID))
    .map((a: any) => ({ name: a.Name as string, id: a.AppID as string }));
  appsCache = { at: Date.now(), apps };
  return apps;
}

async function openApp(name: string) {
  const { app: hit, candidates } = matchApps(name, await listApps());
  if (!hit) {
    if (!candidates.length) throw new PcError(`No app called “${name}” in the Start menu. Use list_apps to see what’s installed.`);
    throw new PcError(`Several apps match “${name}”: ${candidates.map((c) => c.name).join(', ')}. Say which one.`);
  }
  // explorer.exe returns 1 even when it starts the app, so its exit code says nothing.
  await run('explorer.exe', [`shell:AppsFolder\\${hit.id}`], undefined, 15_000);
  return { opened: hit.name };
}

// ---------- files ----------

/** Save a file a Bot sent from its computer into Documents\Crewbot, without overwriting anything. */
function saveIncoming(name: string, data: Buffer): string {
  const dir = path.join(app.getPath('documents'), 'Crewbot');
  fs.mkdirSync(dir, { recursive: true });
  const clean = safeFileName(name);
  const dot = clean.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [clean.slice(0, dot), clean.slice(dot)] : [clean, ''];
  let target = path.join(dir, clean);
  for (let i = 2; fs.existsSync(target); i++) target = path.join(dir, `${stem} (${i})${ext}`);
  fs.writeFileSync(target, data);
  // Mark it as downloaded from the internet, so Office and others open it in Protected View.
  try { fs.writeFileSync(`${target}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n'); } catch { /* not NTFS: nothing to mark */ }
  return target;
}

function existing(p: string): string {
  const checked = checkPcPath(p);
  if (!fs.existsSync(checked)) throw new PcError(`Nothing at ${checked} on this PC.`);
  // A path without a document type is allowed only when it really is a folder.
  if (!isOpenableFile(checked) && !fs.statSync(checked).isDirectory()) throw new PcError('Only documents, pictures, audio, video and folders can be opened this way.');
  return checked;
}

async function openPath(p: string) {
  const err = await shell.openPath(p);
  if (err) throw new PcError(`Couldn’t open it: ${err}`);
  return { opened: p };
}

const PICTURE = /\.(png|jpe?g|gif|bmp|webp|tiff?|heic)$/i;

/**
 * Print with the file type's own "print" verb. Where there is none (on many PCs the default PDF app, Edge, has
 * none), open the file instead and say so, rather than claim it printed. (Checking first doesn't work:
 * ProcessStartInfo.Verbs misses verbs Windows adds for whole kinds of files, such as print for pictures.)
 */
async function printFile(p: string) {
  if (fs.statSync(p).isDirectory()) throw new PcError('That’s a folder; give a file to print.');
  const r = await ps('Start-Process -FilePath $env:CREWBOT_FILE -Verb Print -ErrorAction Stop', { CREWBOT_FILE: p });
  if (r.code !== 0) {
    const why = psError(r);
    if (!/no application is associated/i.test(why)) throw new PcError(`Couldn’t print it: ${why}`);
    await openPath(p);
    return { printing: false, opened: p, note: 'This PC has no app that prints this kind of file directly, so it was opened instead. Tell the user to press Ctrl+P to print it.' };
  }
  return PICTURE.test(p)
    ? { printing: p, note: 'Windows opened its print window for the picture; the user has to click Print there.' }
    : { printing: p, note: 'Sent to the default printer.' };
}

// ---------- screen, sound, notifications ----------

async function screenshot() {
  const d = screen.getPrimaryDisplay();
  const size = shotSize(d.size.width, d.size.height);
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
  const src = sources.find((s) => s.display_id === String(d.id)) ?? sources[0];
  if (!src || src.thumbnail.isEmpty()) throw new PcError('Couldn’t capture the screen.');
  const s = src.thumbnail.getSize();
  return { image: src.thumbnail.toJPEG(80), width: s.width, height: s.height };
}

/** Windows Core Audio through a small C# type (the default playback device). */
const AUDIO = String.raw`
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioEndpointVolume {
  int f(); int g(); int h(); int i();
  int SetMasterVolumeLevelScalar(float fLevel, System.Guid pguidEventContext);
  int j();
  int GetMasterVolumeLevelScalar(out float pfLevel);
  int k(); int l(); int m(); int n();
  int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, System.Guid pguidEventContext);
  int GetMute(out bool pbMute);
}
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice { int Activate(ref System.Guid id, int clsCtx, int activationParams, out IAudioEndpointVolume aev); }
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator { int f(); int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint); }
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorComObject { }
public class CrewbotAudio {
  static IAudioEndpointVolume Vol() {
    var e = new MMDeviceEnumeratorComObject() as IMMDeviceEnumerator;
    IMMDevice dev = null;
    Marshal.ThrowExceptionForHR(e.GetDefaultAudioEndpoint(0, 1, out dev));
    IAudioEndpointVolume v = null;
    var id = typeof(IAudioEndpointVolume).GUID;
    Marshal.ThrowExceptionForHR(dev.Activate(ref id, 23, 0, out v));
    return v;
  }
  public static float Level { get { float x = -1; Marshal.ThrowExceptionForHR(Vol().GetMasterVolumeLevelScalar(out x)); return x; } set { Marshal.ThrowExceptionForHR(Vol().SetMasterVolumeLevelScalar(value, System.Guid.Empty)); } }
  public static bool Muted { get { bool m; Marshal.ThrowExceptionForHR(Vol().GetMute(out m)); return m; } set { Marshal.ThrowExceptionForHR(Vol().SetMute(value, System.Guid.Empty)); } }
}
'@
if ($env:CREWBOT_MUTE) { [CrewbotAudio]::Muted = ($env:CREWBOT_MUTE -eq '1') }
if ($env:CREWBOT_LEVEL) { [CrewbotAudio]::Level = [float]$env:CREWBOT_LEVEL / 100; if ([int]$env:CREWBOT_LEVEL -gt 0) { [CrewbotAudio]::Muted = $false } }
@{ level = [math]::Round([CrewbotAudio]::Level * 100); muted = [CrewbotAudio]::Muted } | ConvertTo-Json -Compress
`;

/** For tests and checks: the PowerShell that reads and sets the volume. */
export const AUDIO_SCRIPT = AUDIO;

async function volume(req: PcRequest) {
  const env: Record<string, string> = {};
  if (typeof req.mute === 'boolean') env.CREWBOT_MUTE = req.mute ? '1' : '0';
  else env.CREWBOT_LEVEL = String(req.level ?? 50);
  const r = await ps(AUDIO, env);
  if (r.code !== 0) throw new PcError(`Couldn’t change the volume: ${psError(r)}`);
  try { return JSON.parse(r.out.trim().split('\n').pop() ?? '{}'); } catch { return { done: true }; }
}

function notify(title: string, body: string) {
  if (!Notification.isSupported()) throw new PcError('Notifications aren’t available on this PC.');
  new Notification({ title, body }).show();
  return { shown: true };
}

// ---------- mouse and keyboard ----------

/** Wait after an action so the screen has changed before the screenshot that shows the result. */
const SETTLE_MS = 450;
/** Tell the user at most this often that a Bot is using the mouse and keyboard. */
const NOTICE_EVERY_MS = 10 * 60_000;
let lastNotice = 0;

function noticeScreenControl() {
  if (Date.now() - lastNotice < NOTICE_EVERY_MS || !Notification.isSupported()) return;
  lastNotice = Date.now();
  new Notification({ title: 'Crewbot', body: 'A Bot is using your mouse and keyboard, as you allowed. To stop it at once, turn off “Let Bots use this PC” in the Crewbot tray menu.' }).show();
}

/** The frame a Bot's coordinates are in: the screenshot of the primary display. */
const frame = () => { const d = screen.getPrimaryDisplay(); return shotSize(d.size.width, d.size.height); };

async function screenAction(req: PcRequest) {
  const f = frame();
  const at = (x?: number, y?: number) => toFraction(Number(x), Number(y), f);
  noticeScreenControl();
  buddy.working();
  // Keys and the wheel go to the window in front. When that is Crewbot itself (the summon bar or the chat),
  // bring back the window the user was working in first, so nothing is typed into Crewbot.
  if (req.action === 'type' || req.action === 'key' || req.action === 'drag' || req.action === 'scroll') {
    await uia.activate().catch(() => { /* no other window known: leave focus as it is */ });
  }
  let did: string;
  switch (req.action) {
    case 'click': {
      const p = at(req.x, req.y);
      buddy.tapAt(p.fx, p.fy);
      await input.click(p.fx, p.fy, req.button ?? 'left', req.double ? 2 : 1);
      did = `${req.double ? 'Double-clicked' : req.button === 'right' ? 'Right-clicked' : req.button === 'middle' ? 'Middle-clicked' : 'Clicked'} at (${req.x}, ${req.y}).`;
      break;
    }
    case 'move': {
      const p = at(req.x, req.y);
      await input.move(p.fx, p.fy);
      did = `Moved the mouse to (${req.x}, ${req.y}).`;
      break;
    }
    case 'drag': {
      const a = at(req.x, req.y);
      const b = at(req.toX, req.toY);
      await input.drag(a.fx, a.fy, b.fx, b.fy);
      did = `Dragged from (${req.x}, ${req.y}) to (${req.toX}, ${req.toY}).`;
      break;
    }
    case 'scroll': {
      const p = at(req.x, req.y);
      await input.scroll(p.fx, p.fy, req.direction ?? 'down', req.amount ?? 3);
      did = `Scrolled ${req.direction} ${req.amount ?? 3} at (${req.x}, ${req.y}).`;
      break;
    }
    case 'type':
      did = `Typed ${await input.type(req.text ?? '')} characters.`;
      break;
    case 'key':
      await input.keys(req.vks ?? []);
      did = 'Pressed the keys.';
      break;
    default:
      throw new PcError('Unknown action.');
  }
  await new Promise((r) => setTimeout(r, SETTLE_MS));
  return { did, ...(await screenshot()) };
}

// ---------- windows by their controls, and pointing ----------

/** A box from UI Automation (fractions of the screen) in screenshot pixels, or null when it isn't on the primary screen. */
function toShot(box: FracBox) {
  if (!box) return null;
  const f = frame();
  const [x, y, w, h] = [box[0] * f.width, box[1] * f.height, box[2] * f.width, box[3] * f.height].map(Math.round);
  if (x + w <= 0 || y + h <= 0 || x >= f.width || y >= f.height) return null;
  return [x, y, w, h];
}

async function readWindow() {
  const w = await uia.read();
  const controls = w.controls.map(({ box, ...c }) => {
    const at = toShot(box);
    return at ? { ...c, at } : c;
  });
  const f = frame();
  return {
    app: w.app, window: w.title, controls,
    ...(w.moreControls ? { moreControls: `${w.moreControls} more controls not listed` } : {}),
    text: w.text, ...(w.textOutOfView ? { textOutOfView: w.textOutOfView } : {}),
    note: `at is [x, y, width, height] in pixels of a ${f.width}x${f.height} screenshot. Use click_control {id} or click_text and fill rather than x, y.`,
  };
}

/** Click a control UI Automation couldn't press: bring its window forward and click the middle of it. */
async function clickBox(box: FracBox, name: string) {
  if (!box || box[2] <= 0 || box[3] <= 0) throw new PcError(`“${name}” has no place on the screen to click. Try read_window, or a screenshot and click.`);
  await uia.activate();
  const fx = Math.min(0.9999, box[0] + box[2] / 2), fy = Math.min(0.9999, box[1] + box[3] / 2);
  buddy.tapAt(fx, fy);
  await input.click(fx, fy, 'left', 1);
}

async function windowAction(req: PcRequest) {
  noticeScreenControl();
  let did: string;
  if (req.action === 'fill') {
    const r = await uia.fill(req.field ?? '', req.text ?? '');
    if (r.how === 'focus') {
      await uia.activate();
      if (r.box) await clickBox(r.box, r.name);
      await input.keys([0x11, 0x41]); // ctrl+a: replace what's there
      if (req.text) await input.type(req.text);
      else await input.keys([0x2e]); // Delete
    }
    did = `Filled “${r.name}”.`;
  } else {
    const r = req.action === 'click_control' ? await uia.clickId(req.id ?? 0) : await uia.clickText(req.text ?? '', req.near);
    if (r.how === 'mouse') await clickBox(r.box, r.name);
    did = `${r.how === 'toggled' ? 'Toggled' : r.how === 'selected' ? 'Selected' : r.how === 'opened' ? 'Opened' : 'Clicked'} “${r.name}”.`;
  }
  await new Promise((r) => setTimeout(r, SETTLE_MS));
  return { did, ...(await screenshot()) };
}

async function show(req: PcRequest) {
  const f = frame();
  const marks: OverlayMark[] = [];
  const missing: string[] = [];
  for (const m of req.marks ?? []) {
    let box: [number, number, number, number];
    if (m.text) {
      const found = await uia.locate(m.text).catch(() => null);
      if (!found?.box) { missing.push(m.text); continue; }
      box = found.box;
    } else {
      toFraction(Number(m.x), Number(m.y), f); // throws when off the picture
      box = [Number(m.x) / f.width, Number(m.y) / f.height, (m.w ?? 0) / f.width, (m.h ?? 0) / f.height];
    }
    marks.push({ kind: m.kind, box, ...(m.label ? { label: m.label } : {}) });
  }
  if (!marks.length) throw new PcError(`Couldn’t find ${missing.map((t) => `“${t}”`).join(', ')} on the screen. Use read_window or a screenshot to see what's there.`);
  await overlay.show(marks, req.say, req.seconds ?? 15);
  const [bx, by, bw, bh] = marks[0].box;
  buddy.pointAt(bx + bw / 2, by + bh / 2, Math.min(8, req.seconds ?? 15));
  return { shown: marks.length, ...(missing.length ? { notFound: missing } : {}), seconds: req.seconds ?? 15 };
}

async function cursor() {
  const c = await input.cursor();
  const f = frame();
  // The helper works in real pixels; give the Bot screenshot pixels.
  return { x: Math.floor((c.x / c.width) * f.width), y: Math.floor((c.y / c.height) * f.height), screenshotSize: `${f.width}x${f.height}` };
}

// ---------- hardware ----------

/** Connected devices by kind, plus removable drives. Read only. */
const DEVICES_PS = String.raw`
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$classes = 'Camera','Image','USB','Media','AudioEndpoint','Printer','DiskDrive','Keyboard','Mouse','Bluetooth','Monitor','HIDClass'
$d = Get-PnpDevice -PresentOnly -Class $classes -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName } | Select-Object Class, FriendlyName, Status
$v = Get-Volume -ErrorAction SilentlyContinue | Where-Object { $_.DriveType -eq 'Removable' -and $_.DriveLetter } | Select-Object DriveLetter, FileSystemLabel, Size, SizeRemaining
@{ devices = @($d); drives = @($v) } | ConvertTo-Json -Compress -Depth 4
`;

const KIND: Record<string, string> = {
  Camera: 'cameras', Image: 'cameras', USB: 'usb', Media: 'audio', AudioEndpoint: 'audio', Printer: 'printers', DiskDrive: 'disks',
  Keyboard: 'keyboards', Mouse: 'mice', Bluetooth: 'bluetooth', Monitor: 'monitors', HIDClass: 'input devices',
};
/** USB plumbing that every PC has and that tells the user nothing. */
const NOISE = /root hub|host controller|composite device|generic usb hub|usb hub|hid-compliant (vendor|consumer|system)|bluetooth (le )?enumerator|microsoft bluetooth|rfcomm|generic pnp monitor/i;

async function devices() {
  const r = await ps(DEVICES_PS, undefined, 60_000);
  if (r.code !== 0) throw new PcError(`Couldn’t list the devices: ${psError(r)}`);
  let raw: any;
  try { raw = JSON.parse(r.out || '{}'); } catch { throw new PcError('Couldn’t read the list of devices.'); }
  const out: Record<string, string[]> = {};
  for (const dev of [raw?.devices ?? []].flat()) {
    const name = String(dev?.FriendlyName ?? '').trim();
    if (!name || NOISE.test(name)) continue;
    const kind = KIND[String(dev?.Class)] ?? 'other';
    const label = dev?.Status && dev.Status !== 'OK' ? `${name} (${dev.Status})` : name;
    if (!(out[kind] ??= []).includes(label)) out[kind].push(label);
  }
  const gb = (n: unknown) => Math.round((Number(n) || 0) / 1e9 * 10) / 10;
  const drives = [raw?.drives ?? []].flat().map((v: any) => ({ drive: `${v.DriveLetter}:\\`, label: v.FileSystemLabel || '', sizeGb: gb(v.Size), freeGb: gb(v.SizeRemaining) }));
  return { ...out, removableDrives: drives, note: 'Files on a removable drive can be opened with open {path}, e.g. E:\\photo.jpg.' };
}

async function camera(want?: string) {
  const shot = await takePhoto(want ?? '');
  if (Notification.isSupported()) new Notification({ title: 'Crewbot', body: `A Bot took a photo with ${shot.camera}, as you allowed.` }).show();
  return shot;
}

// ---------- power ----------

/** Run a power action a moment after answering, so the Bot gets its result before the connection drops. */
function later(fn: () => void, ms = 2500) { setTimeout(fn, ms); }

async function power(kind: 'restart' | 'shutdown') {
  const msg = `Crewbot: a Bot is ${kind === 'restart' ? 'restarting' : 'shutting down'} this PC, as you allowed. To stop it, run "shutdown /a" or ask the Bot to cancel.`;
  const r = await run('shutdown.exe', [kind === 'restart' ? '/r' : '/s', '/t', String(POWER_DELAY_S), '/c', msg]);
  if (r.code !== 0) throw new PcError(`Windows refused: ${psError(r)}`);
  if (Notification.isSupported()) new Notification({ title: 'Crewbot', body: `${kind === 'restart' ? 'Restarting' : 'Shutting down'} in ${POWER_DELAY_S} seconds. Save your work, or ask the Bot to cancel.` }).show();
  return { scheduled: kind, inSeconds: POWER_DELAY_S, cancel: 'Call pc_control with action cancel_shutdown to stop it.' };
}

// ---------- entry ----------

export async function runPcAction(req: PcRequest, info: { hosting: boolean }): Promise<unknown> {
  if (process.platform !== 'win32') throw new PcError('PC control works on Windows only for now.');
  switch (req.action) {
    case 'status':
      return { device: os.hostname(), app: `Crewbot ${app.getVersion()}`, windows: os.release(), hostsBotComputers: info.hosting };
    case 'list_apps':
      return { apps: (await listApps()).map((a) => a.name).sort((a, b) => a.localeCompare(b)) };
    case 'open_app':
      return openApp(req.app ?? '');
    case 'open': {
      if (req.file) return { ...(await openPath(saveIncoming(req.file.name, req.file.data))), savedIn: 'Documents\\Crewbot' };
      if (req.url) { await shell.openExternal(checkPcUrl(req.url)); return { opened: req.url }; }
      return openPath(existing(req.path ?? ''));
    }
    case 'print': {
      if (req.file) return printFile(saveIncoming(req.file.name, req.file.data));
      return printFile(existing(req.path ?? ''));
    }
    case 'notify':
      return notify(req.title ?? 'Crewbot', req.text ?? '');
    case 'screenshot':
      return screenshot();
    case 'volume':
      return volume(req);
    case 'lock':
      later(() => void run('rundll32.exe', ['user32.dll,LockWorkStation']), 1500);
      return { locking: true };
    case 'sleep':
      later(() => void ps('Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::SetSuspendState([System.Windows.Forms.PowerState]::Suspend, $false, $false)'), 3000);
      return { sleeping: true, note: 'The PC goes to sleep in a few seconds. Bots can’t wake it up.' };
    case 'restart':
    case 'shutdown':
      return power(req.action);
    case 'click':
    case 'move':
    case 'drag':
    case 'scroll':
    case 'type':
    case 'key':
      return screenAction(req);
    case 'cursor':
      return cursor();
    case 'devices':
      return devices();
    case 'camera':
      return camera(req.camera);
    case 'read_window':
      return readWindow();
    case 'click_text':
    case 'click_control':
    case 'fill':
      return windowAction(req);
    case 'show':
      return show(req);
    case 'clear':
      await overlay.clear();
      return { cleared: true };
    case 'cancel_shutdown': {
      const r = await run('shutdown.exe', ['/a']);
      return r.code === 0 ? { cancelled: true } : { cancelled: false, note: 'No restart or shutdown was waiting.' };
    }
    default:
      throw new PcError('Unknown action.');
  }
}
