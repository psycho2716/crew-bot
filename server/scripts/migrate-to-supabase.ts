/**
 * One-time move of a local install to Supabase: copies every table from the embedded database (data/pg) into the
 * Supabase Postgres, then uploads the attachment files (data/attachments) to the private "attachments" bucket.
 *
 *   npm run db:migrate-to-supabase -- --dry-run      count what would be copied; changes nothing
 *   npm run db:migrate-to-supabase                   copy into an empty Supabase database
 *   npm run db:migrate-to-supabase -- --replace      empty the Supabase tables first, then copy
 *
 * Reads SUPABASE_DB_URL (session pooler), SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from the root .env.
 * Stop the local server first: the embedded database can only be opened by one process.
 * Nothing local is changed or deleted. Secrets stay encrypted; Railway needs the same SESSION_SECRET to read them.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { migrate, openDriver, type Driver } from '../src/db-drivers.js';

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const replace = args.has('--replace');
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SOURCE = path.join(ROOT, 'data', 'pg');
const FILES = path.join(ROOT, 'data', 'attachments');
const BATCH = 200;

const targetUrl = process.env.SUPABASE_DB_URL ?? '';
if (!/^postgres(ql)?:\/\//.test(targetUrl)) throw new Error('Set SUPABASE_DB_URL (the Supabase session pooler URL) in the root .env');
if (!fs.existsSync(SOURCE)) throw new Error(`No local database at ${SOURCE}`);

const log = (m: string) => console.log(`[migrate] ${m}`);
const ident = (n: string) => `"${n.replace(/"/g, '""')}"`;

async function tablesInOrder(d: Driver): Promise<string[]> {
  const tables = (await d.query(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' AND table_name <> 'schema_migrations'", [],
  )).rows.map((r: any) => r.name as string);
  const refs = (await d.query(
    "SELECT c.conrelid::regclass::text AS child, c.confrelid::regclass::text AS parent FROM pg_constraint c WHERE c.contype = 'f' AND c.connamespace = current_schema()::regnamespace", [],
  )).rows as { child: string; parent: string }[];
  const deps = new Map<string, string[]>(tables.map((t) => [t, []]));
  for (const r of refs) if (r.child !== r.parent) deps.get(r.child)?.push(r.parent);
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (t: string) => { if (seen.has(t)) return; seen.add(t); for (const p of deps.get(t) ?? []) visit(p); out.push(t); };
  tables.sort().forEach(visit);
  return out;
}

const columnsOf = async (d: Driver, table: string) => (await d.query(
  'SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position', [table],
)).rows.map((r: any) => r.name as string);

const count = async (d: Driver, table: string) => Number((await d.query(`SELECT count(*)::int AS n FROM ${ident(table)}`, [])).rows[0].n);

async function copyTable(src: Driver, dst: Driver, table: string) {
  const srcCols = new Set(await columnsOf(src, table));
  const cols = (await columnsOf(dst, table)).filter((c) => srcCols.has(c));
  const rows = (await src.query(`SELECT ${cols.map(ident).join(', ')} FROM ${ident(table)}`, [])).rows;
  if (!rows.length || dryRun) return { rows: rows.length, copied: 0, skipped: 0 };
  // OVERRIDING SYSTEM VALUE keeps ids in identity columns as they were.
  const insert = (n: number) => `INSERT INTO ${ident(table)} (${cols.map(ident).join(', ')}) OVERRIDING SYSTEM VALUE VALUES ${
    Array.from({ length: n }, (_, i) => `(${cols.map((_c, j) => `$${i * cols.length + j + 1}`).join(', ')})`).join(', ')} ON CONFLICT DO NOTHING`;
  let copied = 0, skipped = 0;
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH);
    try {
      copied += (await dst.query(insert(chunk.length), chunk.flatMap((r: any) => cols.map((c) => r[c])))).count;
    } catch {
      for (const r of chunk) {
        try { copied += (await dst.query(insert(1), cols.map((c) => (r as any)[c]))).count; } catch (e: any) {
          skipped++;
          if (skipped <= 3) log(`  ${table}: skipped a row (${String(e?.message ?? e).slice(0, 160)})`);
        }
      }
    }
  }
  // Identity columns continue after the highest copied id.
  const ids = (await dst.query("SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND is_identity = 'YES'", [table])).rows;
  for (const c of ids as { name: string }[]) {
    await dst.exec(`SELECT setval(pg_get_serial_sequence('${table}', '${c.name}'), COALESCE((SELECT MAX(${ident(c.name)}) FROM ${ident(table)}), 0) + 1, false)`);
  }
  return { rows: rows.length, copied, skipped };
}

async function uploadFiles(src: Driver) {
  const url = (process.env.SUPABASE_URL ?? '').replace(/\/+$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
  const rows = (await src.query('SELECT id, bot_id, mime FROM attachments', [])).rows as { id: string; bot_id: string; mime: string }[];
  const present = rows.filter((r) => fs.existsSync(path.join(FILES, r.bot_id, r.id)));
  log(`attachments: ${present.length} files on disk for ${rows.length} records${rows.length - present.length ? ` (${rows.length - present.length} already gone locally)` : ''}`);
  if (dryRun || !present.length) return;
  if (!url || !key) throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to upload attachments');
  const bucket = createClient(url, key, { auth: { persistSession: false } }).storage;
  if ((await bucket.getBucket('attachments')).error) await bucket.createBucket('attachments', { public: false });
  let done = 0, failed = 0;
  for (const r of present) {
    const { error } = await bucket.from('attachments').upload(`${r.bot_id}/${r.id}`, fs.readFileSync(path.join(FILES, r.bot_id, r.id)), { contentType: r.mime || 'application/octet-stream', upsert: true });
    if (error) { failed++; if (failed <= 3) log(`  upload failed for ${r.id}: ${error.message}`); } else done++;
  }
  log(`attachments: ${done} uploaded${failed ? `, ${failed} failed` : ''}`);
}

const src = await openDriver(SOURCE);
const dst = await openDriver(targetUrl);
try {
  log(`source: data/pg${dryRun ? ' (dry run: nothing will be written)' : ''}`);
  log(`target: ${new URL(targetUrl).hostname}`);
  await migrate(src, false);
  if (!dryRun) await migrate(dst, true);
  const tables = await tablesInOrder(src);
  const targetUsers = await count(dst, 'users').catch(() => 0);
  if (targetUsers && !replace) {
    if (dryRun) log(`note: Supabase already has ${targetUsers} user(s); the real run will need --replace`);
    else throw new Error(`Supabase already has ${targetUsers} user(s). Run again with --replace to empty its tables first (this deletes the data in Supabase, not your local data).`);
  }
  if (replace && !dryRun) {
    const all = (await tablesInOrder(dst)).map(ident).join(', ');
    await dst.exec(`TRUNCATE ${all} RESTART IDENTITY CASCADE`);
    log('emptied the Supabase tables');
  }
  let rows = 0, copied = 0, skipped = 0;
  for (const t of tables) {
    const r = await copyTable(src, dst, t);
    rows += r.rows; copied += r.copied; skipped += r.skipped;
    if (r.rows) log(`${t}: ${dryRun ? `${r.rows} rows` : `${r.copied} of ${r.rows} copied${r.skipped ? `, ${r.skipped} skipped` : ''}`}`);
  }
  log(dryRun ? `${rows} rows would be copied` : `${copied} of ${rows} rows copied${skipped ? `, ${skipped} skipped` : ''}`);
  if (!dryRun) {
    const mismatched: string[] = [];
    for (const t of tables) { const a = await count(src, t), b = await count(dst, t); if (a !== b) mismatched.push(`${t} ${a}→${b}`); }
    log(mismatched.length ? `row counts differ: ${mismatched.join(', ')}` : 'row counts match for every table');
  }
  await uploadFiles(src);
} finally {
  await src.close();
  await dst.close();
}
