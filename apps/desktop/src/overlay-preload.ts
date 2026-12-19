import { contextBridge, ipcRenderer } from 'electron';

/**
 * The bridge for the click-through overlay page (static/overlay.html): it only listens. The main process sends the
 * mascot buddy where the pointer is and what Crewbot is doing (buddy.ts); the page can send nothing back.
 */
contextBridge.exposeInMainWorld('crewbotOverlay', {
  onBuddy: (cb: (msg: unknown) => void) => {
    ipcRenderer.on('overlay:buddy', (_e, msg: unknown) => cb(msg));
  },
});
