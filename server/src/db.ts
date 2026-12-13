import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath } from 'node:url';
import { env } from './env.js';
import { isPostgresUrl, migrate, openDriver, type Driver } from './db-drivers.js';

/**
 * The app's database: Postgres. In production that's Supabase (DATABASE_URL, through the session pooler).
 * Without DATABASE_URL it runs an embedded Postgres (PGlite) in data/pg, so a local install needs no server;
 * DATABASE_URL=memory:// gives a throwaway one (tests).
 *
 * The API mirrors the old better-sqlite3 one, made async: db.prepare(sql).get/all/run(...params),
 * db.exec(sql), db.transaction(async () => ...). SQL keeps "?" placeholders; they're numbered here.
 */

export type RunResult = { changes: number };
export interface Statement {
  get<T = any>(...params: unknown[]): Promise<T | undefined>;
  all<T = any>(...params: unknown[]): Promise<T[]>;
  run(...params: unknown[]): Promise<RunResult>;
}

function databaseTarget(): string {
  if (env.databaseUrl) return env.databaseUrl;
  return fileURLToPath(new URL('../../data/pg', import.meta.url));
}


const target = databaseTarget();
const root: Driver = await openDriver(target);

/** The transaction the current async call chain is inside, if any; its queries must use that connection. */
const txScope = new AsyncLocalStorage<Driver>();
const current = () => txScope.getStore() ?? root;

/** "?" → "$1, $2…", leaving "?" inside quoted strings and identifiers alone. Cached per statement text. */
const numbered = new Map<string, string>();
export function numberPlaceholders(sql: string): string {
  let out = numbered.get(sql);
  if (out !== undefined) return out;
  out = '';
  let n = 0;
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote) {
      out += ch;
      if (ch === quote) {
        if (sql[i + 1] === quote) { out += sql[++i]; continue; } // '' or "" escape
        quote = null;
      }
    } else if (ch === "'" || ch === '"') { quote = ch; out += ch; }
    else if (ch === '?') out += `$${++n}`;
    else out += ch;
  }
  if (numbered.size > 5000) numbered.clear();
  numbered.set(sql, out);
  return out;
}

/** Values Postgres can't take as-is: undefined becomes NULL, booleans become 0/1 like SQLite stored them. */
const param = (v: unknown) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v);

export const db = {
  prepare(sql: string): Statement {
    const text = numberPlaceholders(sql);
    // Errors name the statement (not its values), so a failing query can be found from the log.
    const run = (params: unknown[]) => current().query(text, params.map(param)).catch((e: any) => {
      if (e && typeof e.message === 'string' && !e.message.includes(' [SQL: ')) e.message += ` [SQL: ${text.replace(/\s+/g, ' ').slice(0, 300)}]`;
      throw e;
    });
    return {
      async get(...params) { return (await run(params)).rows[0]; },
      async all(...params) { return (await run(params)).rows; },
      async run(...params) { return { changes: (await run(params)).count }; },
    };
  },
  /** Run a script of one or more statements with no parameters. */
  exec(sql: string): Promise<void> { return current().exec(sql); },
  /**
   * Run fn in one transaction: everything it awaits through db uses the same connection, and an error rolls
   * it all back. Nested calls join the outer transaction.
   */
  transaction<T>(fn: () => Promise<T>): Promise<T> {
    if (txScope.getStore()) return fn();
    return root.transaction((tx) => txScope.run(tx, fn));
  },
  close(): Promise<void> { return root.close(); },
  /** "postgres" for a Postgres server (Supabase), "pglite" for the embedded one. */
  kind: isPostgresUrl(target) ? 'postgres' as const : 'pglite' as const,
};

await migrate(root, db.kind === 'postgres');

export const now = () => Date.now();
