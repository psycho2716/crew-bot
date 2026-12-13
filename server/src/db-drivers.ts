import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Database drivers (Postgres server or embedded PGlite) and the schema migrations.
 * Kept apart from db.ts, which opens the app's database when imported, so scripts can open other databases.
 */

/** What each driver provides: a query, a script, and a transaction that hands back a scoped driver. */
export interface Driver {
  query(sql: string, params: unknown[]): Promise<{ rows: any[]; count: number }>;
  exec(sql: string): Promise<void>;
  transaction<T>(fn: (tx: Driver) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const INT8 = 20, NUMERIC = 1700;
const toNumber = (v: string) => (v === null ? null : Number(v));

async function pgliteDriver(dataDir: string): Promise<Driver> {
  const { PGlite } = await import('@electric-sql/pglite');
  if (dataDir !== 'memory://') fs.mkdirSync(dataDir, { recursive: true });
  const pg = new PGlite(dataDir === 'memory://' ? undefined : dataDir, { parsers: { [INT8]: toNumber, [NUMERIC]: toNumber } });
  const wrap = (q: { query: typeof pg.query; exec: typeof pg.exec }): Omit<Driver, 'transaction' | 'close'> => ({
    async query(sql, params) {
      const r = await q.query(sql, params as any[]);
      return { rows: r.rows as any[], count: r.affectedRows ?? 0 };
    },
    async exec(sql) { await q.exec(sql); },
  });
  const self: Driver = {
    ...wrap(pg),
    transaction: (fn) => pg.transaction((tx) => fn({ ...wrap(tx as any), transaction: (f) => f(self), close: async () => {} })),
    close: () => pg.close(),
  };
  return self;
}

async function postgresDriver(url: string): Promise<Driver> {
  const { default: postgres } = await import('postgres');
  const sql = postgres(url, {
    max: Number(process.env.DATABASE_POOL_MAX ?? 10),
    idle_timeout: 60,
    connect_timeout: 15,
    prepare: true,
    onnotice: () => {},
    types: { int8: { to: INT8, from: [INT8], serialize: (x: number) => String(x), parse: toNumber } as any,
      numeric: { to: NUMERIC, from: [NUMERIC], serialize: (x: number) => String(x), parse: toNumber } as any },
  });
  const wrap = (q: any): Omit<Driver, 'transaction' | 'close'> => ({
    async query(text, params) {
      const r = await q.unsafe(text, params as any[]);
      return { rows: [...r], count: r.count ?? 0 };
    },
    async exec(text) { await q.unsafe(text); },
  });
  const self: Driver = {
    ...wrap(sql),
    transaction: (fn) => sql.begin((tx: any) => fn({ ...wrap(tx), transaction: (f) => f(self), close: async () => {} })) as any,
    close: () => sql.end({ timeout: 5 }),
  };
  return self;
}

export const isPostgresUrl = (t: string) => /^postgres(ql)?:\/\//.test(t);

/** Open a raw connection to a database ("postgres://…", a PGlite folder, or memory://). */
export async function openDriver(t: string): Promise<Driver> {
  return isPostgresUrl(t) ? await postgresDriver(t) : await pgliteDriver(t);
}

// Schema: numbered files in server/migrations, each applied once, in order, inside a transaction.
// Never edit a file that has been applied somewhere; add a new numbered file instead.
const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));

/** Apply the migrations a database hasn't had yet. On a Postgres server (Supabase), every table also gets row-level security. */
export async function migrate(d: Driver, postgresServer: boolean): Promise<void> {
  await d.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at bigint NOT NULL)');
  const done = new Set((await d.query('SELECT name FROM schema_migrations', [])).rows.map((r: any) => r.name as string));
  for (const file of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    if (done.has(file)) continue;
    const sql = fs.readFileSync(path.join(MIGRATIONS, file), 'utf8');
    await d.transaction(async (tx) => {
      await tx.exec(sql);
      await tx.query('INSERT INTO schema_migrations(name, applied_at) VALUES ($1, $2)', [file, Date.now()]);
    });
  }
  // Supabase publishes the public schema through its REST API to anyone holding the anon key (which ships in every app).
  // Row-level security with no policies closes that door; the server connects as the table owner and isn't affected.
  if (postgresServer) {
    await d.exec(`DO $$ DECLARE t record; BEGIN
      FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = current_schema() AND c.relkind = 'r' AND NOT c.relrowsecurity LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t.relname);
      END LOOP; END $$;`);
  }
}
