/**
 * The desktop app loads the summon bar's page once and keeps it hidden between uses, so after a deploy it would go
 * on running the old build until the app restarts. The bar asks this, after it hides, whether the server now serves
 * a different build, and reloads itself if so.
 */

const ENTRY = /<script[^>]+type="module"[^>]+src="([^"]*\/assets\/[^"]+\.js)"/i;

/** The bundle this page runs, e.g. "/assets/index-AbC123.js"; null in development (no built bundle). */
function runningEntry(): string | null {
  const el = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]');
  return el ? new URL(el.src, location.href).pathname : null;
}

/** True when the server's page names a different bundle from the one running. False on any doubt. */
export async function isNewBuildDeployed(): Promise<boolean> {
  const mine = runningEntry();
  if (!mine) return false;
  try {
    const r = await fetch('/', { cache: 'no-store', credentials: 'same-origin' });
    if (!r.ok) return false;
    const m = ENTRY.exec(await r.text());
    return !!m && new URL(m[1], location.href).pathname !== mine;
  } catch {
    return false;
  }
}
