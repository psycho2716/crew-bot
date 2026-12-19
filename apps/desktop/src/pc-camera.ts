import { BrowserWindow, session } from 'electron';
import path from 'node:path';
import { PcError } from '../../../server/src/box/pc-core';

/**
 * One webcam photo for PC control. The main process can't open a camera, so a hidden window on its own session
 * (partition) does it: only that session may use the camera, so the main Crewbot window never gets camera access
 * from this. The window lives for one photo.
 */

const PARTITION = 'crewbot-camera';
const PAGE = path.join(__dirname, '..', 'static', 'camera.html');
const TIMEOUT_MS = 25_000;

let sessionReady = false;
function cameraSession() {
  const s = session.fromPartition(PARTITION);
  if (!sessionReady) {
    const ours = (url: string) => url.startsWith('file://') && url.includes('/static/camera.html');
    s.setPermissionRequestHandler((wc, permission, done, details) => {
      const video = (details as { mediaTypes?: string[] }).mediaTypes?.every((t) => t === 'video') ?? false;
      done(permission === 'media' && video && ours(wc.getURL()));
    });
    s.setPermissionCheckHandler((_wc, permission, origin) => permission === 'media' && origin.startsWith('file://'));
    sessionReady = true;
  }
  return s;
}

/** Runs in the hidden page: pick a camera, let it settle, grab one frame as JPEG. */
const CAPTURE = (want: string) => `(async () => {
  const want = ${JSON.stringify(want.toLowerCase())};
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    const names = cams.map((d, i) => d.label || ('Camera ' + (i + 1)));
    let pick = cams[0];
    if (want) {
      pick = cams.find((d) => (d.label || '').toLowerCase().includes(want));
      if (!pick) { stream.getTracks().forEach((t) => t.stop()); return { error: 'nomatch', cameras: names }; }
    }
    if (pick && stream.getVideoTracks()[0]?.getSettings().deviceId !== pick.deviceId) {
      stream.getTracks().forEach((t) => t.stop());
      stream = await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: pick.deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
    }
    const video = document.createElement('video');
    video.muted = true; video.playsInline = true; video.srcObject = stream;
    await video.play();
    await new Promise((r) => setTimeout(r, 900));
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth; canvas.height = video.videoHeight;
    canvas.getContext('2d').drawImage(video, 0, 0);
    const label = stream.getVideoTracks()[0]?.label || (pick && pick.label) || 'webcam';
    return { image: canvas.toDataURL('image/jpeg', 0.85), camera: label, cameras: names, width: canvas.width, height: canvas.height };
  } catch (e) {
    return { error: (e && e.name) || 'Error', message: String((e && e.message) || e) };
  } finally {
    if (stream) stream.getTracks().forEach((t) => t.stop());
  }
})()`;

const WHY: Record<string, string> = {
  NotAllowedError: 'Windows didn’t let the app use the camera. On the PC, open Settings → Privacy & security → Camera and turn on “Let desktop apps access your camera”.',
  NotFoundError: 'No camera is connected to this PC.',
  NotReadableError: 'The camera is busy (another app may be using it) or it isn’t working.',
  OverconstrainedError: 'That camera can’t take a photo in a usable size.',
};

export async function takePhoto(want = ''): Promise<{ image: Buffer; camera: string; cameras: string[]; width: number; height: number }> {
  const win = new BrowserWindow({
    show: false, width: 320, height: 240, skipTaskbar: true,
    webPreferences: { session: cameraSession(), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  const timer = setTimeout(() => { if (!win.isDestroyed()) win.destroy(); }, TIMEOUT_MS);
  try {
    await win.loadFile(PAGE);
    const r = await win.webContents.executeJavaScript(CAPTURE(want), true) as any;
    if (r?.error === 'nomatch') throw new PcError(`No camera matches “${want}”. Cameras: ${(r.cameras ?? []).join(', ') || 'none'}.`);
    if (r?.error) throw new PcError(WHY[r.error] ?? `Couldn’t take a photo: ${String(r.message ?? r.error).slice(0, 200)}`);
    const data = String(r?.image ?? '');
    if (!data.startsWith('data:image/jpeg;base64,')) throw new PcError('The camera gave no picture.');
    return { image: Buffer.from(data.slice(data.indexOf(',') + 1), 'base64'), camera: String(r.camera), cameras: r.cameras ?? [], width: r.width, height: r.height };
  } catch (e) {
    if (e instanceof PcError) throw e;
    throw new PcError(win.isDestroyed() ? 'The camera took too long to answer.' : `Couldn’t take a photo: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
  } finally {
    clearTimeout(timer);
    if (!win.isDestroyed()) win.destroy();
  }
}
