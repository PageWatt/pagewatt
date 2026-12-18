// The live market's order book and settlement (SPEC.md §7–8). Runs in one Durable Object
// (MarketDO in market-do.ts); this class is plain logic over SQLite so it can be tested in Node.
//
// Every AUCTION_SECONDS: bids (buyers' limit orders on a job) meet asks (sites selling their idle
// visitors' capacity at a reserve price) in one batch auction (spec/market.ts). Each winner gets an
// allocation of reference work for the interval. A selling site's idle visitor then claims part of
// an allocation, leases that much of the bid's job, and on submit the accepted work is paid at the
// interval's clearing price. Receipts per (interval, bid, seller) are signed once the interval's
// leases can no longer settle.

import { AUCTION_SECONDS, amountNano, clear, HOUR_MILLI, MARKET_FEE, type Clearing, type Receipt } from '@pagewatt/spec';
import type { Sql } from './queue.ts';
import { LEASE_TTL_SECONDS } from './queue.ts';

/** Supply forecast: millicredits one idle lease request stands for (a lease is ~5 s of work). */
export const MILLI_PER_REQUEST = 5000;
/** Most reference work one claim may take (a lease is ~5 s; this leaves room for fast devices). */
export const MAX_CLAIM = 60_000;
/** A claim not settled by then is void (lease TTL plus margin). */
const CLAIM_SECONDS = LEASE_TTL_SECONDS + 30;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS bids (id TEXT PRIMARY KEY, owner TEXT NOT NULL, site TEXT NOT NULL, job TEXT NOT NULL, market TEXT NOT NULL,
     price INTEGER NOT NULL, budget INTEGER NOT NULL, spent INTEGER NOT NULL DEFAULT 0, deadline INTEGER, state TEXT NOT NULL, created INTEGER NOT NULL, info TEXT)`,
  `CREATE TABLE IF NOT EXISTS sellers (site TEXT PRIMARY KEY, reserve INTEGER, forecast REAL NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS intervals (n INTEGER PRIMARY KEY, price INTEGER, volume INTEGER NOT NULL, demand INTEGER NOT NULL, supply INTEGER NOT NULL, receipted INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS claims (id TEXT PRIMARY KEY, n INTEGER NOT NULL, bid TEXT NOT NULL, seller TEXT NOT NULL, reserved INTEGER NOT NULL,
     lease TEXT, cost INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS claims_lease ON claims (lease)`,
  `CREATE INDEX IF NOT EXISTS claims_bid ON claims (bid, done)`,
  `CREATE INDEX IF NOT EXISTS claims_open ON claims (done, expires)`,
  `CREATE TABLE IF NOT EXISTS fills (id INTEGER PRIMARY KEY AUTOINCREMENT, n INTEGER NOT NULL, bid TEXT NOT NULL, seller TEXT NOT NULL,
     work INTEGER NOT NULL, amount INTEGER NOT NULL, fee INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS receipts (n INTEGER NOT NULL, bid TEXT NOT NULL, seller TEXT NOT NULL, body TEXT NOT NULL, sig TEXT, PRIMARY KEY (n, bid, seller))`,
  `CREATE INDEX IF NOT EXISTS fills_n ON fills (n)`
];

export interface BidRow { id: string; owner: string; site: string; job: string; market: string; price: number; budget: number; spent: number; deadline: number | null; state: string; created: number; info: string | null }
export interface NewBid { owner: string; site: string; job: string; market: string; price: number; budget: number; deadline?: number | null; info?: unknown }
export interface Claim { id: string; bid: string; site: string; job: string; limit: number }

type Alloc = Map<string, { qty: number; used: number }>;

/**
 * Storage is billed per row read and written (and capped per day on Cloudflare's free plan), so what
 * only matters for seconds lives in memory: idle requests seen, supply forecasts, the current
 * interval's allocations and the recent intervals shown on the market page. If the object restarts,
 * they start again from zero (a few intervals without supply). Storage gets bids, claims, fills,
 * receipts, and intervals only when something traded (receipts need their price).
 */
export class Market {
  private seen = new Map<string, number>();
  private forecast = new Map<string, number>();
  private alloc: { n: number; bids: Alloc; asks: Alloc } = { n: -1, bids: new Map(), asks: new Map() };
  private recent: Array<{ n: number; price: number | null; volume: number; demand: number; supply: number }> = [];

  constructor(private sql: Sql, private now: () => number = Date.now) {
    for (const q of SCHEMA) this.sql.exec(q);
  }

  /** The current interval's number. */
  interval(at = this.now()) { return Math.floor(at / 1000 / AUCTION_SECONDS); }

  // ---- Orders ----

  placeBid(b: NewBid): string {
    const id = crypto.randomUUID();
    this.sql.exec(`INSERT INTO bids (id, owner, site, job, market, price, budget, deadline, state, created, info) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      id, b.owner, b.site, b.job, b.market, Math.round(b.price), Math.round(b.budget), b.deadline ?? null, this.now(), b.info === undefined ? null : JSON.stringify(b.info));
    return id;
  }
  cancelBid(id: string): boolean {
    const b = this.bid(id);
    if (!b || b.state !== 'open') return false;
    this.sql.exec(`UPDATE bids SET state = 'cancelled' WHERE id = ?`, id);
    return true;
  }
  bid(id: string): BidRow | undefined { return this.sql.exec<BidRow>('SELECT * FROM bids WHERE id = ?', id)[0]; }
  openBids(): BidRow[] { return this.sql.exec<BidRow>(`SELECT * FROM bids WHERE state = 'open' ORDER BY created`); }

  /** A site sells its idle visitors' capacity at `reserve` µUSD per reference hour, or stops (null). */
  setSeller(site: string, reserve: number | null) {
    this.sql.exec('INSERT INTO sellers (site, reserve) VALUES (?, ?) ON CONFLICT (site) DO UPDATE SET reserve = excluded.reserve', site, reserve === null ? null : Math.round(reserve));
  }
  seller(site: string): { site: string; reserve: number | null; forecast: number } | undefined {
    const row = this.sql.exec<{ site: string; reserve: number | null }>('SELECT site, reserve FROM sellers WHERE site = ?', site)[0];
    return row ? { ...row, forecast: this.forecast.get(site) ?? 0 } : undefined;
  }

  /** An idle visitor of a selling site asked for work: counts toward the site's supply forecast (in memory). */
  observe(site: string) { this.seen.set(site, (this.seen.get(site) ?? 0) + 1); }

  /** Nano-dollars a bid has committed: spent, plus open claims at their interval's price. */
  private committed(b: BidRow): number {
    const open = this.sql.exec<{ reserved: number; cost: number; lease: string | null; price: number | null }>(
      `SELECT c.reserved, c.cost, c.lease, i.price FROM claims c JOIN intervals i ON i.n = c.n WHERE c.bid = ? AND c.done = 0`, b.id);
    return b.spent + open.reduce((s, c) => s + amountNano(c.lease ? c.cost : c.reserved, c.price ?? 0), 0);
  }

  // ---- The auction ----

  /**
   * Runs the auction for the current interval. `remaining` gives each open bid's job's work still to
   * do (millicredits). Returns the clearing, or null if this interval already ran.
   */
  auction(remaining: Map<string, number>): Clearing | null {
    const n = this.interval();
    if (this.alloc.n === n) return null;
    this.expire();
    const sellers = this.sql.exec<{ site: string; reserve: number }>('SELECT site, reserve FROM sellers WHERE reserve IS NOT NULL');
    // Supply forecast: a moving average of idle lease requests per interval.
    for (const s of sellers) {
      const f = (this.forecast.get(s.site) ?? 0) * 0.7 + (this.seen.get(s.site) ?? 0) * MILLI_PER_REQUEST * 0.3;
      if (f < 1) this.forecast.delete(s.site); else this.forecast.set(s.site, f);
    }
    this.seen.clear();
    // A bid whose money left can't buy one reference second at its limit is spent.
    for (const b of this.openBids())
      if (b.budget - this.committed(b) < amountNano(1000, b.price)) this.sql.exec(`UPDATE bids SET state = 'spent' WHERE id = ?`, b.id);
    const bids = this.openBids().map(b => {
      const affordable = Math.floor(Math.max(0, b.budget - this.committed(b)) * HOUR_MILLI / (b.price * 1000 || 1));
      const reserved = this.sql.exec<{ r: number | null }>(`SELECT SUM(CASE WHEN lease IS NULL THEN reserved ELSE cost END) AS r FROM claims WHERE bid = ? AND done = 0`, b.id)[0]!.r ?? 0;
      return { id: b.id, price: b.price, qty: Math.max(0, Math.min(affordable, (remaining.get(b.id) ?? 0) - reserved)) };
    });
    const asks = sellers.map(s => ({ id: s.site, price: s.reserve, qty: Math.floor(this.forecast.get(s.site) ?? 0) }));
    const c = clear(bids, asks);
    const total = (o: Array<{ qty: number }>) => o.reduce((s, x) => s + x.qty, 0);
    if (c.price !== null) this.sql.exec('INSERT OR IGNORE INTO intervals (n, price, volume, demand, supply) VALUES (?, ?, ?, ?, ?)', n, c.price, c.volume, total(bids), total(asks));
    const alloc = (m: Map<string, number>): Alloc => new Map([...m].map(([id, qty]) => [id, { qty, used: 0 }]));
    this.alloc = { n, bids: alloc(c.bids), asks: alloc(c.asks) };
    this.recent.unshift({ n, price: c.price, volume: c.volume, demand: total(bids), supply: total(asks) });
    this.recent.length = Math.min(this.recent.length, 60);
    // Jobs with nothing left and no work out are done.
    for (const b of this.openBids()) {
      const out = this.sql.exec('SELECT 1 FROM claims WHERE bid = ? AND done = 0 LIMIT 1', b.id).length > 0;
      if ((remaining.get(b.id) ?? 0) <= 0 && !out) this.sql.exec(`UPDATE bids SET state = 'done' WHERE id = ?`, b.id);
    }
    return c;
  }

  // ---- Dispatch ----

  /**
   * An idle visitor of `seller` wants work: hands out part of an allocation both the seller and a
   * bid won this interval. The caller leases at most `limit` millicredits of the job, then confirms.
   */
  claim(seller: string, skip: string[] = []): Claim | null {
    const n = this.interval();
    if (this.alloc.n !== n) return null;
    const ask = this.alloc.asks.get(seller);
    if (!ask || ask.qty - ask.used <= 0) return null;
    const open = [...this.alloc.bids].filter(([id, a]) => a.qty > a.used && !skip.includes(id)).sort((x, y) => (y[1].qty - y[1].used) - (x[1].qty - x[1].used));
    for (const [bidId, a] of open) {
      const bid = this.bid(bidId);
      if (!bid || bid.state !== 'open') continue;
      const limit = Math.min(ask.qty - ask.used, a.qty - a.used, MAX_CLAIM);
      const id = crypto.randomUUID();
      ask.used += limit; a.used += limit;
      this.sql.exec('INSERT INTO claims (id, n, bid, seller, reserved, expires) VALUES (?, ?, ?, ?, ?, ?)', id, n, bidId, seller, limit, this.now() + CLAIM_SECONDS * 1000);
      return { id, bid: bidId, site: bid.site, job: bid.job, limit };
    }
    return null;
  }

  /** After leasing: the lease and its cost (≤ limit), or no lease (the claim is released). */
  confirm(claimId: string, lease: string | null, cost: number) {
    const c = this.sql.exec<{ n: number; bid: string; seller: string; reserved: number }>('SELECT n, bid, seller, reserved FROM claims WHERE id = ? AND done = 0 AND lease IS NULL', claimId)[0];
    if (!c) return;
    const unused = lease ? Math.max(0, c.reserved - cost) : c.reserved;
    if (this.alloc.n === c.n) for (const a of [this.alloc.asks.get(c.seller), this.alloc.bids.get(c.bid)]) if (a) a.used = Math.max(0, a.used - unused);
    if (lease) this.sql.exec('UPDATE claims SET lease = ?, cost = ? WHERE id = ?', lease, Math.min(cost, c.reserved), claimId);
    else this.sql.exec('UPDATE claims SET done = 1 WHERE id = ?', claimId);
  }

  /** Accepted work came back for a market lease: pays it at its interval's clearing price. */
  settle(lease: string, work: number): { amount: number; fee: number } | null {
    const c = this.sql.exec<{ id: string; n: number; bid: string; seller: string; cost: number }>('SELECT id, n, bid, seller, cost FROM claims WHERE lease = ? AND done = 0', lease)[0];
    if (!c) return null;
    this.sql.exec('UPDATE claims SET done = 1 WHERE id = ?', c.id);
    const price = this.sql.exec<{ price: number }>('SELECT price FROM intervals WHERE n = ?', c.n)[0]?.price ?? 0;
    const b = this.bid(c.bid)!;
    const paid = Math.max(0, Math.min(work, c.cost));
    const amount = Math.min(amountNano(paid, price), Math.max(0, b.budget - b.spent)); // never past the budget
    if (paid <= 0 || amount <= 0) return { amount: 0, fee: 0 };
    const fee = Math.round(amount * MARKET_FEE);
    this.sql.exec('INSERT INTO fills (n, bid, seller, work, amount, fee) VALUES (?, ?, ?, ?, ?, ?)', c.n, c.bid, c.seller, paid, amount, fee);
    this.sql.exec('UPDATE bids SET spent = spent + ? WHERE id = ?', amount, c.bid);
    return { amount, fee };
  }

  /** Voids claims whose lease ran out, and closes bids past their deadline or budget. */
  expire() {
    this.sql.exec('UPDATE claims SET done = 1 WHERE done = 0 AND expires < ?', this.now());
    this.sql.exec(`UPDATE bids SET state = 'expired' WHERE state = 'open' AND deadline IS NOT NULL AND deadline < ?`, this.now());
    this.sql.exec(`UPDATE bids SET state = 'spent' WHERE state = 'open' AND spent >= budget`);
  }

  // ---- Receipts ----

  /** Receipts for intervals whose leases can no longer settle, not yet signed. Marks them written. */
  closeIntervals(): Receipt[] {
    const before = this.interval(this.now() - CLAIM_SECONDS * 1000) - 1;
    const out: Receipt[] = [];
    for (const { n } of this.sql.exec<{ n: number }>('SELECT n FROM intervals WHERE receipted = 0 AND n <= ? ORDER BY n', before)) {
      const price = this.sql.exec<{ price: number | null }>('SELECT price FROM intervals WHERE n = ?', n)[0]!.price ?? 0;
      const rows = this.sql.exec<{ bid: string; seller: string; work: number; amount: number; fee: number; owner: string; market: string }>(
        `SELECT f.bid, f.seller, SUM(f.work) AS work, SUM(f.amount) AS amount, SUM(f.fee) AS fee, b.owner, b.market
           FROM fills f JOIN bids b ON b.id = f.bid WHERE f.n = ? GROUP BY f.bid, f.seller ORDER BY f.bid, f.seller`, n);
      for (const r of rows) {
        const receipt: Receipt = { v: 1, interval: n, market: r.market, bid: r.bid, buyer: r.owner, seller: `site:${r.seller}`, work: r.work, price, amount: r.amount, fee: r.fee };
        this.sql.exec('INSERT OR IGNORE INTO receipts (n, bid, seller, body) VALUES (?, ?, ?, ?)', n, r.bid, r.seller, JSON.stringify(receipt));
        out.push(receipt);
      }
      this.sql.exec('UPDATE intervals SET receipted = 1 WHERE n = ?', n);
    }
    return out;
  }
  /** Intervals whose receipts are not written yet. */
  hasOpenIntervals() { return this.sql.exec('SELECT 1 FROM intervals WHERE receipted = 0 LIMIT 1').length > 0; }
  unsigned(limit = 200): Receipt[] {
    return this.sql.exec<{ body: string }>('SELECT body FROM receipts WHERE sig IS NULL ORDER BY n LIMIT ?', limit).map(r => JSON.parse(r.body) as Receipt);
  }
  sign(r: Receipt, sig: string) { this.sql.exec('UPDATE receipts SET sig = ? WHERE n = ? AND bid = ? AND seller = ?', sig, r.interval, r.bid, r.seller.replace(/^site:/, '')); }
  receipts(filter: { bid?: string; seller?: string }, limit = 500): Array<{ receipt: Receipt; signature: string | null }> {
    const rows = filter.bid
      ? this.sql.exec<{ body: string; sig: string | null }>('SELECT body, sig FROM receipts WHERE bid = ? ORDER BY n DESC LIMIT ?', filter.bid, limit)
      : this.sql.exec<{ body: string; sig: string | null }>('SELECT body, sig FROM receipts WHERE seller = ? ORDER BY n DESC LIMIT ?', filter.seller ?? '', limit);
    return rows.map(r => ({ receipt: JSON.parse(r.body) as Receipt, signature: r.sig }));
  }

  // ---- Public views ----

  private bookCache: { at: number; value: ReturnType<Market['readBook']> } | null = null;

  /** Order book depth by price level (no identities), and the last intervals. Read at most every 30 s. */
  book() {
    if (!this.bookCache || this.now() - this.bookCache.at > 30_000) this.bookCache = { at: this.now(), value: this.readBook() };
    return { ...this.bookCache.value, recent: this.recent };
  }
  private readBook() {
    const bidLevels = this.sql.exec<{ market: string; price: number; n: number }>(`SELECT market, price, COUNT(*) AS n FROM bids WHERE state = 'open' GROUP BY market, price ORDER BY price DESC`);
    const levels = new Map<number, { price: number; n: number; supply: number }>();
    for (const s of this.sql.exec<{ site: string; reserve: number }>('SELECT site, reserve FROM sellers WHERE reserve IS NOT NULL')) {
      const l = levels.get(s.reserve) ?? { price: s.reserve, n: 0, supply: 0 };
      l.n++; l.supply += Math.round(this.forecast.get(s.site) ?? 0);
      levels.set(s.reserve, l);
    }
    const day = this.interval() - 86400 / AUCTION_SECONDS;
    const totals = this.sql.exec<{ work: number | null; amount: number | null }>('SELECT SUM(work) AS work, SUM(amount) AS amount FROM fills WHERE n > ?', day)[0]!;
    return { bids: bidLevels, asks: [...levels.values()].sort((x, y) => x.price - y.price), day: { work: totals.work ?? 0, amount: totals.amount ?? 0 } };
  }

  /** Totals for checks: what buyers paid, sellers earned and the platform kept. */
  totals() {
    const f = this.sql.exec<{ work: number | null; amount: number | null; fee: number | null }>('SELECT SUM(work) AS work, SUM(amount) AS amount, SUM(fee) AS fee FROM fills')[0]!;
    const spent = this.sql.exec<{ s: number | null }>('SELECT SUM(spent) AS s FROM bids')[0]!.s ?? 0;
    const receipts = this.sql.exec<{ body: string }>('SELECT body FROM receipts').map(r => JSON.parse(r.body) as Receipt);
    return {
      work: f.work ?? 0, amount: f.amount ?? 0, fee: f.fee ?? 0, spent,
      receipted: { amount: receipts.reduce((s, r) => s + r.amount, 0), fee: receipts.reduce((s, r) => s + r.fee, 0), count: receipts.length }
    };
  }
}
