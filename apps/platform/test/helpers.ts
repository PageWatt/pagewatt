// Test helpers: the account database in memory, with the real migrations.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Db } from '../src/db.ts';

export function memoryDb(): Db {
  const db = new DatabaseSync(':memory:');
  for (const m of ['0001_owners.sql', '0002_exchange.sql', '0003_contributors.sql', '0004_buyers.sql', '0006_money.sql', '0008_invoices.sql']) db.exec(readFileSync(join(import.meta.dirname, '..', 'migrations', m), 'utf8'));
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
