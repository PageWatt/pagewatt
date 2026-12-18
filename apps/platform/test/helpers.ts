// Test helpers: the account database in memory, with the real migrations.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Db } from '../src/db.ts';

/** Every migration, in order, as production applies them. */
export const MIGRATIONS = readdirSync(join(import.meta.dirname, '..', 'migrations')).filter(f => f.endsWith('.sql')).sort();

/** An in-memory SQLite database with the given migrations applied (all by default). */
export function sqlite(migrations = MIGRATIONS): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  for (const m of migrations) migrate(db, m);
  return db;
}
export const migrate = (db: DatabaseSync, file: string) => db.exec(readFileSync(join(import.meta.dirname, '..', 'migrations', file), 'utf8'));

export function memoryDb(raw: DatabaseSync = sqlite()): Db {
  const db = raw;
  return {
    all: async (q, ...p) => db.prepare(q).all(...p) as any[],
    first: async (q, ...p) => (db.prepare(q).get(...p) as any) ?? null,
    run: async (q, ...p) => { db.prepare(q).run(...p); },
    batch: async stmts => {
      db.exec('BEGIN');
      try { for (const [q, ...p] of stmts) db.prepare(q).run(...p); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
    }
  };
}

/** The same database behind the D1 interface the Worker uses (env.DB), for route tests. */
export function memoryD1(raw: DatabaseSync = sqlite()): D1Database {
  const statement = (q: string, params: any[] = []): any => ({
    bind: (...p: any[]) => statement(q, p),
    all: async () => ({ results: raw.prepare(q).all(...params), success: true }),
    first: async () => (raw.prepare(q).get(...params) as any) ?? null,
    run: async () => { raw.prepare(q).run(...params); return { success: true }; },
    run_: () => raw.prepare(q).run(...params)
  });
  return {
    prepare: (q: string) => statement(q),
    batch: async (stmts: any[]) => {
      raw.exec('BEGIN');
      try { for (const s of stmts) s.run_(); raw.exec('COMMIT'); } catch (e) { raw.exec('ROLLBACK'); throw e; }
      return [];
    }
  } as unknown as D1Database;
}
