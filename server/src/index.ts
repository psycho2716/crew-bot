import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { csrf } from 'hono/csrf';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import { appEnv, env } from './env.js';
import { db } from './db.js';
import { api } from './routes.js';
import { attachVncRelay } from './vnc.js';
import { initRoutines } from './routines.js';
import { initTriggers } from './triggers.js';
import { initProactive } from './proactive.js';
import { initTelegram } from './telegram.js';
import { initSubagents, reapIdleMultitaskHelpers } from './agent/subagents.js';
import { sweepSummonChats } from './agent/summon-chat.js';
import { initRooms } from './agent/rooms.js';
import { checkinsApi } from './routes-proactive.js';
import { roomsApi } from './routes-rooms.js';
import { enqueue } from './agent/loop.js';
import { desSelfTest } from './lib/des.js';
import { configApi } from './routes-config.js';
import { attachmentsApi } from './attachments.js';
import { desktopAuthApi } from './desktop-auth.js';
import { teachApi } from './teach.js';
import { loginsApi } from './logins.js';
import { mcpApi } from './mcp.js';
import { usageApi } from './usage.js';
import { upgradeStaleBoxes } from './box/docker.js';
import { attachComputerHost } from './box/host.js';
import { providerApi } from './providers/routes.js';
import { importApi } from './importer.js';
import { startIdleWatcher } from './idle.js';
import { startMemoryConsolidation } from './agent/memory.js';
import { importSqliteOnFirstStart } from './import-sqlite.js';
import { closeInterruptedAutoTasks } from './agent/auto-task.js';
import { logVoiceprintStatus } from './voiceprint-engine.js';

// A background job that fails (a timer, an event handler) is logged; it must not take the whole server down.
process.on('unhandledRejection', (e: any) => console.error('[server] unhandled rejection:', e?.stack ?? e));

if (!desSelfTest()) throw new Error('DES self-test failed');
// An install that ran on SQLite before: its data comes over to the new database on the first start.
await importSqliteOnFirstStart(env.dbPath);
initSubagents();
await reapIdleMultitaskHelpers();
initRooms();
// Local Docker computers made from an older image move to the current (Ubuntu) one; files are kept.
if (process.env.LOCAL_DOCKER !== '0') setTimeout(() => { upgradeStaleBoxes().catch((e) => console.warn('[docker] upgrade check failed', e.message)); }, 3000).unref();

const app = new Hono();
// Cookie auth: reject cross-origin form/text POSTs (JSON requests already need a CORS preflight, which we never allow).
app.use('/api/*', csrf({ origin: env.trustedOrigins }));
// Railway's health check: the process is up and the database answers.
app.get('/api/health', async (c) => {
  try {
    await db.prepare('SELECT 1 AS ok').get();
    return c.json({ ok: true, model: env.xaiModel });
  } catch (e: any) {
    return c.json({ ok: false, error: 'database unavailable' }, 503);
  }
});
app.route('/api/auth/desktop', desktopAuthApi);
app.route('/api/checkins', checkinsApi);
app.route('/api/rooms', roomsApi);
app.route('/api/ai-provider', providerApi);
app.route('/api/import', importApi);
app.route('/api/logins', loginsApi);
app.route('/api/mcp-servers', mcpApi);
app.route('/api/usage', usageApi);
app.route('/api', attachmentsApi);
app.route('/api', teachApi);
app.route('/api', api);
app.route('/api', configApi);

// Serve the built web app in production.
const webDist = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../../web/dist');
if (fs.existsSync(webDist)) {
  app.use('/*', serveStatic({ root: path.relative(process.cwd(), webDist) }));
  app.get('*', (c) => c.html(fs.readFileSync(path.join(webDist, 'index.html'), 'utf8')));
}

logVoiceprintStatus();
const server = serve({ fetch: app.fetch, port: env.port, hostname: env.host }, (info) => console.log(`[teammates] server on http://${env.host.includes(':') ? `[${env.host}]` : env.host}:${info.port} (model ${env.xaiModel})`));
if (!env.allowedEmails.length && !env.openSignup) console.warn('[auth] ALLOWED_EMAILS is not set and SERVER_URL is not localhost: new sign-ups are disabled.');
if (env.devLoginRequested && !env.devLogin) console.warn('[auth] DEV_LOGIN=1 ignored: dev sign-in only works when HOST is loopback and SERVER_URL is a localhost URL.');
attachVncRelay(server as unknown as Server);
attachComputerHost(server as unknown as Server);
// TEAMMATES_NO_SCHEDULER=1 for extra dev/test servers sharing a database copy, so routines and triggers don't fire twice.
if (appEnv('NO_SCHEDULER') !== '1') {
  await initRoutines(enqueue);
  void initTriggers(enqueue);
await initProactive(enqueue);
  // Telegram polling too: two servers reading one bot's updates conflict (Telegram allows one reader).
  await initTelegram();
  // Call Crewbot chats whose bar never closed (the app quit or lost the network).
  const sweep = () => { sweepSummonChats().catch((e) => console.warn('[summon-chat] sweep failed', e?.message ?? e)); };
  sweep();
  setInterval(sweep, 10 * 60_000).unref();
} else console.log('[teammates] scheduler disabled (TEAMMATES_NO_SCHEDULER=1)');
startIdleWatcher();
startMemoryConsolidation();
void closeInterruptedAutoTasks().then((n) => { if (n) console.log(`[tasks] ${n} automatic task(s) interrupted by the restart marked as needing input`); }).catch((e) => console.warn('[tasks] could not close interrupted tasks', e?.message ?? e));

// Graceful shutdown
// Railway sends SIGTERM on every deploy. Stop taking requests, close the database pool, then exit.
// Turns cut off mid-way are picked up again on the next start (agent/recovery.ts).
let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  console.log(`[teammates] ${signal} received, shutting down...`);
  setTimeout(() => process.exit(0), 10_000).unref();
  server.close();
  await db.close().catch(() => {});
  process.exit(0);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
