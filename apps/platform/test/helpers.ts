// Test helpers: the account database in memory, with the real migrations.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Db } from '../src/db.ts';

/** Every migration, in order, as production applies them. */
const MIGRATIONS = readdirSync(join(import.meta.dirname, '..', 'migrations')).filter(f => f.endsWith('.sql')).sort();

export function memoryDb(): Db {
  const db = new DatabaseSync(':memory:');
  for (const m of MIGRATIONS) db.exec(readFileSync(join(import.meta.dirname, '..', 'migrations', m), 'utf8'));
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

/** A D1Database stand-in over node:sqlite with the real migrations, for code that takes env.DB. */
export function memoryD1(): D1Database {
  const db = new DatabaseSync(':memory:');
  for (const m of MIGRATIONS) db.exec(readFileSync(join(import.meta.dirname, '..', 'migrations', m), 'utf8'));
  type P = Array<string | number | null>;
  const stmt = (q: string, p: P = []): any => ({
    q, p,
    bind: (...x: P) => stmt(q, x),
    all: async () => ({ results: db.prepare(q).all(...p) }),
    first: async () => (db.prepare(q).get(...p) as any) ?? null,
    run: async () => { db.prepare(q).run(...p); return {}; }
  });
  return {
    prepare: (q: string) => stmt(q),
    batch: async (stmts: Array<{ q: string; p: P }>) => {
      db.exec('BEGIN');
      try { for (const s of stmts) db.prepare(s.q).run(...s.p); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
      return [];
    }
  } as unknown as D1Database;
}
