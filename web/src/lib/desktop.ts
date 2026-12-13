/**
 * The Crewbot desktop app loads this web app in its window and exposes a small bridge (apps/desktop/src/preload.ts).
 * In a normal browser it's absent.
 */
export interface DesktopBridge {
  /** Sign in through the system browser (Google refuses sign-in inside app windows). Resolves when the window has a session. */
  signInWithBrowser(): Promise<void>;
  version: string;
}

export const desktop: DesktopBridge | null = (globalThis as any).crewbotDesktop ?? null;

const KEY = 'crewbot.desktopLogin';

/** A browser opened by the desktop app arrives with ?desktop=<code>; keep it across the sign-in redirect. */
export function rememberDesktopLogin() {
  const p = new URLSearchParams(location.search);
  const code = p.get('desktop');
  if (!code) return;
  sessionStorage.setItem(KEY, code);
  p.delete('desktop');
  history.replaceState(null, '', location.pathname + (p.toString() ? `?${p}` : ''));
}
export const pendingDesktopLogin = () => sessionStorage.getItem(KEY);
export const clearDesktopLogin = () => sessionStorage.removeItem(KEY);
