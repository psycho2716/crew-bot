// Copy the old SQLite database into the Postgres database DATABASE_URL points at (Supabase, or the
// embedded one when it's unset). Safe to run again: rows that already exist are kept.
//   npm run db:import-sqlite              (uses DB_PATH or data/teammates.db)
//   npm run db:import-sqlite -- <file.db>
import { env } from '../src/env.js';
const file = process.argv[2] ?? env.dbPath;
const { db } = await import('../src/db.js');
const { importSqlite } = await import('../src/import-sqlite.js');
console.log(`[import] ${file} → ${db.kind === 'postgres' ? 'Postgres (DATABASE_URL)' : 'embedded Postgres'}`);
const r = await importSqlite(file);
const total = Object.values(r.tables).reduce((a, t) => ({ copied: a.copied + t.copied, skipped: a.skipped + t.skipped }), { copied: 0, skipped: 0 });
console.log(`[import] ${total.copied} rows copied, ${total.skipped} skipped.`);
await db.close();
