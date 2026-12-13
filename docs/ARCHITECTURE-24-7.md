# Plan: Crewbot 24/7 on Railway + Supabase, with desktop and mobile apps

Status: agreed plan, nothing built yet. All five decisions are made (see the end). This replaces [PLATFORMS-PLAN.md](PLATFORMS-PLAN.md), which kept SQLite and used a separate box-host VM for local computers. The decisions here:

- The server runs on **Railway**, always on.
- **Supabase** provides the database (Postgres), sign-in (Auth) and file storage.
- Bot computers are either **Orgo** (cloud) or **local**: a Docker computer on the PC running the Crewbot **desktop app**.
- The **mobile app** can't host computers. It uses the Orgo computers, and the local computers of the user's desktop app while that app is running.

## Can the server run "alongside" Supabase?

**Next to Supabase, yes. Inside Supabase, no.**

- **Supabase can't run this server.** Its Edge Functions are Deno functions with a hard limit on run time: 150 s on Free, 400 s on paid plans ([limits](https://supabase.com/docs/guides/functions/limits)). Crewbot needs a process that stays up. Bot turns run for minutes, routines fire on a schedule, Telegram is polled, and live events and the screen relay keep connections open.
- **Railway plus Supabase is a common, efficient pairing.** Railway runs the long-lived Node server. Supabase is the managed database, sign-in and storage it talks to.
- **No functional problems, if you follow three rules:**
  1. **Same region for both.** Every database call now crosses the network. A Bot turn makes dozens of queries, so a 1–3 ms round trip is fine and a 150 ms one is not. **Decided: Singapore** — Supabase `ap-southeast-1` (Singapore) and Railway's Southeast Asia (Singapore) region.
  2. **Connect through Supabase's pooler, not the direct host.** The direct database host is IPv6-only, and Railway's outbound IPv6 has been unreliable. Use the **session pooler** connection string (IPv4, port 5432). It keeps prepared statements and session state working ([Railway ↔ Supabase reports](https://station.railway.com/questions/supabase-error-connect-enetunreach-9efd356d), [Supabase discussion](https://github.com/orgs/supabase/discussions/43111)). Some users report flaky pooler connections from Singapore ([thread](https://station.railway.com/questions/singapore-replica-cannot-connect-reliabl-a1d1395d)), so phase 1 includes a connection soak test. The fallback is Supabase's IPv4 add-on for a direct connection.
  3. **Keep Supabase keys out of the clients except the public anon key, and lock every table** (see "Security"). The apps only use Supabase to sign in; all data goes through the Railway server.
- **The real cost is code, not hosting.** Today the server makes **361 synchronous `db.prepare` calls in 39 files**, plus 31 `exec`/`transaction`/`pragma` calls (`better-sqlite3`). Postgres is asynchronous, so every one becomes `await` and every caller becomes `async`. That is phase 2, and it is the largest single piece of work.

## The picture

```
  Desktop app (Electron)           Mobile app (Capacitor)          Web (browser)
  ├─ the React UI (web/)           ├─ the React UI (web/)          └─ the React UI
  ├─ Computer Host  ───────┐       └─ push notifications
  │   runs Docker locally  │
  └─ tray, auto-start      │ outbound WSS (device token)
                           │
          HTTPS + SSE + WSS, Supabase JWT                      ▲
                           ▼                                   │
          ┌───────────────────────────── Railway ─────────────┴──────┐
          │ crewbot-server (one instance)                            │
          │  API · agent loop · routines · Telegram · screen relay   │
          │  computer router: orgo:*  → Orgo API                     │
          │                   local:* → that user's Computer Host    │
          │  serves the web build                                    │
          └───────────────┬──────────────────────────┬───────────────┘
                          │ session pooler            │ HTTPS
                ┌─────────▼──────── Supabase ─────┐   ▼
                │ Postgres (all app data)         │  AI providers, Composio,
                │ Auth (Google, email)            │  Orgo, Telegram
                │ Storage (attachments, private)  │
                └─────────────────────────────────┘
```

## 1. Server on Railway

- **One instance, always.** The run queues (`queues`, `aborts` in `agent/loop.ts`), live state (`store.ts`), the event hub (`lib/hub.ts`), handoffs, the routine scheduler (croner plus 16 timers) and Telegram long polling all assume a single process. Two Telegram pollers would steal each other's updates. Set replicas to 1 and scale up (CPU/RAM), not out. Moving these into Postgres or Redis is possible later but isn't needed.
- **Stateless disk.** After the move nothing important is on the Railway disk: data is in Postgres and files are in Storage. A redeploy loses nothing.
- **Clean restarts.** On `SIGTERM`, stop taking new turns, let running turns finish (up to about 30 s), and mark the rest for resume. `agent/recovery.ts` already resumes interrupted turns on start; it now runs after every deploy.
- **Health check.** `GET /api/health` checks that the database answers and reports the version and `minClientVersion`. Railway uses it for zero-downtime deploys.
- **Variables.** `DATABASE_URL` (session pooler), `SUPABASE_URL`, `SUPABASE_JWT_SECRET` or the JWKS URL, `SUPABASE_SERVICE_ROLE_KEY` (Storage only), the vault encryption key, the AI/Composio/Orgo/Telegram keys. The vault key stays on Railway and is never stored in Supabase, so Supabase only ever holds encrypted secrets.
- **The web build is served by the same service**, so the browser app and API share one domain.

## 2. Supabase

### Postgres
- Keep the schema the same shape: same tables and columns, `INTEGER` timestamps become `bigint`, JSON text columns stay `text` at first. Use `jsonb` later only where it helps.
- The SQL dialect is mostly compatible: `ON CONFLICT` (9 files) works as is. `INSERT OR IGNORE/REPLACE` (5 files) becomes `ON CONFLICT DO NOTHING/UPDATE`. `json_extract` (1 file) becomes `->>`. `?` placeholders become `$1…`, or keep `?` with a small wrapper.
- Schema changes move from the `addColumn` calls in `db.ts` to numbered migration files (`supabase/migrations/`), applied on deploy.
- Driver: `postgres` (porsager) or `pg`, with a small pool (about 10 connections), sized to the pooler's limit.

### Auth
- Supabase Auth replaces `auth_sessions` and the cookie (`lib/auth.ts`). Web, desktop and mobile all sign in with `supabase-js`: **Decided: Google (PKCE) and email codes** (Supabase's email OTP: a 6-digit code, no password). Configure a custom SMTP sender in Supabase before launch; the built-in one is rate-limited and meant for testing. The apps return through a deep link (`crewbot://auth-callback`).
- The server verifies the JWT on each request and on each WebSocket/SSE connect. `EventSource` and browser WebSockets can't send headers, so they get a short-lived ticket from `POST /api/ws-ticket`.
- `users.id` becomes the Supabase user id. Existing accounts are matched by email on first sign-in, and the old id is rewritten across tables once, in the migration script.

### Storage
- A private `attachments` bucket replaces `data/attachments` (9 MB today). The server uploads and downloads with the service key. Clients get files through the server, as now, or through short-lived signed URLs, which suit phones.

### Security
- **Row Level Security on, and no policies, on every table.** The anon key ships inside every app, so without this anyone could read the database directly through Supabase's REST API. The server connects as the database owner and isn't affected.
- Service role key and vault key: Railway variables only.
- Rate limits on sign-in, sending and uploads. Allowed origins: the web domain plus `capacitor://localhost` and `https://localhost`. The Electron app loads its UI from its own bundle and calls the API with a Bearer token.

## 3. Bot computers

The server already routes computer calls by id: `orgo.ts` sends `docker:` ids to `box/docker.ts` and everything else to Orgo. Keep that seam, and change what sits behind `local`.

### Orgo
No change. The server calls Orgo's API from Railway, and the screen relay connects to Orgo's WebSocket as it does today.

### Local computers (desktop app only)
Railway can't reach your PC. Your router and NAT block incoming connections, and Railway can't run Docker. So the desktop app dials out.

- **Computer Host.** A Node module inside the desktop app made from today's `box/docker.ts`: create, start, pause, bash, screenshot, file read/write, VNC port. It runs `docker` on that PC, using the same image (`docker/desktop`).
- **Connection.** One outbound WebSocket to `wss://<server>/api/hosts/connect`, authenticated with a device token. The desktop app gets the token once, after sign-in, by registering the device (a `hosts` table: user, device name, last seen, token hash). It reconnects with backoff and sends heartbeats every 15 s.
- **Protocol.** JSON requests with ids (`{id, op:'bash', computer, args}` → `{id, ok, result}`). Large files and the VNC stream go in binary frames on separate channel ids, so a screenshot never blocks a command.
- **Server side.** A `remoteBox` implements the same methods as `dockerBox`, but each call goes over that user's host connection. `vnc.ts` relays the screen from the host's channel instead of `127.0.0.1:<port>`. Playwright needs no change: it already runs inside the computer, driven through `bash`.
- **Ids.** Local computers get `local:<hostId>:<name>`, so a user with two PCs knows which one each Bot lives on.
- **When the desktop app is offline.** Every call to that computer fails fast with "Your PC is offline". The Bot is told the same thing and doesn't retry in a loop. Routines that need the computer wait (up to a set limit) and run when the host reconnects, and the user is notified. The sidebar shows an "offline" badge on Bots whose computer is on a sleeping PC.
- **Keeping the PC available.** The desktop app has options to start with the computer, stay in the tray when the window closes, and keep the PC awake while Bots are working.
- **Security.** The host runs only the fixed operations above, never arbitrary host commands; `bash` runs inside the container. The device token can be revoked from Settings. The server checks that the host belongs to the user who owns the Bot.

### Mobile
Mobile never creates local computers. "Local computer" is hidden in the mobile app's create/edit screens. Bots on a local computer work from the phone while the PC's desktop app is online, through the same relay; the phone talks only to Railway. The screen viewer on the phone streams through `vnc.ts` exactly like Orgo.

## 4. Desktop app: Electron

This changes the earlier plan (Tauri). The desktop app now has to run Node code that controls Docker. Electron runs the existing `box/docker.ts` almost unchanged, while Tauri would need a separate Node sidecar binary. Electron's larger installer is the price.

- `apps/desktop/`: Electron main process, which runs the Computer Host, tray, auto-start, deep links and notifications. Its window loads the bundled `web/dist`.
- **First-run checks.** Is Docker Desktop installed and running? If not, the app shows how to install it, and local computers stay off until it is. It builds or pulls the computer image with progress.
- **Disk guard.** It reports Docker disk use in Settings and applies the Chrome cache limits already in `computer.ts`. It offers "Clean up" (prune) when free space is low.
- **Updates and installers.** **Decided: Windows first** — an NSIS installer, code-signed, with `electron-updater`. Docker Desktop on Windows uses WSL 2, so the first-run check covers WSL too. macOS (notarized) and Linux (AppImage/deb) come later; keep paths and the Docker calls platform-neutral so they're a packaging job, not a rewrite.

## 5. Mobile app: Capacitor

- `apps/mobile/`: Capacitor around the same `web/` build (bundled in the app, not loaded from the website, which Apple requires).
- **Sign-in:** `supabase-js` with the system browser and a deep link back to the app. The session is kept in secure storage.
- **Push notifications** through FCM (Android) and APNs (iOS, via FCM). A `devices` table holds each phone's push token. The server pushes when a Bot replies, asks a question or needs an approval and the user has no open connection. Tapping the notification opens that chat.
- **Catching up.** On resume, the app reloads anything changed since its last revision (`afterRev`, already in the client), then reconnects live events.
- **Phone layout:** the sidebar becomes a drawer (departments help here), the composer stays above the keyboard, the screen viewer gets pinch-zoom and tap-to-click, and the camera and file pickers attach files.
- **Store builds:** TestFlight and Play internal testing first.

## 6. Shared code changes (web and server)

1. **API address setting:** `VITE_API_URL` (empty on the web build, the Railway URL in the apps), used by `lib/api.ts`, `lib/configApi.ts`, events, attachments, the screen viewer and voice.
2. **Auth on every request:** the server accepts a Supabase JWT as `Authorization: Bearer`, or a cookie on the web if you keep one. `userFromRequest` replaces the cookie-only code.
3. **ws-ticket** for SSE, VNC and voice.
4. **Platform flag** (`web`/`desktop`/`mobile`): hides local-computer creation on mobile and web, and shows the "Your PC" status on desktop.
5. **API version:** `/api/health` returns `minClientVersion`, so an old phone app can show "please update" instead of breaking.

## 7. Moving existing data

**Decided: migrate the current data.**

A one-time script (`server/scripts/migrate-to-supabase.ts`):
1. Reads `data/teammates.db` (11 MB) table by table and inserts the rows into Postgres in batches, keeping ids.
2. Uploads `data/attachments/*` to the Storage bucket under the same keys.
3. Creates the Supabase Auth users by email, then rewrites `user_id` everywhere to the new ids.
4. Checks row counts and file counts match, and opens a few vault secrets with the vault key to prove they still decrypt.

Run it once as a rehearsal against a Supabase branch or a test project. Then do the real cutover: stop the local server, run the script, deploy, sign in. Keep the SQLite file as the backup. Nothing is deleted.

## 8. Order of work

| Phase | What | Done when |
|---|---|---|
| 0 | Regions: Singapore for both (decided). Create the Supabase project (Pro) and the Railway project. Run a 24-hour connection soak test from Railway to the pooler | Pooler latency is steady and there are no drops |
| 1 | **Data layer:** a `db` wrapper over Postgres, all 361 calls made async, migrations, tests running against a local Postgres (Supabase CLI) | All server tests pass on Postgres |
| 2 | **Auth + Storage:** Supabase sign-in on the web, JWT checks, ws-ticket, attachments in Storage, RLS locked | You can sign in and chat on the web against Supabase |
| 3 | **Railway deploy:** Dockerfile, health check, graceful shutdown, variables, run the migration script, Orgo computers | The web app works 24/7 from the Railway domain with your real data |
| 4 | **Desktop app:** Electron shell, sign-in, Computer Host, `remoteBox`, screen relay over the host, offline handling, installer | A Bot on Railway uses a Docker computer on your PC, and you can watch its screen |
| 5 | **Mobile app:** API URL, phone layout, Capacitor, push, resume catch-up | A test build on your phone chats, gets push, and watches Orgo and local computers |
| 6 | Store releases, code signing, monitoring (error tracking, uptime alerts), backups check | Released |

Phases 1–3 come first and in that order. **Decided: desktop (phase 4) before mobile (phase 5)**, so local computers are back soon after the move; mobile can start once phase 4's host connection works. Until phase 4 is done, local Docker keeps working only when you run the server on your own PC, as today.

## 9. Risks and how the plan handles them

| Risk | Handling |
|---|---|
| Async rewrite introduces race conditions (code that relied on SQLite being synchronous) | Use transactions where several statements must happen together; the existing tests run on Postgres; check the agent loop and queue carefully |
| Query latency makes Bots feel slower | Same region; cache hot reads (bot settings, providers) in memory, as some already are; batch inserts during streaming |
| Pooler connection limits | Small pool (about 10); Supabase Pro limits; no connection per request |
| PC asleep when a routine runs | Routines wait for the host and notify you; a keep-awake option; Orgo for Bots that must run 24/7 |
| Railway redeploy mid-turn | Graceful shutdown plus the resume on start that already exists |
| Anon key exposure | RLS on all tables with no policies; only Auth is used from clients |
| Vendor lock-in | Plain Postgres and S3-style storage; the only Supabase-specific piece is Auth's JWT check |

## Decisions to make

1. ~~**Region**~~ — decided: **Singapore** for both Supabase (`ap-southeast-1`) and Railway.
2. ~~**Sign-in methods**~~ — decided: **Google and email codes**.
3. ~~**Existing data**~~ — decided: **migrate**.
4. ~~**Desktop platforms**~~ — decided: **Windows first**, macOS and Linux later.
5. ~~**Desktop or mobile first**~~ — decided: **desktop first**.
