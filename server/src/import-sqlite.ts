import fs from 'node:fs';
import { db } from './db.js';

/**
 * Copy an existing SQLite install (data/teammates.db) into Postgres: every table and column both have, in
 * foreign-key order, keeping ids. Rows that already exist are left alone, so running it twice is safe.
 * Rows Postgres refuses (a value of the wrong type, a link to a row that's gone) are skipped and counted.
 *
 * Runs by itself the first time the embedded database starts empty next to an old SQLite file. For
 * Supabase, run it on purpose: `npm run db:import-sqlite` with DATABASE_URL set.
 */

const MARKER = 'sqlite_imported_at';
const BATCH = 200;

export type ImportReport = { tables: Record<string, { copied: number; skipped: number }>; file: string };

/** Tables in an order where every table comes after the ones it references. */
async function tablesInOrder(): Promise<string[]> {
  const tables = (await db.prepare(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' AND table_name <> 'schema_migrations'",
  ).all<{ name: string }>()).map((r) => r.name);
  const refs = await db.prepare(`
    SELECT c.conrelid::regclass::text AS child, c.confrelid::regclass::text AS parent
    FROM pg_constraint c WHERE c.contype = 'f' AND c.connamespace = current_schema()::regnamespace`).all<{ child: string; parent: string }>();
  const deps = new Map<string, string[]>(tables.map((t) => [t, []]));
  for (const r of refs) if (r.child !== r.parent) deps.get(r.child)?.push(r.parent);
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (t: string) => {
    if (seen.has(t)) return;
    seen.add(t);
    for (const p of deps.get(t) ?? []) visit(p);
    out.push(t);
  };
  tables.sort().forEach(visit);
  return out;
}

export async function importSqlite(file: string, log: (m: string) => void = console.log): Promise<ImportReport> {
  const { default: Database } = await import('better-sqlite3');
  const src = new Database(file, { readonly: true, fileMustExist: true });
  const report: ImportReport = { tables: {}, file };
  try {
    const have = new Set((src.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name));
    for (const table of await tablesInOrder()) {
      if (!have.has(table)) continue;
      const pgCols = await db.prepare('SELECT column_name AS name, data_type AS type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?').all<{ name: string; type: string }>(table);
      const srcCols = new Set((src.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
      const cols = pgCols.filter((c) => srcCols.has(c.name));
      if (!cols.length) continue;
      const numeric = new Set(cols.filter((c) => /int|double|numeric|real/.test(c.type)).map((c) => c.name));
      // SQLite lets any column hold any type; give Postgres what its column expects.
      const value = (col: string, v: unknown) => {
        if (v === null || v === undefined) return null;
        if (numeric.has(col)) return typeof v === 'number' ? v : v === '' ? null : Number(v);
        return Buffer.isBuffer(v) ? v.toString('utf8') : typeof v === 'string' ? v : String(v);
      };
      const names = cols.map((c) => c.name);
      const insert = (n: number) => db.prepare(
        `INSERT INTO ${table} (${names.join(', ')}) VALUES ${Array.from({ length: n }, () => `(${names.map(() => '?').join(', ')})`).join(', ')} ON CONFLICT DO NOTHING`,
      );
      let copied = 0, skipped = 0;
      const rows = src.prepare(`SELECT ${names.join(', ')} FROM ${table}`).all() as Record<string, unknown>[];
      for (let i = 0; i < rows.length; i += BATCH) {
        const chunk = rows.slice(i, i + BATCH);
        const params = chunk.flatMap((r) => names.map((c) => value(c, r[c])));
        try {
          copied += (await insert(chunk.length).run(...params)).changes;
        } catch {
          // Find the bad rows one at a time.
          for (const r of chunk) {
            try { copied += (await insert(1).run(...names.map((c) => value(c, r[c])))).changes; } catch { skipped++; }
          }
        }
      }
      // Identity columns continue after the highest copied id.
      for (const c of await db.prepare("SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? AND is_identity = 'YES'").all<{ name: string }>(table)) {
        await db.exec(`SELECT setval(pg_get_serial_sequence('${table}', '${c.name}'), COALESCE((SELECT MAX(${c.name}) FROM ${table}), 0) + 1, false)`);
      }
      report.tables[table] = { copied, skipped };
      if (rows.length) log(`[import] ${table}: ${copied} copied${skipped ? `, ${skipped} skipped` : ''} of ${rows.length}`);
    }
    await db.prepare('INSERT INTO kv(k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v').run(MARKER, String(Date.now()));
  } finally {
    src.close();
  }
  return report;
}

/** First start of the embedded database next to an old SQLite install: bring the data over once. */
export async function importSqliteOnFirstStart(file: string) {
  if (db.kind !== 'pglite' || !fs.existsSync(file)) return;
  if (await db.prepare('SELECT 1 FROM kv WHERE k = ?').get(MARKER)) return;
  if (await db.prepare('SELECT 1 FROM users LIMIT 1').get()) return;
  console.log(`[import] copying your existing data from ${file} into the new database…`);
  const r = await importSqlite(file);
  const skipped = Object.values(r.tables).reduce((s, t) => s + t.skipped, 0);
  console.log(`[import] done${skipped ? ` (${skipped} rows skipped; see above)` : ''}. The SQLite file is kept as a backup.`);
}
