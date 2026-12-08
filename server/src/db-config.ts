import { db } from './db.js';

/**
 * Schema additions for bot settings, memory over time and hibernation.
 * Kept out of db.ts on purpose: everything here is idempotent (CREATE IF NOT EXISTS
 * and ALTERs guarded by a column check), so it is safe on old and new databases.
 */

function hasColumn(table: string, col: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as any[]).some((c) => c.name === col);
}

function addColumn(table: string, col: string, ddl: string) {
  if (!hasColumn(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
}

addColumn('skills', 'description', "TEXT NOT NULL DEFAULT ''");
// User profile (Settings → Account).
addColumn('users', 'nickname', "TEXT NOT NULL DEFAULT ''");
addColumn('users', 'role', "TEXT NOT NULL DEFAULT ''");
addColumn('users', 'timezone', "TEXT NOT NULL DEFAULT ''");
addColumn('users', 'about', "TEXT NOT NULL DEFAULT ''");
addColumn('skills', 'updated_at', 'INTEGER');
/** 'chat' = saved by the bot's remember tool, 'learned' = extracted by consolidation. */
addColumn('memories', 'source', "TEXT NOT NULL DEFAULT 'chat'");
/** Per-bot model override (NULL = the account's AI provider default). */
addColumn('bots', 'model', 'TEXT');
/** Where a user's computer runs: 'orgo' (cloud) or 'docker' (local). The other backend's id is kept for switching back. */
addColumn('computers', 'backend', 'TEXT');
addColumn('computers', 'cloud_id', 'TEXT');
addColumn('computers', 'local_id', 'TEXT');
/** Voice call engine: 'xai' (the app's default), 'gemini' (Gemini Live) or 'browser' (browser speech + the user's AI provider). */
addColumn('bots', 'voice_engine', "TEXT NOT NULL DEFAULT 'xai'");
addColumn('bots', 'gemini_voice', 'TEXT');

db.exec(`
CREATE TABLE IF NOT EXISTS memory_jobs (
  bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
  last_consolidated_at INTEGER NOT NULL DEFAULT 0,
  last_result TEXT
);
CREATE TABLE IF NOT EXISTS compactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  method TEXT NOT NULL,
  items_before INTEGER NOT NULL,
  items_after INTEGER NOT NULL,
  chars_before INTEGER NOT NULL,
  chars_after INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
`);

export const configSchemaReady = true;
