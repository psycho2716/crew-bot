# Deploying Crewbot (Railway + Supabase + desktop app)

How to take Crewbot from this PC to a server that runs around the clock, and how to build the Windows desktop app. The plan behind it is in `ARCHITECTURE-24-7.md`.

What runs where:
- **Railway**: one service built from the `Dockerfile` at the repo root. It serves the API and the web app on one domain.
- **Supabase**: Postgres (all data), Auth (Google sign-in and 6-digit email codes) and Storage (the private `attachments` bucket).
- **Desktop app** (`apps/desktop`): a Windows app whose window shows the hosted web app. It adds a tray icon, start with Windows, sign-in through the system browser and automatic updates.

Bot computers: **Orgo** cloud computers, or **Local Docker** on your PC. With the server on Railway, Local Docker computers run on the PC where the desktop app is open (the "Computer Host"): the app connects out to the server and runs the containers there. If the desktop app is closed, those computers are offline; Orgo computers keep working.

## 1. Supabase project

1. Pick the region. The agreed region is **Singapore (`ap-southeast-1`)**. The current test project is in Sydney (`ap-southeast-2`); if you move, create a new project and run steps 2–5 on it.
2. **Authentication → Providers → Email**: on. Turn **Confirm email** on.
3. **Authentication → Emails → Templates**: in both **Magic Link** (people who already signed in once) and **Confirm signup** (first sign-in), put the code in the email so people can type it. For example: `Your Crewbot sign-in code is {{ .Token }}`. (Keeping `{{ .ConfirmationURL }}` as well is fine: the app handles the link too.)
4. **Authentication → Providers → Google**: on, with a Google Cloud OAuth client (type "Web application"). In Google Cloud, add the redirect URL Supabase shows on that page (`https://<project>.supabase.co/auth/v1/callback`).
5. **Authentication → URL Configuration**: Site URL = your Railway URL (for example `https://crewbot.up.railway.app`). Add the same URL to the redirect allow list, plus `http://localhost:8787` and `http://localhost:5173` for local testing.
6. **Authentication → SMTP**: set up your own sender before you invite anyone. Supabase's built-in sender only allows a few emails an hour.
7. Copy into the root `.env` with `server/scripts/set-supabase-env.ps1` (it hides what you type): `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, and the **session pooler** connection string as `SUPABASE_DB_URL` (`…pooler.supabase.com:5432`, works over IPv4).

Row-level security: the server turns it on for every table at startup and adds no policies. Only the server, which connects as the database owner, can read the data. The anon key in the apps can't.

## 2. Move your data (once)

Your newest data is in the embedded database `data/pg`. The old `data/teammates.db` is only a backup.

1. Stop the local server (the embedded database opens in one process at a time).
2. Check what will be copied; this changes nothing:
   ```
   npm run db:migrate-to-supabase -w server -- --dry-run
   ```
3. Copy. If Supabase already has rows (for example from testing), add `--replace`. This empties the Supabase tables first; your local data is never changed:
   ```
   npm run db:migrate-to-supabase -w server -- --replace
   ```
   The script copies every table, checks the row counts match, and uploads the files from `data/attachments` to Storage under the same keys.
4. Vault secrets and AI-provider keys are encrypted with `SESSION_SECRET`. Railway must use **the same `SESSION_SECRET`** as your local `.env`, or they can't be read.

After the move, don't keep running the local server against the same Telegram bots: two servers polling one Telegram bot steal each other's messages.

## 3. Railway

1. New project → deploy from the GitHub repo. Railway reads `railway.toml`: Dockerfile build, **1 replica**, health check `/api/health`. Region: same as Supabase.
2. Variables (names only; values come from your `.env` and the Supabase dashboard):

   | Variable | Value |
   |---|---|
   | `DATABASE_URL` | the Supabase session pooler URL (the value of `SUPABASE_DB_URL`) |
   | `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | from Supabase |
   | `SESSION_SECRET` | the same value as your local `.env` |
   | `SERVER_URL`, `APP_URL` | both the Railway URL, e.g. `https://crewbot.up.railway.app` |
   | `ALLOWED_EMAILS` | who may create an account, e.g. `you@gmail.com` or `@yourcompany.com`. Without it, nobody new can sign up on a public URL. |
   | `COMPOSIO_API_KEY` | required |
   | `XAI_API_KEY`, `ORGO_API_KEY`, `ORGO_WORKSPACE_ID`, `GEMINI_API_KEY` | as you use them |
   | `LOCAL_DOCKER` | `0`: the server has no Docker of its own, so Local Docker computers always go to your desktop app |
   | `APP_URL` | the web app's address when it is served elsewhere (for example `https://crewbot-app.vercel.app`) |

   Leave `HOST`, `PORT` and `DEV_LOGIN` unset: the image listens on `0.0.0.0:8080`, and dev sign-in only works on localhost.
3. Deploy. Check `https://<your-url>/api/health` answers `{"ok":true}`, then sign in.
4. Composio: add the Railway URL to the allowed redirect/callback URLs if your Composio project restricts them.

Attachments: with `DATABASE_URL` pointing at Postgres and the Supabase keys set, uploads go to Supabase Storage. Locally (embedded database) they stay in `data/attachments`.

## 4. Desktop app (Windows)

```
cd apps/desktop
npm install
$env:CREWBOT_SERVER_URL = "https://crewbot.up.railway.app"; npm run dist
```

- The installer is written to `apps/desktop/release/Crewbot-Setup-<version>.exe`. The server address set at build time is the default; people can change it from the tray icon → **Server address…**.
- Set `ELECTRON_CACHE` and `ELECTRON_BUILDER_CACHE` to a folder on a drive with free space if C: is low.
- `npm start` runs the app from source against the same address (default `http://localhost:8787`).
- **Signing**: the installer is unsigned, so Windows SmartScreen warns on first run. Buy a code-signing certificate before giving it to other people; electron-builder picks it up from `CSC_LINK`/`CSC_KEY_PASSWORD`.
- **Updates**: the installed app checks GitHub Releases of `psycho2716/crew-bot`. Publish a release with `GH_TOKEN` set: `npm run release`. Updates only reach people if the releases are public; for a private repo, host the files elsewhere and change `build.publish` in `apps/desktop/package.json`.
- **Sign-in**: email codes work inside the window. "Sign in with Google" opens your normal browser, which asks you to confirm the desktop app; then the window signs in on its own.
- **Bot computers on this PC (Computer Host)**: needs Docker Desktop. Once signed in, the app connects to `/api/host/connect` and runs the Local Docker computers here; the first start builds the desktop image from `resources/docker-desktop` (a few minutes). In Crewbot, choose Settings → Computer → Local Docker. The tray menu shows the state and has "Run Bot computers on this PC" to turn it off. One PC hosts at a time: the newest one to connect takes over.
- **Security**: the app only runs a fixed list of Docker calls, and only on this account's own computer (`teammates-box-<user>`); commands run inside that container, never on Windows itself.

## 5. Checks

- Local: `npm test -w server` (all pass), `npm run typecheck`, `npm run build`.
- Docker image: `docker build -t crewbot .`, then run it with `DATABASE_URL=memory://` and the required variables, and open `/api/health`.

## Web app on Vercel (optional)

The live setup serves the web app from Vercel (`crewbot-app`) and the server from Railway (`crewbot-api`).
- `vercel.json` at the repo root builds `web` and rewrites `/api/*` to the Railway server, so the browser only talks to the Vercel origin and the session cookie stays first-party.
- Vercel can't proxy WebSockets. The live screen first asks `POST /api/bots/:id/screen-ticket` (through the rewrite) for a one-time `wss://` address on the Railway server.
- On Railway, set `APP_URL` to the Vercel address and `SERVER_URL` to the Railway address. `server/scripts/set-railway-env.ps1` copies the secrets from `.env` (and sets `DATABASE_URL` from `SUPABASE_DB_URL`).
- In Supabase Auth, use the Vercel address as the Site URL and add it to the redirect URLs.
- The desktop app connects to the Railway address, not Vercel.

