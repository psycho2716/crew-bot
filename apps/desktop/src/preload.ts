import { contextBridge, ipcRenderer } from 'electron';

/**
 * The bridge pages in the Crewbot window can use. Crewbot's own pages get `crewbotDesktop` (see web/src/lib/desktop.ts);
 * the bundled setup page gets `crewbotSetup`. The summon bar (Crewbot's page at #summon) also uses `crewbotSummon`.
 * The main process checks which page and window sent each call.
 */
const isSetup = location.protocol === 'file:';

if (isSetup) {
  contextBridge.exposeInMainWorld('crewbotSetup', {
    get: () => ipcRenderer.invoke('setup:get'),
    save: (url: string) => ipcRenderer.invoke('setup:save', url),
    retry: () => ipcRenderer.invoke('setup:retry'),
  });
} else {
  contextBridge.exposeInMainWorld('crewbotDesktop', {
    version: ipcRenderer.sendSync('desktop:version') as string,
    signInWithBrowser: () => ipcRenderer.invoke('desktop:sign-in-browser'),
  });
  // Only the summon bar's window is answered (see summon.ts); elsewhere these do nothing.
  contextBridge.exposeInMainWorld('crewbotSummon', {
    onEvent: (cb: (ev: unknown) => void) => {
      const h = (_e: unknown, ev: unknown) => cb(ev);
      ipcRenderer.on('summon:event', h);
      return () => { ipcRenderer.removeListener('summon:event', h); };
    },
    hide: () => ipcRenderer.send('summon:hide'),
    setHeight: (h: number) => ipcRenderer.send('summon:height', h),
    status: () => ipcRenderer.invoke('summon:status'),
    /** What Crewbot is doing, for the mascot by the pointer: idle, listening, thinking, speaking or working. */
    buddy: (mood: string) => ipcRenderer.send('summon:buddy', mood),
  });
}
