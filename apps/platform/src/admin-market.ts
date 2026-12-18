// The market's admin side (SPEC §9.1, §9.4, §9.5): pause switch and the numbers the console shows,
// read from the market object's own SQLite (bids, sellers, sales). Plain functions over Sql, so they
// run in the Durable Object and in Node tests alike. Reads are bounded: open bids, the last 50 closed
// bids, and sales of the last 48 hours (one row per hour, bid and seller).

import type { BidRow } from './market.ts';
import type { Sql } from './queue.ts';

export function marketPaused(sql: Sql): boolean {
  return sql.exec<{ value: string }>(`SELECT value FROM settings WHERE key = 'paused'`)[0]?.value === '1';
}
export function setMarketPaused(sql: Sql, paused: boolean) {
  if (paused) sql.exec(`INSERT INTO settings (key, value) VALUES ('paused', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
  else sql.exec(`DELETE FROM settings WHERE key = 'paused'`);
}

export interface MarketAdminView {
  bids: Array<Omit<BidRow, 'info'> & { task: string | null; model: string | null }>;
  sellers: Array<{ site: string; reserve: number }>;
  /** Sales per hour (unix seconds), last 48 hours: millicredits of work, nano-dollars paid and fees. */
  hours: Array<{ hour: number; work: number; amount: number; fee: number }>;
  /** All-time totals from the sales table, and what receipts already cover. */
  totals: { work: number; amount: number; fee: number; receipts: number; signed: number; unsigned: number };
  /** Per selling site, all time: gross (what buyers paid), fee, net (gross − fee). */
  sellerTotals: Array<{ site: string; work: number; gross: number; fee: number; net: number }>;
  /** Per buyer (bid owner), all time: spent and committed budget on open bids. */
  buyerTotals: Array<{ owner: string; bids: number; open: number; spent: number; openBudget: number }>;
  lastSaleHour: number | null;
}

export function marketAdmin(sql: Sql, now: number): MarketAdminView {
  const rows = sql.exec<BidRow>(`SELECT * FROM bids WHERE state = 'open' UNION ALL SELECT * FROM (SELECT * FROM bids WHERE state != 'open' ORDER BY created DESC LIMIT 50)`);
  const bids = rows.map(({ info, ...b }) => {
    const i = info ? JSON.parse(info) as { task?: string; model?: { id?: string } } : null;
    return { ...b, task: i?.task ?? null, model: i?.model?.id ?? null };
  });
  const sellers = sql.exec<{ site: string; reserve: number }>('SELECT site, reserve FROM sellers ORDER BY reserve');
  const since = Math.floor(now / 3_600_000) * 3600 - 47 * 3600;
  const hours = sql.exec<{ hour: number; work: number; amount: number; fee: number }>(
    'SELECT hour, SUM(work) AS work, SUM(amount) AS amount, SUM(fee) AS fee FROM sales WHERE hour >= ? GROUP BY hour ORDER BY hour', since);
  const t = sql.exec<{ work: number | null; amount: number | null; fee: number | null; n: number; receipts: number | null; signed: number | null }>(
    'SELECT SUM(work) AS work, SUM(amount) AS amount, SUM(fee) AS fee, COUNT(*) AS n, SUM(body IS NOT NULL) AS receipts, SUM(sig IS NOT NULL) AS signed FROM sales')[0]!;
  const sellerTotals = sql.exec<{ site: string; work: number; gross: number; fee: number }>(
    'SELECT seller AS site, SUM(work) AS work, SUM(amount) AS gross, SUM(fee) AS fee FROM sales GROUP BY seller ORDER BY gross DESC LIMIT 50')
    .map(s => ({ ...s, net: s.gross - s.fee }));
  const buyerTotals = sql.exec<{ owner: string; bids: number; open: number; spent: number; openBudget: number }>(
    `SELECT owner, COUNT(*) AS bids, SUM(state = 'open') AS open, SUM(spent) AS spent, SUM(CASE WHEN state = 'open' THEN budget - spent ELSE 0 END) AS openBudget
     FROM bids GROUP BY owner ORDER BY spent DESC LIMIT 50`);
  const last = sql.exec<{ h: number | null }>('SELECT MAX(hour) AS h FROM sales')[0]!.h;
  return {
    bids, sellers, hours,
    totals: { work: t.work ?? 0, amount: t.amount ?? 0, fee: t.fee ?? 0, receipts: t.receipts ?? 0, signed: t.signed ?? 0, unsigned: (t.receipts ?? 0) - (t.signed ?? 0) },
    sellerTotals, buyerTotals, lastSaleHour: last
  };
}

/** Sales of one UTC day (for the daily rollup). */
export function marketDay(sql: Sql, day: string): { work: number; amount: number; fee: number; trades: number } {
  const start = Date.parse(`${day}T00:00:00Z`) / 1000;
  const r = sql.exec<{ work: number | null; amount: number | null; fee: number | null; n: number }>(
    'SELECT SUM(work) AS work, SUM(amount) AS amount, SUM(fee) AS fee, COUNT(*) AS n FROM sales WHERE hour >= ? AND hour < ?', start, start + 86400)[0]!;
  return { work: r.work ?? 0, amount: r.amount ?? 0, fee: r.fee ?? 0, trades: r.n };
}
