// The exchange credits ledger (D1). Double entry in millicredits: each transfer writes two rows that
// sum to zero, in one transaction, so the sum of every balance is always zero.

import type { Db } from './db.ts';

/** sold: a seller's visitors' work for market buyers; market: work a site's job got from the market. */
export type CapacityKind = 'own' | 'earned' | 'bought' | 'donated' | 'platform' | 'sold' | 'market' | 'math';
export const siteAccount = (site: string) => `site:${site}`;
export const escrowAccount = (site: string, job: string) => `escrow:${site}:${job}`;
export const ISSUANCE = 'issuance';

export interface Entry { id: number; txn: string; at: number; account: string; amount: number; kind: string; memo: string | null }

const day = (t: number) => new Date(t).toISOString().slice(0, 10);

export class Ledger {
  constructor(private db: Db, private now: () => number = () => Date.now()) {}

  async balance(account: string): Promise<number> {
    return (await this.db.first<{ b: number | null }>('SELECT SUM(amount) AS b FROM ledger WHERE account = ?', account))?.b ?? 0;
  }

  /**
   * Moves milli credits. With `mustCover`, refuses when the source balance is too low (checked inside
   * the same transaction: the debit row is only written if the balance covers it, and the credit row
   * only if the debit row was written).
   */
  async transfer(from: string, to: string, milli: number, kind: string, memo: string | null = null, mustCover = true): Promise<boolean> {
    if (!Number.isInteger(milli) || milli <= 0 || from === to) return false;
    const txn = crypto.randomUUID(), at = this.now();
    const cover = mustCover ? ' WHERE (SELECT COALESCE(SUM(amount), 0) FROM ledger WHERE account = ?) >= ?' : '';
    const coverArgs = mustCover ? [from, milli] : [];
    await this.db.batch([
      [`INSERT INTO ledger (txn, at, account, amount, kind, memo) SELECT ?, ?, ?, ?, ?, ?${cover}`, txn, at, from, -milli, kind, memo, ...coverArgs],
      ['INSERT INTO ledger (txn, at, account, amount, kind, memo) SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM ledger WHERE txn = ?)', txn, at, to, milli, kind, memo, txn]
    ]);
    return !!(await this.db.first('SELECT 1 FROM ledger WHERE txn = ?', txn));
  }

  entries(account: string, limit = 50): Promise<Entry[]> {
    return this.db.all<Entry>('SELECT * FROM ledger WHERE account = ? ORDER BY id DESC LIMIT ?', account, limit);
  }

  /** Adds work to a site's daily capacity counters. */
  async record(site: string, kind: CapacityKind, milli: number, tasks: number) {
    if (tasks <= 0) return;
    await this.db.run(`INSERT INTO capacity (site, day, kind, milli, tasks) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (site, day, kind) DO UPDATE SET milli = milli + excluded.milli, tasks = tasks + excluded.tasks`, site, day(this.now()), kind, milli, tasks);
  }

  capacity(site: string, days = 14) {
    return this.db.all<{ day: string; kind: CapacityKind; milli: number; tasks: number }>(
      'SELECT day, kind, milli, tasks FROM capacity WHERE site = ? AND day >= ? ORDER BY day DESC', site, day(this.now() - days * 864e5));
  }

  /** Checks: every transaction and the whole ledger sum to zero. */
  async audit(): Promise<{ total: number; unbalancedTxns: number }> {
    const total = (await this.db.first<{ t: number | null }>('SELECT SUM(amount) AS t FROM ledger'))?.t ?? 0;
    const bad = (await this.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM (SELECT txn FROM ledger GROUP BY txn HAVING SUM(amount) != 0)'))?.n ?? 0;
    return { total, unbalancedTxns: bad };
  }
}
