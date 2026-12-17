// The account database: D1 in production, node:sqlite in tests.

export interface Db {
  all<T>(sql: string, ...params: Array<string | number | null>): Promise<T[]>;
  first<T>(sql: string, ...params: Array<string | number | null>): Promise<T | null>;
  run(sql: string, ...params: Array<string | number | null>): Promise<void>;
  /** Runs statements in one transaction: all or nothing. */
  batch(statements: Array<[string, ...Array<string | number | null>]>): Promise<void>;
}

export function d1(db: D1Database): Db {
  return {
    all: async <T>(q: string, ...p: Array<string | number | null>) => (await db.prepare(q).bind(...p).all<T>()).results,
    first: <T>(q: string, ...p: Array<string | number | null>) => db.prepare(q).bind(...p).first<T>(),
    run: async (q, ...p) => { await db.prepare(q).bind(...p).run(); },
    batch: async stmts => { await db.batch(stmts.map(([q, ...p]) => db.prepare(q).bind(...p))); }
  };
}

const enc = new TextEncoder();
export async function sha256(s: string): Promise<string> {
  const h = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** A random token, URL-safe. */
export function randomToken(bytes = 32): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
