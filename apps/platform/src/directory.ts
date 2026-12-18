// The exchange directory: one Durable Object listing jobs open to outside capacity (SPEC §3.3).
// Each site's queue keeps its own entries up to date; an idle site's visitors look here for work.

import { DurableObject } from 'cloudflare:workers';
import type { OpenWork } from './queue.ts';

export interface DirectoryEntry extends OpenWork { site: string }

export class Directory extends DurableObject<Record<string, unknown>> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS entries (site TEXT NOT NULL, job TEXT NOT NULL, kind TEXT NOT NULL, info TEXT NOT NULL,
      available INTEGER, updated INTEGER NOT NULL, PRIMARY KEY (site, job, kind))`);
    // Causes were removed on 18 Dec 2026: their entries are never offered again.
    this.sql.exec(`DELETE FROM entries WHERE kind NOT IN ('exchange')`);
  }

  /** Replaces a site's entries with its current open work. */
  sync(site: string, work: OpenWork[]) {
    this.sql.exec('DELETE FROM entries WHERE site = ?', site);
    for (const w of work)
      this.sql.exec('INSERT INTO entries (site, job, kind, info, available, updated) VALUES (?, ?, ?, ?, ?, ?)',
        site, w.job, w.kind, JSON.stringify(w), w.available, Date.now());
  }

  /** Open work of the given kinds on other sites: exchange jobs with the most credits first. */
  candidates(kinds: Array<'exchange'>, exclude: string, limit = 20): DirectoryEntry[] {
    const out: DirectoryEntry[] = [];
    for (const kind of kinds) {
      const rows = this.sql.exec<{ site: string; info: string }>(
        `SELECT site, info FROM entries WHERE kind = ? AND site != ? ORDER BY COALESCE(available, 0) DESC, updated LIMIT ?`, kind, exclude, limit).toArray();
      for (const r of rows) out.push({ site: r.site, ...(JSON.parse(r.info) as OpenWork) });
    }
    return out;
  }
}
