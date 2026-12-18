# Crewbot project memory

The working notes for this project: what it is, how it's run, the rules the owner set, what's done, what's in progress and what's next. Read this before starting work, and update it when something important changes (a decision, a finished phase, a new rule).

Last updated: 2026-12-18 (several AI providers and the paid-model budget guard deployed (f685586, migrations 007/008 ran on Railway) and released as desktop 0.2.4; paid-models plan written; subscription sign-in dropped for now; key cards for Bots (request_secret), every Bot sees all saved keys and logins, "[Stay silent]" notes suppressed, Bots told to grade work themselves, a vision helper reads pictures for text-only models; committed and pushed 2026-12-18. Earlier: pictures in PDFs, Voice ID and automatic tasks deployed 2026-12-18 (c4a3ca3, ae6cf7c); desktop installer 0.2.0 built).

## What Crewbot is

A web app where a user runs a team of AI "Bots" (assistants with their own chat, memory, skills, routines, connected apps and a computer to work on). One Bot is the primary one, the **Chief of Staff** (`is_primary`; called Jared in the owner's account). Bots can message each other, work in group chats, start temporary helpers, and use Composio apps (Google Drive, Gmail and others).

## Repository layout and stack

- `server/`: Hono API on Node (runs with `tsx`), the agent loop, routines, Telegram, the screen relay (VNC), Bot computers. Port 8787.
- `web/`: React + Vite UI. Port 5173. The web typecheck also covers server files it imports.
- `docker/desktop/`: the image for local Bot computers (Ubuntu desktop with Chrome, Playwright MCP). `playwright.sh` is also copied into the Railway image (the server installs it into Bot computers).
- Branding: the logo is `assets/icon.svg` (pink-orange face); `web/public/logo.svg` and `favicon.svg` are copies, and the desktop icons in `apps/desktop/build` and `static` are drawn from it.
- `apps/desktop/`: the Windows desktop app (Electron + electron-builder). Its own `package.json` and `node_modules`, not an npm workspace.
- `docs/`: `ARCHITECTURE.md`, `ARCHITECTURE-24-7.md` (the agreed hosting plan), `DEPLOY.md` (step-by-step deploy guide), `PLATFORMS-PLAN.md` (superseded, kept for reference).
- Root `Dockerfile`, `.dockerignore`, `railway.toml`: the Railway image (API and web app on one port).
- `data/`: local data. `teammates.db` is the old SQLite database (kept as a backup); `pg/` is the new embedded Postgres; `attachments/` holds uploaded files.
- `.claude/launch.json`: dev servers named `server` and `web`.

Key server files:
- `server/src/db.ts`: database layer (Postgres; see "Phase 1" below).
- `server/migrations/`: numbered SQL schema files, applied once each at startup.
- `server/src/agent/loop.ts`: the agent loop (`runTurn`, per-Bot queue, triggers: user, routine, bot, system, lesson, resume).
- `server/src/agent/tools.ts`: Bot tools and the allow/ask/block policy (`policyFor`).
- `server/src/agent/prompt.ts`: the system prompt, including the reply style section.
- `server/src/computer.ts`, `server/src/orgo.ts`, `server/src/box/docker.ts`: Bot computers (Orgo cloud or local Docker).

## How to run and check

- Dev: `npm run dev` in `server` and in `web`, or the `server` and `web` entries in `.claude/launch.json`.
- Server tests: `npm test` in `server` (88 tests, all pass on 2026-12-13; under heavy load a few files can time out, rerun before assuming a failure). Tests use `DATABASE_URL=memory://`. `server/test/supabase-auth.test.ts` covers Supabase sign-in and the desktop sign-in flow.
- Typecheck: `npx tsc -p tsconfig.json --noEmit` in `server` and in `web`. `server/tsconfig.test.json` also checks the test files (3 old errors there are known and harmless: `.ts` import paths and two lines in `bot-message.test.ts`/`telegram.test.ts`).
- Local test account (dev sign-in): `tester@example.test`, with Bots Quinn (primary) and Bee.
- Desktop app: `npm start` in `apps/desktop` runs it from source against `http://localhost:8787`. `npm run dist` builds `release/Crewbot-Setup-<version>.exe`; set `CREWBOT_SERVER_URL` to bake in the Railway URL. Keep `ELECTRON_CACHE` and `ELECTRON_BUILDER_CACHE` on D: (C: is nearly full).
- Docker image check: `docker build -t crewbot .` at the repo root, then run it with `DATABASE_URL=memory://` and open `/api/health`. Remove the image afterwards to free C:.

## Rules from the owner

- **Commit or push only when asked.** Nothing from the recent work is committed yet (about 120 changed or new files in the working tree).
- **Ask before spending real model credits** or using the owner's accounts.
- **Ask before** deploying to Railway, recreating the Supabase project, writing data into Supabase (the migration run, test uploads), or changing Supabase dashboard or Auth settings.
- **Never expose secrets**: Telegram token, API keys, passwords, Supabase keys. Supabase keys are typed into `.env` through `server/scripts/set-supabase-env.ps1`, never pasted in chat.
- **Leave `server/src/providers/adapt.ts` and `web/src/components/cards/Cards.tsx` as they are.**
- **The auto-saved `SECRET`, `SECRET_2`… vault entries holding Google Drive IDs are intentional.** The owner uses them. Never delete vault entries without asking, and back up before any deletion.
- Auto's "Powerful" model stays Mistral Large 1T.
- **Paid models with a spending guard (2026-12-18): plan in `docs/PAID-MODELS-PLAN.md`; the owner chose to build several providers first. Phase 1 is built and deployed (f685586):** migration `007_extra_providers.sql` adds `extra_providers` next to the main `ai_providers` row. Models on them are written `slug::model` (slug fixed at creation), and `withModel()` in `providers/auto.ts` switches to that provider. An unknown, turned-off or other user's slug falls back to the main default model. Their free models join Auto's free pool, and `/current-models` lists their models. Routes are `/api/ai-provider/extra` (GET, POST, PATCH, DELETE, `/test`, which lists models and spends no tokens). UI (owner's choice, 2026-12-18, uncommitted): one "Your providers" list in Settings → AI provider (`ProviderList` in `ExtraProvidersSection.tsx`): the default provider first (its form opens with Edit), then the others. "Make default" swaps one in (`makeExtraDefault` in `store.ts`, `POST /api/ai-provider/extra/:id/default`): the old default joins the list and saved model choices (Auto tiers, free list, Bots' models, prices) are rewritten. The Auto pickers always list every model from every provider, free ones tagged; "Free models only" still decides what Auto uses. The main default model can't be a `slug::` model. **Budget guard built and deployed too (2026-12-18, f685586):** migration `008_budget.sql` (`spend_limits`, `model_prices`, `usage_events.cost_usd`). `providers/budget.ts`: `reserveCall` before each model call in `agent/loop.ts` (`callModel`), holds the estimated cost (input estimate + 8k output) so parallel Bots can't pass a limit together; `chargeCall` records the real cost; limits per 24 h, per calendar month (UTC) and per request; free models are never limited; a blocked paid call carries on with a free model (`freeFallback`) and tells the Bot. Prices: owner's own (`model_prices`) > provider listing (OpenRouter `pricing`) > built-in table (Grok 4.7 $2/$6). With limits on, a paid model with no price isn't used. With limits on, background work (`backgroundProvider`) uses a free model. With limits on, voice calls and the vision helper also use free models only. Limits are off until the owner switches them on. Voice ID showed "Not available on this server" on the live app (2026-12-18): likely cause (2026-12-18): the Railway service's builder setting is RAILPACK while `railway.toml` asks for DOCKERFILE, so the image may lack the ONNX model and ffmpeg. With the owner's OK the service builder was set to Dockerfile (`dockerfilePath`) and redeployed. The server now logs Voice ID status at startup (`logVoiceprintStatus` in `voiceprint-engine.ts`); deploy 915a86d logged `[voiceprint] model found at /app/server/models/voxceleb_resnet34.onnx`. Owner still to confirm the Settings page shows it as available. UI: `SpendLimitsSection.tsx` under Settings → AI provider; routes `/api/ai-provider/budget`, `/budget/price`. Still to build: the Premium tier and per-Bot paid permission. A new Premium tier sits above Powerful (Powerful stays Mistral Large). Owner still to choose limits. The new Settings section hasn't been seen in a browser yet.
- **Subscription sign-in (Grok/ChatGPT plan usage instead of API keys) is dropped for now (2026-12-18).** No provider lets a new app use a plan: xAI only lets allowlisted apps use its subscription OAuth (no public client registration), "Sign in with ChatGPT" is a 16-partner preview, and Anthropic bars third-party use. Borrowing another app's client ID was rejected. Revisit only if xAI or OpenAI opens registration or approves Crewbot.
- Other sessions sometimes edit this same folder (for example `web/src/components/BotThreadView.tsx`, mentions, `server/test/link-*`). Don't revert or commit their files.

## Done (uncommitted)

1. **Smarter Bots on cheap models**, with an eval (`server/eval/`).
2. **Built-in Obsidian skill and memory** for every Bot (`server/src/agent/builtin-skills.ts`); Settings shows it as "Built-in".
3. **`app_control` tool for the Chief of Staff** (`server/src/agent/app-control.ts`): read and change app settings and Bots; risky actions ask first.
4. **Status questions go to the owning Bot**: `ask_user` refuses to ask the user about another Bot's work (habit 7 in the prompt).
5. **Reply style like Grok Bot's Bots**: a short "on it" line, then one to three short plain paragraphs; no headings, tables or emoji checks.
6. **Storage fix for Bot computers**: Chrome's on-device AI model download is blocked and caches are capped (`server/src/computer.ts`). Docker images and build cache were pruned (54 GB). Still to do by the owner: shrink the Docker virtual disk with `wsl --shutdown` then `Optimize-VHD ...docker_data.vhdx -Mode Full` in an admin PowerShell.
7. **Handoffs** (`server/src/agent/handoffs.ts`): when a Bot hands work to another Bot, the answer comes back automatically, and a failed task reports back instead of leaving the Chief of Staff waiting.
8. **In-app file viewer** (`web/src/components/FileViewer.tsx`): images, PDF, Word (.docx via `docx-preview`), video, audio, text. HTML is shown as text, never run.
9. **Departments** (`web/src/components/Departments.tsx`): group Bots and group chats under folding sidebar headings; a department can start a group chat with its Bots.
10. **Privacy filter no longer breaks links** (`server/src/privacy-detect.ts`, `server/src/privacy.ts`): nothing inside a URL is hidden; real keys and card numbers still are.

## The 24/7 plan (agreed)

Full plan: `docs/ARCHITECTURE-24-7.md`. Decisions made:

1. **Region: Singapore** for both Supabase (`ap-southeast-1`) and Railway. The first Supabase project was made in Sydney by mistake; on 2026-12-13 the owner chose to **recreate it in Singapore** and created it (pooler host `aws-1-ap-southeast-1`); its keys are in the root `.env`. On 2026-12-13 the schema (001, 003, 004) was applied: 39 tables, RLS on for all, no policies, 0 users. The private `attachments` bucket was created. The anon key reads nothing; JWKS has 1 key. The Supabase connector in Claude sees a different organization ("CAPSTONE", no projects), so don't create projects through it. The Sydney project is left alone; deleting it is the owner's call.
2. **Sign-in: Google and 6-digit email codes** (Supabase Auth). A custom SMTP sender is needed before launch.
3. **Existing data is migrated** to Supabase.
4. **Desktop app: Windows first** (Electron), macOS and Linux later.
5. **Desktop app before the mobile app** (Capacitor).

Shape: the server runs on Railway (one instance, always on); Supabase provides Postgres, Auth and Storage. Bot computers are Orgo (cloud) or local Docker on the PC running the desktop app, which connects out to the server over WebSocket. The mobile app can't host computers; it uses Orgo and the desktop's computers while the desktop app is online.

Phases:
- 0: projects created, connection soak test from Railway to the Supabase pooler.
- 1: data layer on Postgres. **Done.**
- 2: Supabase Auth and Storage, row-level security locked. **Done (code). Google sign-in still needs turning on in the Supabase dashboard.**
- 3: Railway deploy, migrate real data. **Ready; waiting on the owner's region decision and go-ahead.** Steps in `docs/DEPLOY.md`.
- 4: Electron desktop app with the Computer Host. **Done** (not yet released): tray, start with Windows, browser sign-in, updates, installer, and Local Docker computers run on the PC by the desktop app.
- 5: Capacitor mobile app with push.
- 6: store releases, monitoring.

## Phase 1 status (completed 2026-12-13)

Done:
- `server/src/db.ts` is a Postgres layer with the old API made async (`db.prepare(sql).get/all/run`, `db.exec`, `db.transaction(async () => …)`). `?` placeholders are numbered automatically. Errors include the failing SQL (never the values).
- Connection choice: `DATABASE_URL` set to a `postgres://` URL uses the `postgres` driver; unset uses embedded PGlite in `data/pg`; `memory://` is a throwaway database for tests.
- **The Supabase connection string is stored as `SUPABASE_DB_URL`, not `DATABASE_URL`**, so local dev never connects to Supabase by accident. On Railway, set `DATABASE_URL` from it.
- Schema: `server/migrations/001_initial.sql` (36 tables), generated from the SQLite schema. All `CREATE TABLE`/`ALTER TABLE`/`PRAGMA` code was removed from the modules.
- About 1,000 database calls now `await`; 282 functions became async (a ts-morph codemod plus hand fixes for `.map`/`.filter` callbacks, hooks and tests).
- SQLite-only SQL rewritten: `INSERT OR REPLACE/IGNORE` → `ON CONFLICT`, `IS ?` → `IS NOT DISTINCT FROM ?`, `json_extract` → `->>`, `date(...,'unixepoch')` → `to_char(to_timestamp(...))`, voice search `LIKE` → `ILIKE`, a `GROUP BY` fix.
- `appendRow` and `updateRow` (`server/src/store.ts`) are single atomic statements, so concurrent writes on Supabase can't collide. Streaming deltas and Telegram events are written one at a time, in order.
- `process.on('unhandledRejection')` logs instead of crashing the server.
- **SQLite import**: `server/src/import-sqlite.ts`. It runs automatically on the first start of an empty embedded database next to `data/teammates.db`. For Supabase it runs by hand with `npm run db:import-sqlite` (with `DATABASE_URL` set). A dry run on a copy of the real database copied all 9,621 rows, none skipped.
- All 75 server tests pass; server and web typechecks are clean.
- Supabase keys are now saved in `.env` (`SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_DB_URL`).
- **Dev server restarted on Postgres (port 8787). Automatic SQLite import confirmed — data present (Quinn, Bee, messages, attachments, departments).**
- **All API endpoints verified: /api/bots (2 bots), /api/tasks, /api/computer, /api/bots/:id/rows (chat history with messages, tool calls, voice events, attachments), /api/bots/:id/routines.**
- Latency test from this PC to the Supabase pooler: avg 169 ms, P99 172 ms; soak 30 s with 10 concurrent: 49 QPS, 0 errors. **The project is in Sydney (ap-southeast-2), not the agreed Singapore, so these numbers don't stand for the planned setup.** Script: `server/scripts/latency-test.ts`.

Not done yet:
- Latency and soak test from Railway to the Supabase session pooler.
- Backup of the pre-codemod server code: `C:\Users\Eric\AppData\Local\Temp\claude\s\431829614687\scratchpad\backup-pre-codemod` (temporary folder; may be cleared).

## Deploy readiness (2026-12-13)

The other agent's phase 2 work was reviewed and fixed. What exists now:

Sign-in (Supabase Auth):
- The web sign-in page shows "Sign in with Google" and "Email me a code" (6-digit code) when the server has `SUPABASE_URL` and `SUPABASE_ANON_KEY`. The dev sign-in form only works on localhost.
- The browser proves identity with Supabase, then posts the access token to `POST /api/auth/supabase`. The server checks it against `<SUPABASE_URL>/auth/v1/.well-known/jwks.json` (issuer, audience `authenticated`, no anonymous users, no password sign-in) and sets the normal Crewbot session cookie. Files: `server/src/lib/supabase-auth.ts`, `server/src/accounts.ts`, `web/src/lib/supabase.ts`, `web/src/components/SignIn.tsx`.
- Accounts are linked by `users.supabase_uid` (migration 003), or else by email. User ids never change, so migrated data stays with its owner. New accounts need `ALLOWED_EMAILS` (or a localhost server), as before.

Desktop sign-in (Google refuses sign-in inside app windows):
- The app calls `POST /api/auth/desktop/start`, opens the browser at `APP_URL/?desktop=<code>`, the user approves in a dialog (`DesktopApproveModal`), and the app polls `POST /api/auth/desktop/claim` for the session cookie. Codes last 10 minutes and work once. Files: `server/src/desktop-auth.ts`, migration 004 (`desktop_logins`), `web/src/lib/desktop.ts`.

Data and files:
- Migrations run from `server/src/db-drivers.ts`. On a Postgres server, every table gets row-level security turned on with no policies (only the server can read data). The broken migration 002 was deleted; old databases still list it in `schema_migrations`, which is harmless.
- Attachments follow the database: on Supabase Postgres with the service key they go to the private `attachments` bucket; otherwise to `data/attachments`. Deleting a Bot deletes its files.
- `npm run db:migrate-to-supabase -w server -- --dry-run` (read only) then `-- --replace` copies `data/pg` (the newest data) into `SUPABASE_DB_URL` and uploads `data/attachments`. The dry run found 9,551 rows in 30 tables and 25 files. A rehearsal into a throwaway database matched every table's row count. **Not run against Supabase yet**: it needs the owner's yes, and the local server must be stopped first.
- `DATABASE_URL` was removed (commented out) from the root `.env` and `server/.env`, so local dev uses the embedded database again.

Hosting:
- The root `Dockerfile` builds web and server and runs `node server/dist/index.js` on port 8080. A test build ran and served `/api/health` and the web app. `railway.toml` sets one replica and the health check. `GET /api/health` checks the database.
- Railway needs the same `SESSION_SECRET` as local, or the migrated vault secrets and provider keys can't be decrypted.

Desktop app (`apps/desktop`):
- Replaced the other agent's Electron Forge scaffold. The window loads the hosted web app; `static/setup.html` shows when the server can't be reached and lets the user change the address. Tray menu: open, start with Windows, keep running when closed, server address, check for updates, quit. One instance only. Links to other sites and app connections (OAuth) open in the system browser.
- Updates come from GitHub Releases of `psycho2716/crew-bot` (`npm run release` with `GH_TOKEN`); the repo has no releases yet. The installer is unsigned (SmartScreen warns).
- Checked: runs from source and packaged; dev sign-in, the offline page, Try again, saving a server address, and the full browser sign-in inside Electron (start, approve, claim, cookie set, signed in after reload; the system browser was stubbed) all work against the local server.
- The other agent's Vite dev server for the old desktop renderer (port 5173, node process running `apps/desktop/node_modules/vite`) may still be running; its files were deleted. It is safe to stop.

Still open:
1. **Region**: done. The Singapore project is set up and empty. Data migration and the Railway deploy still need the owner's yes.
2. Supabase dashboard: turn on Google (needs a Google Cloud OAuth client), set the Site URL and redirect URLs to the Railway URL, put `{{ .Token }}` in the Magic Link and Confirm signup emails, set up custom SMTP.
3. Not tested for real: Google sign-in, sending an email code, and Storage uploads (each would use the owner's accounts).
4. Then: migrate the data, deploy to Railway, build the installer with the Railway URL.
5. Later: code signing; macOS/Linux desktop builds.

## Live deploy (done 2026-12-13)

- Code is on GitHub `psycho2716/crew-bot` `main`. Railway and Vercel both deploy on every push to `main`.
- Web: Vercel project `crewbot-app` (team "My Projects"), https://crewbot-app.vercel.app (`crewbot.vercel.app` and `crew-bot.vercel.app` belong to others). Builds from the repo root (`vercel.json`: `npm run build -w web`, output `web/dist`) and rewrites `/api/*` to Railway, so the session cookie stays first-party. Vercel can't proxy WebSockets, so the live screen asks `POST /api/bots/:id/screen-ticket` for a one-time `wss://` address on the Railway server (`screenTicketUrl` in `server/src/vnc.ts`).
- Server: Railway project "Hobby Projects", service `crewbot-api` (Singapore), https://crewbot-api-production.up.railway.app, healthcheck `/api/health`, uses the Singapore Supabase project. Variables: `SERVER_URL`, `APP_URL` (the Vercel URL), `LOCAL_DOCKER=0`, `DATABASE_URL` = `${{SUPABASE_DB_URL}}` (without it the image tries an embedded database in `/app/data` and crashes), plus the secrets from `server/scripts/set-railway-env.ps1` (reads `.env`, never prints values, makes a new `SESSION_SECRET`, asks for `ALLOWED_EMAILS`; three emails are allowed). The Railway CLI is installed globally and signed in as the owner.
- The desktop app must point at the Railway URL (its Computer Host is a WebSocket).
- Installer 0.2.5 built 2026-12-18 (one provider list with Make default; 0.2.0–0.2.4 earlier that day) with `CREWBOT_SERVER_URL=https://crewbot-api-production.up.railway.app` (always set it: without it the app points at localhost:8787): `apps/desktop/release/Crewbot-Setup-0.2.5.exe` (122 MB, unsigned). Published as GitHub releases v0.2.2 to v0.2.5 on 2026-12-18 (https://github.com/psycho2716/crew-bot/releases, with the .exe, .blockmap and latest.yml). The repo was made public the same day at the owner's request; the base code is MIT-licensed (Nick Vasilescu). The owner chose to keep their Gmail as the author email on the old commits.. Build command from `apps/desktop` (PowerShell): set `ELECTRON_CACHE=D:\Projects\tools\electron-cache`, `ELECTRON_BUILDER_CACHE=D:\Projects\tools\electron-builder-cache`, `CREWBOT_SERVER_URL`, then `npm run dist`.
- Data migrated 2026-12-14: `npm run db:migrate-to-supabase -w server -- --replace` copied all 9,662 local rows (counts matched) and 25 attachment files into the Singapore project. Railway's `SESSION_SECRET` is the local one, so the vault secrets decrypt there; the env script now copies it from `.env` instead of making a new one. The local install still has its own copy in `data/pg`; from now on the live data is in Supabase, so don't run the local server against the same Telegram bot at the same time as Railway.
- Still the owner's: Supabase Auth Site URL and redirect URLs for https://crewbot-app.vercel.app, the Google provider, SMTP. Not yet checked: that `/api/events` (SSE) stays open through the Vercel rewrite after signing in.

## Computer Host (phase 4, built 2026-12-13)

- Local Docker computers can run on the user's PC through the desktop app, so a server on Railway (no Docker) can still use them.
- Server: `server/src/box/host.ts`. The desktop app connects to `wss://<server>/api/host/connect` with the session cookie (foreign `Origin` refused). Calls for a `docker:` computer go to its owner's connected desktop app, else the server's own Docker, else fail with "Your desktop app is offline". `LOCAL_DOCKER=0` turns off the server's own Docker (set it on Railway). VNC and file downloads use a second, one-time socket (`/api/host/stream/<token>`, 30 s, owner only). Download links are one-time tokens kept on the server. A newer desktop app for the same user takes over (old one closed with 4000), except that an app without Docker doesn't push out one with Docker unless the tray's "Host Bot computers on this PC instead" forces it (closed with 4009). Signing out in the window reconnects the host, so it never serves the old account. The desktop app only accepts sane image/resolution/RAM/CPU settings from the server.
- The Docker code is `server/src/box/docker-core.ts` (`makeDocker(config)`, no server imports), shared by the server (`box/docker.ts`) and the desktop app (`apps/desktop/src/host.ts`, bundled by esbuild). The desktop app only runs the allow-listed methods and only on `docker:teammates-box-<its user>`. The installer ships `docker/desktop` as `resources/docker-desktop` for the first image build.
- Tests: `server/test/computer-host.test.ts` (fake desktop app over real WebSockets: auth, isolation between users, disconnect, takeover, VNC and file streams).
- Checked end to end on 2026-12-13 with a server on port 8797 (`server-no-docker` in `.claude/launch.json`: `LOCAL_DOCKER=0`, in-memory database) and the desktop app from source: switch to Local Docker, screen relay handshake, screenshot and Library download all went through the desktop app.
- Settings → Computer explains where Local Docker runs (this PC through the desktop app, or the server).
- The server's own Docker path (no desktop app; how the owner runs Crewbot locally) was rechecked after the refactor: screen relay, screenshot, one-time download. `server-own-docker` in `.claude/launch.json` runs that check setup on port 8797.
- Avatars: pupils now show from 18 px (`PUPIL_MIN_SIZE` in `web/src/avatar/BotAvatar.tsx`, was 26), so the chat header pill (24 px) has them.

## Document tools (built 2026-12-17, pushed to main)

- The owner's document-editing rules are in every system prompt, word for word (`DOCUMENT_RULES` in `server/src/agent/builtin-skills.ts`, shown under "## Documents" in `prompt.ts`). Only the closing "My edit request: [...]" template line was left out, because the request is the user's message.
- Built-in `documents` skill (same file) with the commands. Both built-in skills fit the 6000-char skill budget together; a test in `server/test/builtin-access.test.ts` checks that.
- Bot computers get the toolkit from `docker/desktop/doctools.sh`: LibreOffice (writer/calc/impress, no GUI), poppler, qpdf, Tesseract, pandoc, metric-compatible Office fonts (Carlito, Caladea, Liberation), a Python venv at `/opt/doctools/venv` (python-docx, openpyxl, python-pptx, docxtpl, lxml, pillow, pdfplumber, PyMuPDF, pypdf, pandas, pytesseract, mammoth), and Node libs at `/opt/doctools/node` (mammoth, pdf-parse, exceljs, docx, pptxgenjs). Wrappers: `teammates-doc`, `docpython`, `docnode`.
- `docker/desktop/teammates-doc.py`: `inspect`, `text` (OCR for scans), `replace` (edits only the matching `<w:t>`/`<a:t>` runs, keeps rPr, re-zips the same parts in the same order), `set-cell` (keeps the cell style), `fill` (docxtpl templates), `diff` (canonical XML per part), `render`, `compare` (page-by-page pixel diff with marked images), `check`.
- **Pictures in PDFs** (added 2026-12-17, toolkit version 2, image `teammates-desktop:5`): `teammates-doc text` now also OCRs pictures on text pages and flags pages with vector charts; `teammates-doc images F.pdf DIR` saves each picture (with its OCR text) plus whole-page PNGs for pages with pictures or vector charts, and an `index.json`. The `view_image` Bot tool (`server/src/agent/view-image.ts`) shrinks a picture or one PDF page to a JPEG (longest side 1600 px) on the Bot's computer and returns it as image input, so the model actually sees charts and photos. Tested in a container: OCR of a picture with text, a photo, a vector bar chart page, and byte-exact chunked read-back. Bumping `DOCTOOLS_VERSION` makes older computers reinstall the toolkit on first use.
- Baked into the image (tag now `teammates-desktop:5` in `server/src/box/docker.ts` and `apps/desktop/src/host.ts`). Older computers and Orgo cloud computers install it on first use: the `shell` tool calls `ensureDocTools()` (`server/src/doctools.ts`) when a command uses these tools; the install runs detached and is polled for up to 4 minutes. `DOCTOOLS_VERSION` must match the number in the Dockerfile's RUN line.
- Research: Grok Bot's docs list built-in Word/Excel/PowerPoint/PDF skills but say nothing about how formatting is preserved, so the method here is the owner's.
- The Railway server image must ship `doctools.sh` and `teammates-doc.py` (root `Dockerfile` COPY plus `.dockerignore` exceptions), since the runtime installer reads them from disk.
- Install liveness is by PID (`/tmp/teammates-doctools.pid`), so a dead install is retried instead of reporting "still installing" forever. The shell hook only fires when a tool is run as a command (start of line, after a pipe, `;`, `&&` or `$(`), not when its name is merely mentioned.
- Checked 2026-12-17 in a freshly built `teammates-desktop:4`: a replace changed one `<w:t>` and left the other 16 parts the same and in order; compare showed only the edited line changed on page 1, with page 2 identical; set-cell kept the cell's bold red style; text across formatting runs, OCR and the Node libraries worked. Not yet run on an Orgo cloud computer (that would use the owner's Orgo account).
- Template test 2026-12-17: filled the owner's RSU OBE syllabus template (Drive file `RSU-OBE-Syllabus-Template.docx`) as IT 223 Information Management using only `teammates-doc replace` (23 placeholders) plus a `docpython` script that clones the template's own paragraphs for lists and table rows. Result opened clean (`check`), changed only document.xml, footer1.xml and numbering.xml, and rendered with the same layout (7 to 9 pages from the added content). Lessons for the skill: lists that share a `numId` continue numbering across table cells, so each cell needs a new `w:num` with `startOverride`; placeholder rows can differ from each other (only Topic 1 had a red SDG slot). `server/test/computer-host.test.ts` now expects `teammates-desktop:5`.
- Supabase Auth email templates (Crewbot project, ap-southeast-1, ref in the dashboard URL), changed 2026-12-17 with the owner's OK: Confirm sign up, Magic link or OTP and Reauthentication now send the code (`{{ .Token }}`) instead of a link; Invite user, Change email address and Reset password keep their link. All six use one Crewbot layout: gradient bar and logo (`#F93498` to `#FD690F`, drawn in HTML/CSS because Gmail blocks SVG images), table layout with inline styles. The security notice templates are switched off and were not changed. Email OTP length was 8; set to 6 on 2026-12-17 with the owner's OK (expiry stays 3600 s), matching the sign-in page. The dashboard also shows "Grace period is over" (quota) for the organization.
- Mobile composer: on screens up to 760 px the model chip is a 32 px icon (`.model-chip__glyph`; name in the tooltip and aria-label) and the picker opens full width above the input (`web/src/styles/responsive.css`). Live on Vercel since commit 571963c (2026-12-17).

## Voice ID and automatic tasks (built 2026-12-17, deployed 2026-12-18)

- **Voice ID**: the primary Bot (Chief of Staff) checks spoken requests against the owner's voiceprint. The owner chose: if the voice is not recognised, every tool action asks for approval and "Always allow" is off for that turn (built-in tools like ask_user, react, load_tools, use_skill stay free). Typed text is never gated, and an account with no voiceprint is never gated.
- Model: WeSpeaker ResNet34 (VoxCeleb, ONNX, 256-dim) run with `onnxruntime-node`; ffmpeg decodes audio to 16 kHz. Local copy in `server/models/` (gitignored); the root `Dockerfile` downloads it at build time and checks its sha256, installs ffmpeg in the runtime stage, and prunes the macOS/Windows onnxruntime binaries. Env: `VOICEPRINT_MODEL`, `FFMPEG_PATH`, `VOICEPRINT_THRESHOLD` (default 0.55).
- Files: `server/src/voiceprint-features.ts` (Kaldi fbank + CMN, pure), `voiceprint-engine.ts` (decode + embed), `voiceprint.ts` (profiles in `voice_profiles`, migration 005, embedding AES-GCM encrypted; `/api/voiceprint` enrol/test/delete; one-time check ids). The client only ever sends a server-issued `voiceCheck` id (single use, same user, 10 min); it can never claim "verified".
- Sources: composer dictation (`/api/voice/stt` returns `voiceCheck`, sent with the message), voice calls (`web/src/voice/speaker-sampler.ts` cuts caller utterances and posts them to `/api/voice/speaker`), Telegram voice notes (transcribed and checked in `telegram.ts`). Gating is in `processCalls`/`resolveApproval` in `server/src/agent/loop.ts`.
- UI: Settings, Voice, "Voice ID" (`web/src/components/config/VoiceIdSection.tsx`, 4 read-aloud sentences); a "Your voice" / "Voice not recognised" badge on spoken messages.
- Calibration (LibriSpeech dev-clean, 22 speakers): same-speaker scores at least 0.69, other speakers at most 0.50, also after Opus compression and 3 s clips. Rerun with `npx tsx scripts/voiceprint-calibrate.ts <dir> [--opus] [--seconds N]` from `server/` (files named `<speaker>__*.flac`). A recording or cloned voice can still fool it; it adds caution, not authentication.
- Review fixes (2026-12-17): a call's "that's you" verdict lasts 45 s (`CALL_VERDICT_TTL_MS` in `voice.ts`), after which short unscored commands are gated; per-user threshold floor 0.52 and enrolment consistency minimum 0.6; ffmpeg runs with `-protocol_whitelist pipe`. Automatic tasks keep their flags across approval pauses, have ids starting `atask_`, and any left `working` by a restart are set to needs_input at startup (`closeInterruptedAutoTasks`). Still open from the review: no concurrency cap on ffmpeg/ONNX checks; the web approval card still shows "Always allow" on gated cards (server downgrades it; `Cards.tsx` is off limits).
- Not yet tried with the owner's real voice or in a live call; the Railway image with ffmpeg and the model is not deployed.
- **Automatic tasks** (`server/src/agent/auto-task.ts`, wired in `runTurn`): the Tasks tab was empty because tasks only existed when the model called `create_task`. Now a task row starts when a user turn (or a Bot-to-Bot task) does real tool work, and is settled in `finally` (done, needs input, waiting for approval, stopped). If the model calls `create_task` itself, the automatic one is dropped.

## Key cards, shared credentials, silence notes, self-grading, vision helper (built and pushed 2026-12-18)
- **Key cards:** a Bot calls `request_secret` (service, reason, 1–4 fields with $NAMEs, optional help link, shared flag). The chat shows a `secret` card (`web/src/components/cards/SecretCard.tsx`, rendered from `Transcript.tsx` because `Cards.tsx` is off limits) with password inputs and a "Save for all my Bots" box. `POST /bots/:id/cards/:seq/secret` → `saveSecretCard` in `messages.ts`: names come from the card, the card is single-use, values go only to the encrypted vault (`saveSecret`), the card keeps masked hints, and the Bot is told only the $NAMEs. The Bot then configures tools (MCP servers, CLIs) on its computer with $NAME in shell. Telegram only says "open the app"; keys are never collected there. Skipping tells the Bot not to ask in chat. There is no MCP-server registry in the app: "set up an MCP server" means the Bot configures it on its computer.
- **Reserved names:** `saveSecret` refuses names the shell relies on (PATH, HOME, LD_PRELOAD, NODE_OPTIONS, LC_*, …) via `reservedSecretName` in `vault.ts`.
- **All Bots see all credentials** (owner's decision, 2026-12-18): every Bot can use every saved key and website login. A key or login saved "for" a Bot only wins a name clash or a same-site tie (`secretRows`/`loginRows` rank: own, parent for a helper, shared, other Bot). The Logins settings field is now "Preferred by". The prompt tells Bots to pick credentials from the saved list on their own and never ask for one already saved.
- **Silence notes:** replies like "[Stay silent; no reply sent.]" are detected by `isSilenceNote` (`agent/recovery.ts`). They are hidden from the chat, never sent with `send_to_bot` or relayed back to the asking Bot, and a Bot that stayed silent sends no "nothing to report" filler.
- **Self-grading rule** (prompt.ts): Bots do evaluations themselves, look at visuals with `teammates-doc images` + `view_image` (text extraction misses flowcharts), and never hand work back to the user. Images are dropped for models without vision (`adapt.ts`, off limits), so a text-only model still can't see diagrams.
- `request_secret` counts like `ask_user`: not work for automatic tasks, a task waiting on it ends as needs_input, and it is free from the Voice ID gate. `view_image` says plainly when the current model can't see images (`ToolCtx.vision`, set each step in `loop.ts`), so a text-only Bot doesn't score diagrams it never saw.
- **Vision helper** (`server/src/agent/vision-helper.ts`, 2026-12-18): when a Bot's model can't see images (`ToolCtx.vision === false`), `view_image` sends the picture to a model that can and returns its full description (all text, every flowchart shape and arrow, tables, charts), with the Bot's `question` (its criteria). Candidates in order: free vision models on the user's own provider, then its other vision models (fast/cheap first, at most 3), then the server default (xAI), then Gemini via the voice key (`GEMINI_VISION_MODEL`, default gemini-2.5-flash). With "free models only", only free vision models are tried. Vision is detected from the provider's model listing when it says (`listModelInfo().vision`, OpenRouter input_modalities), else by model name. A model that refuses images is marked text-only and the next is tried. Usage is recorded as background. Tests: `server/test/vision-helper.test.ts` (3); the free-first ordering isn't unit-tested.
- **Drag and drop departments** (2026-12-18): in the sidebar, drag a Bot or group chat onto a department to move it, onto the top (ungrouped) list to take it out, or onto the "Drop here for a new department" zone that appears while dragging. Desktop/mouse only (HTML5 drag and drop); the ⋯ menu still does the same on touch and keyboard. Code: `dragProps`/`dropProps` in `Sidebar.tsx`, `dropProps`/`isDropTarget` on `DepartmentSection`.
- **README** has a "Download for Windows" section linking to the latest GitHub release.
- **Custom MCP servers** (2026-12-18, pushed; migration `006_mcp_servers.sql` creates `mcp_servers` on deploy): Settings → MCP servers (`web/src/components/config/McpSection.tsx`) and the Bot tools `mcp_servers` (list/add/update/remove/enable/disable/refresh), `mcp_tools`, `mcp_call` (`server/src/mcp.ts`, tools in `agent/tools.ts`, group `mcp`, on when the user has an enabled server or the request says MCP). Every Bot of the user can use every enabled server. Two kinds: `http` = a public https Streamable HTTP URL called from the app server (private/loopback/link-local addresses refused, checked on the connection's own DNS lookup, no redirects); `stdio` = a one-line command run on the Bot's computer behind `npx -y supergateway@4.5.0` on a loopback port 7700–7949 (never on the app server). Headers are stored encrypted; headers, commands and arguments may use `$NAME` for saved keys. A Bot's add/update/remove/enable/disable asks the user (policy keys `mcp_servers.<action>`, "Always allow" respected). The tool list is cached 1 h. Verified live against DeepWiki's public MCP; the stdio bridge is not yet tried on a real computer, and a running bridge keeps the keys it started with until it restarts.
- **Tasks page actions** (2026-12-18, pushed): each task has a tick to mark it done or reopen it, and a ⋯ menu: open the chat, ask the Bot to continue (sends a message in its chat), stop (interrupts the Bot and closes the task), mark done or reopen, rename, delete. The header menu can mark all waiting tasks done or delete all finished ones. Routes: `PATCH/DELETE /api/tasks/:id`, `POST /api/tasks/:id/continue|stop`, `POST /api/tasks/bulk`. Reopening sets the task to waiting on you. A user's short reply (≤80 chars, or an answer/saved-keys note) to a Bot with a waiting automatic task continues that task instead of making a new one (`looksLikeReply` in `auto-task.ts`, 6 h window). Task titles never show `[secret …]`; old titles in the live database were not changed.
- **Vision check per model**: `ctx.vision` now uses `seesImages` (`providers/auto.ts`): the provider's image flag, the listing or model name, and the text-only list. A text-only model (e.g. nemotron-3-ultra on Auto Powerful) gets pictures read by the vision helper.
- **Saved logins over asking** (2026-12-18, pushed): `request_secret` refuses a website sign-in (a password field next to a username/email field, or a password "to sign in"; `isWebsiteSignIn`), while a database, SMTP or app password alone is fine, and `ask_user` refuses questions with fields asking for a password, key, token or code (a question card shows typing in plain text). Both answer the Bot with the saved website logins and how to use them (`fill_saved_login`; for "Sign in with Google", click it and use the google.com login). When the user's message says "saved login(s)/credentials", the turn gets a note listing the saved logins (`SAVED_LOGIN_REQUEST` in `loop.ts`). An account email next to an API token is still allowed on a key card.
- **Key card look**: same width as question cards, buttons on the right, the note names every $KEY. Plain details (email, username, account/org/project id, region, URL) show as typed with no Show button; passwords, keys and tokens stay hidden (`isPlainField` in `SecretCard.tsx`).
- **Model input labels** (2026-12-18, pushed): model pickers (chat chip, Settings → AI provider) show what each model reads: Text, Image, Audio, Video, File. `modelInputs`/`inputLabels` in `providers/auto.ts` use the provider listing's own modalities when it has them (OpenRouter), else the model name (`VISION_MODEL`, shared with the vision helper), and drop Image for models in `text_only_models`. `/ai-provider/current-models` and `/ai-provider/models` return `inputs` (only models that read more than text). UI: `InputTags` in `ModelCombo.tsx`. Name guesses can be wrong for NVIDIA, whose listing doesn't say.
- Connected apps (Composio) were already shared by all of a user's Bots; a Bot only chooses which account when there are several.
- Known edge: a reply that is only a bracketed note such as "[No updates]" is hidden even when the user asked.
- Not tried live yet: the key card end to end in the browser, and self-grading on a vision model.
- Tests: `server/test/secret-card.test.ts` (9); full server suite 106/106.

## ECC in Cursor (installed 2026-12-16)

The [ECC](https://github.com/affaan-m/ecc) Cursor adapter (v2.2.3, commit `bf100d56`) is installed **in this repo only**, at `.cursor/`, via `install.ps1 --profile minimal --target cursor`. The checkout used to install it is `D:\Projects\tools\ecc`. Minimal means rules, agents, skills, and commands, and **no hook runtime** (`hooks.json` is absent). It also wrote `.cursor/mcp.json` with the `chrome-devtools` MCP server (`npx chrome-devtools-mcp@1.15.0`). These files are uncommitted. ECC has no global Cursor target; another project needs the same command run from that project's root.

Global (user-level) install, also 2026-12-16: `install.ps1 --profile minimal --target claude --no-hooks` from `D:\Projects\tools\ecc` wrote ECC into `C:\Users\Eric\.claude` (skills, agents, commands, `rules/ecc`, `scripts`; state in `~/.claude/ecc/install-state.json`). Cursor reads `~/.claude/skills`, `agents` and `commands`, so those work in every project; Cursor does not read `~/.claude/rules`, so ECC's rules still come only from each project's `.cursor/rules`. Gotcha: the ECC Claude plugin `ecc@ecc` was already enabled in `~/.claude/settings.json`, and ECC says not to stack a manual install on the plugin, so Claude Code may now see duplicates; the owner decides which to keep.

## Things to know when working here

- Editing files from the shell: Python heredoc scripts are the most reliable. Node scripts and template literals lost backslashes and regex escapes several times. Open files with `newline=''` (or in binary): `docker/desktop/Dockerfile` has a raw CR byte inside a `sed` command, and text mode turned it into a line break that broke the build.
- The prompt in `server/src/agent/prompt.ts` is a template literal: escape backticks inside it.
- Drive C: is nearly full (a few GB free). Large downloads and Docker images go on D: where possible.
- Postgres returns `bigint` and `numeric` as numbers here (parsers set in `db.ts`). Boolean-like columns stay 0/1 integers, as in SQLite.
- Group chats are rows in `bots` with `kind='room'` and a JSON `members` column. Helpers are hidden Bots with `parent_bot_id`.

- **Chat display like Grok Bot (2026-12-18, shipped in desktop 0.2.6):** Bot replies are split into a run of bubbles (`splitMarkdown` in `web/src/lib/mdSegments.ts`): prose blocks together, each top-level table in its own wider bubble (`.bubble.is-table`). `Markdown.tsx` adds math (remark-math with single-$ off so prices stay text, rehype-katex; `normalizeMath` turns \( \) and \[ \] into $$) and code highlighting (rehype-highlight, colours in `chat.css`). Pictures someone sends render under the message on their own (`.bubble-pictures`), other files stay in the bubble. Not yet seen in a browser.
