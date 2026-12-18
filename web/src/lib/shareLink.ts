const KEY = 'crewbot.sharedBot';

/** A Bot share link opens /share/<token>; keep the token across sign-in, then show the plain app URL. */
export function rememberSharedBot() {
  const m = location.pathname.match(/^\/share\/([A-Za-z0-9_-]{20,100})\/?$/);
  if (!m) return;
  sessionStorage.setItem(KEY, m[1]);
  history.replaceState(null, '', '/' + location.search);
}
export const pendingSharedBot = () => sessionStorage.getItem(KEY);
export const clearSharedBot = () => sessionStorage.removeItem(KEY);
