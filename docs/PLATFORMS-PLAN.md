# Plan: desktop and mobile apps, with the server on Railway

Status: superseded by [ARCHITECTURE-24-7.md](ARCHITECTURE-24-7.md) (Supabase database, local computers on the desktop app). Kept for reference.

## The shape in one picture

```
 Desktop app (Tauri)      Mobile app (Capacitor)      Web (browser)
        \                        |                        /
         \______ same React app (web/) bundled in each __/
                                 |
                 HTTPS + SSE + WebSocket, Bearer tokens (apps) / cookie (web)
                                 |
                  Railway: one "server" service (Hono, Node 22)
                  - API, live events, screen relay, voice tokens
                  - serves the web build at the same address
                  - volume /data: SQLite database + attachments
                                 |
        +------------------------+-------------------------+
        |                        |                         |
   AI providers             Composio                Bot computers
 (xAI, NVIDIA, ...)        (connected apps)    Orgo cloud  or  a "box host" VM
                                               running Docker + a small agent
```

One React codebase, three shells. The server stays one process, so the scheduler, live events and the screen relay keep working as they do today.

## 1. Backend on Railway

What the server needs, and how it maps to Railway:

| Today | On Railway |
|---|---|
| `HOST=127.0.0.1`, port 8787 | `HOST=0.0.0.0`, `PORT` from Railway |
| SQLite at `data/teammates.db` | Volume mounted at `/data`; `DB_PATH=/data/teammates.db` |
| Attachments in `data/attachments` | `TEAMMATES_ATTACHMENTS_DIR=/data/attachments` (same volume) |
| Web dev server on 5173 | `npm run build` creates `web/dist`; the server already serves it (`server/src/index.ts`), so `APP_URL` = `SERVER_URL` = the Railway domain |
| `DEV_LOGIN=1` | Off. Set `ALLOWED_EMAILS` (a public server with no list accepts no sign-ups) |
| `.env` secrets | Railway variables: `SESSION_SECRET`, `COMPOSIO_API_KEY`, `XAI_API_KEY`, Google OAuth, `ORGO_*` |

Constraints that shape the design:
- **One replica.** A Railway service with a volume can't have replicas. That suits this app: SQLite, the in-memory live state, the routine scheduler and the screen-lock all assume one process. Scale up (more RAM/CPU), not out.
- **No Docker inside Railway services.** Privileged containers and the Docker socket aren't available, so the local-Docker computers (`server/src/box/docker.ts`, which runs the `docker` CLI and publishes VNC on 127.0.0.1) can't run next to the server. See section 2.
- **Backups.** Turn on volume backups. Optional later: Litestream to stream the SQLite file to object storage.
- **Health check.** Add `GET /api/health` (database reachable, version) for Railway's deploy checks.
- **Custom domain.** e.g. `api.example.com` for the API and `app.example.com` (or the same domain) for the web app; desktop and mobile only need the API address.

When to leave SQLite: only if you need more than one server instance. Then move to Railway Postgres and object storage for attachments, and move live events to Redis pub/sub. Not needed for launch.

## 2. Where the Bot computers run

The server already talks to computers through one interface with two backends: Orgo (cloud) and local Docker. On Railway, the options are:

| Option | Work needed | Cost | Notes |
|---|---|---|---|
| **A. Orgo cloud** | None; already built | Per computer, from Orgo | Fastest way to launch. Set `ORGO_API_KEY`, `ORGO_WORKSPACE_ID` |
| **B. Your own "box host" VM** (Hetzner, DigitalOcean, or a home PC) running Docker | A small agent on the VM, and a remote backend in the server that calls it instead of the local `docker` CLI | A fixed VM price; many users per VM | Keeps today's Docker image (`docker/desktop`) and the shared-screen design. The agent exposes create/start/stop, run command, screenshot, type/click and the VNC stream over HTTPS/WSS with a shared secret |
| **C. Railway Sandboxes** | To be checked | Unknown | Railway announced Docker inside sandboxes (June 2026). Worth testing, but not yet proven for always-on desktops |

Recommendation: launch on **A**, and build **B** when computer costs matter. B is a contained change: a `remoteBox` that implements the same methods as `dockerBox`, selected per computer like `isDockerId` does today.

## 3. One React app, three shells

Keep `web/` as the only UI. Add:

```
apps/
  desktop/   Tauri 2 project: loads web/dist, adds tray, notifications, auto-update
  mobile/    Capacitor project: loads web/dist, adds push, camera/files, secure storage
packages/
  shared/    types.ts, privacy-detect.ts, emoji.ts (today imported from server/src via @shared)
```

- **Desktop: Tauri 2.** Small installers (Windows, macOS, Linux), built-in updater, tray and deep links. Electron is the fallback if a feature needs Node in the client; nothing does today.
- **Mobile: Capacitor.** It wraps the same build, has mature plugins for push notifications, the camera, file pickers, the microphone and secure storage, and needs no rewrite. A React Native rewrite would only be worth it if the wrapped app feels too slow on phones.
- The app bundles its own copy of the UI (it doesn't just load the website). That works offline for the shell, and Apple rejects apps that are only a website wrapper.

## 4. Changes the server and web app need first

These come before either app, and they also make the web app sturdier.

1. **API address is configurable.** Today calls go to relative `/api/...` and `new EventSource('/api/events')`. Add `VITE_API_URL` (empty for the web build, the Railway URL for apps) and use it in `lib/api.ts`, `lib/configApi.ts`, `lib/events.ts`, attachments, the screen viewer and voice.
2. **Token sign-in for apps.** Cookies don't work reliably in app webviews (their origin is `tauri://localhost` or `capacitor://localhost`). Keep cookies for the browser, and add:
   - Sign-in through the system browser with Google, using PKCE, returning to the app via a deep link (`teammates://auth?code=...`). The app swaps the code for a short-lived access token and a refresh token.
   - Tokens stored in the OS keychain (Keychain, Android Keystore, Windows Credential Manager), sent as `Authorization: Bearer`.
   - `userFromRequest` accepts either a cookie or a Bearer token; a `sessions` table makes tokens revocable ("Sign out other devices").
3. **Live connections with tokens.** `EventSource` can't send headers, and WebSockets can't either from browsers. Add `POST /api/ws-ticket`, which returns a single-use ticket valid for 30 seconds, passed as `?ticket=` to `/api/events`, the screen relay (`vnc.ts`) and voice. The web app can keep using its cookie.
4. **Allowed origins.** Add the app origins to `trustedOrigins` (`tauri://localhost`, `http://tauri.localhost`, `capacitor://localhost`, `https://localhost`), with CORS headers for them.
5. **Versioned API.** Serve `/api/v1/...` (keep `/api` as an alias) and return `minClientVersion` from `/api/health`, so an old phone app can say "Please update" instead of breaking. Store releases lag behind server deploys.
6. **Catching up after sleep.** Phones drop live connections in the background. The client already fetches rows after a revision (`afterRev`); on resume it should reload anything changed since its last revision, then reconnect.
7. **Push notifications.** Today notifications only work while the page is open (`lib/notify.ts`). Add a `devices` table (user, platform, push token) and send through Firebase Cloud Messaging (Android, and iOS via APNs) when a Bot replies, needs approval or asks a question and the user has no live connection. Tapping a notification opens that chat.
8. **Phone layout.** Make the UI responsive: the sidebar becomes a drawer, the details panel becomes a separate screen, the composer stays above the keyboard, the screen viewer gets pinch-zoom and a "tap to click" mode, and voice calls ask for microphone permission through the app.

## 5. Security checklist for a public server

- `DEV_LOGIN` off and `ALLOWED_EMAILS` set; Google OAuth redirect URIs updated for the Railway domain and the app deep link.
- Rate limits on sign-in, message sending and uploads.
- Refresh tokens rotated on use and revocable; access tokens short-lived (about 15 minutes).
- The secrets vault key and `SESSION_SECRET` only in Railway variables, never in the repo.
- If option B: the box host only accepts the server's calls (shared secret plus an IP allow-list), and VNC ports are never public.

## Supabase alongside Railway

Supabase can't replace the Railway server. Its Edge Functions are short-lived, so they can't hold the live event streams, the screen relay, voice, the routine scheduler or Bots' long-running turns. It can take over three pieces:

| Piece | What it replaces | Worth it? |
|---|---|---|
| **Supabase Auth** | Phase 2's token sign-in: Google sign-in with PKCE, deep links back into the apps, refresh tokens, sign-out everywhere. `supabase-js` handles it on web, Tauri and Capacitor; the server only checks the JWT | **Yes, the biggest saving.** It removes most of the app sign-in work |
| **Supabase Storage** | Attachments on the Railway volume | Optional. Signed URLs suit phones, and attachments then survive moving servers |
| **Supabase Postgres** | SQLite on the volume | Later, and only on purpose. The server makes 286 synchronous `better-sqlite3` calls across 35 files, and each becomes an async query. It brings managed backups, a dashboard, and the option of more than one server instance (which also needs the live state and scheduler moved out of memory) |

Notes:
- Keys and private details stay encrypted by the server before they're stored, so Supabase would only hold encrypted values.
- The free plan pauses projects after a week without activity; production needs the Pro plan.
- With Auth on Supabase, the `users` table keys on the Supabase user id; existing accounts are linked by email on first sign-in.

Suggested split: Railway runs the server; Supabase provides sign-in from phase 2, and Storage if wanted. Move the database to Supabase Postgres as its own project once the apps are out.

## 6. Order of work

| Phase | What | Result |
|---|---|---|
| 1 | Railway deploy: Dockerfile or Nixpacks build, volume, variables, health check, Orgo computers | The web app runs at your Railway domain |
| 2 | API readiness: API address setting, token sign-in, ws-ticket, CORS, `/api/v1`, `sessions` table | Any client can sign in and stay live |
| 3 | Desktop app (Tauri): sign-in via the browser, tray, notifications, auto-update, signed installers | Windows/macOS/Linux installers |
| 4 | Mobile: responsive layout, Capacitor shell, push notifications, camera/files, resume catch-up | Test builds on Android and iOS (TestFlight) |
| 5 | Store releases, and option B (own box host) if computer costs call for it | Apps in the stores |

Phases 1 and 2 are needed by everything else. Phases 3 and 4 can run in parallel after phase 2.

## Decisions to make

1. Bot computers at launch: Orgo cloud (A) or your own Docker VM (B)?
2. Which comes first after the deploy: desktop or mobile?
3. Sign-in: Google only, or also email codes for the apps?
4. One domain for the web app and API, or separate `app.` and `api.` domains?
