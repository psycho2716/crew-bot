import { contextBridge, ipcRenderer } from 'electron';

/**
 * The bridge pages in the Crewbot window can use. Crewbot's own pages get `crewbotDesktop` (see web/src/lib/desktop.ts);
 * the bundled setup page gets `crewbotSetup`. The main process checks which page sent each call.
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
}
