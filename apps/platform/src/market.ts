// The live market's order book and settlement (SPEC.md §7–8). Runs in one Durable Object
// (MarketDO in market-do.ts); this class is plain logic over SQLite so it can be tested in Node.
//
// Bids (buyers' limit orders on a job) meet asks (sites selling their idle visitors' capacity at a
// reserve price) in a batch auction (spec/market.ts), at most once per AUCTION_SECONDS and only when
// it matters: when a selling site's visitor asks for work while bids are open. Winners get an
// allocation for that interval; the visitor claims part of it, leases that much of the bid's job,
// and the accepted work is paid at the interval's clearing price.
//
// Storage keeps only the order book and real transactions: open bids, claims while their lease is
// out (deleted once settled or expired), and one running total per (hour, bid, seller) that becomes
// that hour's signed receipt. Forecasts and allocations live in memory: storage is billed per row,
// and if the object restarts they simply start again from zero.
//
// House bids: standing bids the platform owner places from the admin console so the book is never
// empty (a real organization pays for them, like any buyer). They never close on their own: their
// budget renews each UTC day (at auction time, no timer) and their job gets a new round when it is
// done (market-do.ts), so they stay on the book until cancelled.
//
// Direct payments (direct.ts): buyers pay the winning sites themselves, so the market keeps a running tab per
// paying organization and selling site. A site sets how much one buyer may owe it; at that limit the auction
// no longer counts on that pair and no more of that buyer's work goes to that site until a payment is confirmed.
// The limit covers work already handed out, so a tab never passes it. The platform fee is 0 in this mode.

import { AUCTION_SECONDS, amountNano, clear, HOUR_MILLI, MARKET_FEE, MAX_MARKET_FEE, type Clearing, type Receipt } from '@pagewatt/spec';
import { TAB_LIMIT_CENTS } from './direct.ts';
import { OWN_PAGES } from './own-pages.ts';
import type { Sql } from './queue.ts';
import { LEASE_TTL_SECONDS } from './queue.ts';

/** Supply forecast: millicredits one idle lease request stands for (a lease is ~5 s of work). */
export const MILLI_PER_REQUEST = 5000;
/** Most reference work one claim may take (a lease is ~5 s; this leaves room for fast devices). */
export const MAX_CLAIM = 60_000;
/** A claim not settled by then is void (lease TTL plus margin). */
export const CLAIM_SECONDS = LEASE_TTL_SECONDS + 30;

const SCHEMA = [
  // Tables of the first version (test data only) are no longer used.
  'DROP TABLE IF EXISTS allocs', 'DROP TABLE IF EXISTS intervals', 'DROP TABLE IF EXISTS fills', 'DROP TABLE IF EXISTS claims', 'DROP TABLE IF EXISTS receipts',
  `CREATE TABLE IF NOT EXISTS bids (id TEXT PRIMARY KEY, owner TEXT NOT NULL, site TEXT NOT NULL, job TEXT NOT NULL, market TEXT NOT NULL,
     price INTEGER NOT NULL, budget INTEGER NOT NULL, spent INTEGER NOT NULL DEFAULT 0, deadline INTEGER, state TEXT NOT NULL, created INTEGER NOT NULL, info TEXT)`,
  `CREATE TABLE IF NOT EXISTS sellers (site TEXT PRIMARY KEY, reserve INTEGER)`,
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  // The last 60 auctions (market page), kept so a restart of the object does not lose them. wanted: {bid: millicredits}.
  `CREATE TABLE IF NOT EXISTS auctions (n INTEGER PRIMARY KEY, price INTEGER, volume INTEGER NOT NULL, demand INTEGER NOT NULL, supply INTEGER NOT NULL, wanted TEXT NOT NULL)`,
  'DELETE FROM sellers WHERE reserve IS NULL', // a site that stops selling is deleted now; older rows kept it with no reserve
  // Work handed to a visitor and not settled yet, with the price it will be paid at.
  `CREATE TABLE IF NOT EXISTS open_claims (id TEXT PRIMARY KEY, bid TEXT NOT NULL, seller TEXT NOT NULL, price INTEGER NOT NULL,
     reserved INTEGER NOT NULL, lease TEXT, cost INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS open_claims_lease ON open_claims (lease)`,
  `CREATE INDEX IF NOT EXISTS open_claims_bid ON open_claims (bid)`,
  // Sales per hour, bid and seller: running totals, then the signed receipt once the hour is closed.
  `CREATE TABLE IF NOT EXISTS sales (hour INTEGER NOT NULL, bid TEXT NOT NULL, seller TEXT NOT NULL, work INTEGER NOT NULL, amount INTEGER NOT NULL,
     fee INTEGER NOT NULL, body TEXT, sig TEXT, PRIMARY KEY (hour, bid, seller))`,
  // A site's own bids (speedrun) and a seller's sales, read from the dashboard without scanning the tables.
  `CREATE INDEX IF NOT EXISTS bids_owner ON bids (owner)`,
  `CREATE INDEX IF NOT EXISTS sales_seller ON sales (seller, hour)`,
  // House bids: their daily budget (nano-dollars), the UTC day (number) it last renewed, and the job they started from.
  `CREATE TABLE IF NOT EXISTS house (bid TEXT PRIMARY KEY, daily INTEGER NOT NULL, day INTEGER NOT NULL, template TEXT NOT NULL)`,
  // Direct payments: the organization that pays each bid; what it used and paid per selling site (nano-dollars);
  // and each selling site's organization (null: run by the platform, nobody to pay) with its limit per buyer.
  // The last 40 completed leases, for the public market page.
  `CREATE TABLE IF NOT EXISTS latest (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, market TEXT NOT NULL, work INTEGER NOT NULL, amount INTEGER NOT NULL, price INTEGER NOT NULL, own INTEGER NOT NULL, computer INTEGER NOT NULL)`,
  // Sales added up per six hours, for the charts of long periods (history).
  `CREATE TABLE IF NOT EXISTS parts (at INTEGER NOT NULL, market TEXT NOT NULL, computer INTEGER NOT NULL, work INTEGER NOT NULL, amount INTEGER NOT NULL, PRIMARY KEY (at, market, computer))`,
  // Lowest and highest price of each hour's trades, for the price chart.
  `CREATE TABLE IF NOT EXISTS price_range (hour INTEGER PRIMARY KEY, lo INTEGER NOT NULL, hi INTEGER NOT NULL)`,
  // Price candles of 15 minutes (since 22 Dec 2026): first, highest, lowest and last price of the leases settled, and their work.
  `CREATE TABLE IF NOT EXISTS candles (at INTEGER PRIMARY KEY, open INTEGER NOT NULL, high INTEGER NOT NULL, low INTEGER NOT NULL, close INTEGER NOT NULL, work INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS own_payers (payer TEXT PRIMARY KEY)`,
  `CREATE TABLE IF NOT EXISTS bid_payers (bid TEXT PRIMARY KEY, payer TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tabs (payer TEXT NOT NULL, seller TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0, paid INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (payer, seller))`,
  `CREATE TABLE IF NOT EXISTS seller_terms (site TEXT PRIMARY KEY, org TEXT, lim INTEGER NOT NULL)`,
  // The limit is on what a buyer owes an organization for all its sites.
  `CREATE INDEX IF NOT EXISTS seller_terms_org ON seller_terms (org)`
];
/** Nano-dollars a buyer may owe a site that has not set its own limit. */
const DEFAULT_TAB_LIMIT = TAB_LIMIT_CENTS * 10_000_000;
/** SQL condition: a bid that is not a house bid. */
const NOT_HOUSE = 'id NOT IN (SELECT bid FROM house)';

export interface BidRow { id: string; owner: string; site: string; job: string; market: string; price: number; budget: number; spent: number; deadline: number | null; state: string; created: number; info: string | null; min?: number | null; cur?: number | null }
export interface NewBid { owner: string; site: string; job: string; market: string; price: number; budget: number; deadline?: number | null; info?: unknown; /** The organization that pays. */ payer?: string; /** Automatic bid: the lowest price it starts from (price is then its maximum). */ min?: number | null }
export interface Claim { id: string; bid: string; site: string; job: string; limit: number }
export interface HouseBid extends BidRow { daily: number; day: number; template: string }
/** Trades per hour and market: work (millicredits), what buyers paid (nano-dollars), the average price (µUSD per reference hour). */
export interface Trade { hour: number; market: string; work: number; amount: number; price: number }
/** Market history for the charts: how far back, how long each period is (seconds), how long an answer is kept (ms). */
const PART = 21_600;
export const RANGES = {
  '1d': { back: 86_400, step: 3600, keep: 10_000 }, '7d': { back: 7 * 86_400, step: PART, keep: 300_000 },
  '30d': { back: 30 * 86_400, step: 86_400, keep: 300_000 }, all: { back: Infinity, step: 86_400, keep: 300_000 }
} as const;
export type Range = keyof typeof RANGES;
/** Work done in one period: by task, and the part done by connected computers (the rest by readers of sites). */
/** A seller: reserve (µUSD per reference hour) is its price, or its minimum with automatic pricing (auto = 1). */
interface SellerRow { site: string; reserve: number; auto: number; max?: number | null; cur?: number | null }
/** Automatic prices ask this much below the recent market price. */
export const AUTO_DISCOUNT = 0.05;
export interface HistoryPoint { at: number; work: number; amount: number; price: number; lo: number; hi: number; tasks: Record<string, number>; computers: number }
/** A price candle (µUSD per reference hour) over `step` seconds from `at`; work in millicredits. */
export interface Candle { at: number; open: number; high: number; low: number; close: number; work: number }
export interface History { from: number; step: number; points: HistoryPoint[]; candles: { step: number; points: Candle[]; /** The last close before the period shown. */ before: number | null } }
/** Candles are recorded per 15 minutes; the 1-day chart shows them per 30 minutes, longer ranges per period of the range. */
export const CANDLE_SECONDS = 900;
/** fleet: the part of a bid's quantity that connected computers may take (all of it when absent). */
type Alloc = Map<string, { qty: number; used: number; fleet?: number; fleetUsed?: number }>;
const isFleet = (seller: string) => seller.startsWith('fleet-');
/** One completed lease: work (millicredits) that was accepted and its price. `own`: PageWatt's own bid, for which no money is paid. */
export interface Fill { at: number; market: string; work: number; amount: number; price: number; own: boolean; by: 'computer' | 'site' }
/** A house bid waits until it can buy about one lease's worth (millicredits). */
const HOUSE_LOT = 5000;
/** What a house bid offers to readers of PageWatt's sites at any time, even when its hour's part is used up, so that opening a page always finds work. */
const READER_LOT = 10_000;
/** Hours of its budget a house bid may have waiting at most. */
const HOUSE_CATCH_UP = 3;
/** After a seller's device could run nothing of a bid, that pair is left alone for this long (ms), so other bids get the capacity. */
const UNFIT_MS = 60_000;

export class Market {
  private seen = new Map<string, number>();
  private forecast = new Map<string, number>();
  private lastAuction = -1;
  private alloc: { n: number; price: number | null; bids: Alloc; asks: Alloc } = { n: -1, price: null, bids: new Map(), asks: new Map() };
  private recent: Array<{ n: number; price: number | null; volume: number; demand: number; supply: number }> = [];
  /** Work each bid asked for at the last auction (millicredits), for the order book's depth. */
  private wanted = new Map<string, number>();
  private unfit = new Map<string, number>();
  private bookCache: { at: number; value: ReturnType<Market['readBook']> } | null = null;

  constructor(private sql: Sql, private now: () => number = Date.now, private direct = false) {
    for (const q of SCHEMA) this.sql.exec(q);
    // Automatic price (sellers): the reserve is then the minimum, and the ask follows the market (askOf).
    // Price ranges (adapt): a seller's maximum and current ask; a buyer's minimum (its price is the maximum) and current bid.
    for (const q of ['ALTER TABLE sellers ADD COLUMN auto INTEGER NOT NULL DEFAULT 0', 'ALTER TABLE sellers ADD COLUMN max INTEGER', 'ALTER TABLE sellers ADD COLUMN cur INTEGER',
      'ALTER TABLE bids ADD COLUMN min INTEGER', 'ALTER TABLE bids ADD COLUMN cur INTEGER']) { try { this.sql.exec(q); } catch { /* already there */ } }
    this.autoDefaults();
    const kept = this.sql.exec<{ n: number; price: number | null; volume: number; demand: number; supply: number; wanted: string }>('SELECT * FROM auctions ORDER BY n DESC LIMIT 60');
    this.recent = kept.map(({ wanted: _, ...r }) => r);
    if (kept[0]) this.wanted = new Map(Object.entries(JSON.parse(kept[0].wanted) as Record<string, number>));
    // Hours from before price_range existed: the range of each order's average price in the hour. Runs once.
    if (!this.sql.exec('SELECT 1 FROM price_range LIMIT 1').length)
      this.sql.exec(`INSERT INTO price_range (hour, lo, hi) SELECT hour, CAST(ROUND(MIN(amount * 3600.0 / work)) AS INTEGER), CAST(ROUND(MAX(amount * 3600.0 / work)) AS INTEGER) FROM sales WHERE work > 0 GROUP BY hour`);
    // Tabs start on the next full hour: earlier sales were made under other terms (test money) and are owed to nobody.
    if (!direct) this.sql.exec(`DELETE FROM settings WHERE key = 'direct_from'`);
    else this.sql.exec(`INSERT INTO settings (key, value) VALUES ('direct_from', ?) ON CONFLICT (key) DO NOTHING`, String(this.hour() + 3600));
  }

  // ---- Direct payments: tabs ----

  /** First hour (unix seconds) whose sales buyers pay directly to sites; null when payments go through Stripe. */
  directFrom(): number | null {
    const v = this.sql.exec<{ value: string }>(`SELECT value FROM settings WHERE key = 'direct_from'`)[0]?.value;
    return v === undefined ? null : Number(v);
  }
  private payerOf(bid: string): string | null { return this.sql.exec<{ payer: string }>('SELECT payer FROM bid_payers WHERE bid = ?', bid)[0]?.payer ?? null; }
  setPayer(bid: string, payer: string) { this.sql.exec('INSERT INTO bid_payers (bid, payer) VALUES (?, ?) ON CONFLICT (bid) DO UPDATE SET payer = excluded.payer', bid, payer); }
  /** The platform owner's organizations, which never pay money: their bids run only where nothing is owed. */
  setOwnPayer(payer: string) { this.sql.exec('INSERT INTO own_payers (payer) VALUES (?) ON CONFLICT (payer) DO NOTHING', payer); }
  private paysNobody(bid: string): boolean {
    return this.isHouse(bid) || this.sql.exec('SELECT 1 FROM bid_payers b JOIN own_payers o ON o.payer = b.payer WHERE b.bid = ?', bid).length > 0;
  }
  /** Open bids whose paying organization is not recorded (placed before direct payments). */
  unknownPayers(): Array<{ bid: string; owner: string }> {
    return this.sql.exec(`SELECT id AS bid, owner FROM bids WHERE state = 'open' AND id NOT IN (SELECT bid FROM bid_payers)`);
  }
  sellerSites(): string[] { return this.sql.exec<{ site: string }>('SELECT site FROM sellers').map(s => s.site); }
  setSellerTerms(site: string, org: string | null, limit: number) {
    this.sql.exec('INSERT INTO seller_terms (site, org, lim) VALUES (?, ?, ?) ON CONFLICT (site) DO UPDATE SET org = excluded.org, lim = excluded.lim', site, org, Math.round(limit));
  }
  /** Everything a payer has paid a site so far (a total, so sending it twice changes nothing). */
  setPaid(payer: string, seller: string, paid: number) {
    this.sql.exec('INSERT INTO tabs (payer, seller, paid) VALUES (?, ?, ?) ON CONFLICT (payer, seller) DO UPDATE SET paid = excluded.paid', payer, seller, Math.round(paid));
  }
  tab(payer: string, seller: string): { used: number; paid: number } {
    return this.sql.exec<{ used: number; paid: number }>('SELECT used, paid FROM tabs WHERE payer = ? AND seller = ?', payer, seller)[0] ?? { used: 0, paid: 0 };
  }
  /** Nano-dollars of work a bid's payer may still take from `seller`: its organization's limit, less what is owed to all its sites and what they are working on. */
  private room(bid: string, seller: string): number {
    if (!this.direct) return Infinity;
    const payer = this.payerOf(bid);
    const terms = this.sql.exec<{ org: string | null; lim: number }>('SELECT org, lim FROM seller_terms WHERE site = ?', seller)[0];
    if (terms && (terms.org === null || terms.org === payer)) return Infinity; // nobody to pay, or one's own site
    if (this.paysNobody(bid)) return 0; // PageWatt pays no money: its own bids run on its own sites only
    if (!payer) return Infinity;
    const org = terms?.org ?? null;
    const t = org === null ? this.tab(payer, seller) : this.sql.exec<{ used: number | null; paid: number | null }>(
      'SELECT SUM(t.used) AS used, SUM(t.paid) AS paid FROM seller_terms s JOIN tabs t ON t.payer = ? AND t.seller = s.site WHERE s.org = ?', payer, org)[0]!;
    const out = this.sql.exec<{ reserved: number; cost: number; lease: string | null; price: number }>(
      'SELECT c.reserved, c.cost, c.lease, c.price FROM open_claims c JOIN bid_payers p ON p.bid = c.bid WHERE (c.seller = ? OR c.seller IN (SELECT site FROM seller_terms WHERE org = ?)) AND p.payer = ?', seller, org, payer)
      .reduce((s, c) => s + amountNano(c.lease ? c.cost : c.reserved, c.price), 0);
    return Math.max(0, (terms?.lim ?? DEFAULT_TAB_LIMIT) - ((t.used ?? 0) - (t.paid ?? 0)) - out);
  }

  /** The platform fee on each sale (a fraction), set by the admin; MARKET_FEE until then. */
  fee(): number {
    if (this.direct) return 0; // buyers pay sites directly: there is nothing to take a fee from
    const v = this.sql.exec<{ value: string }>(`SELECT value FROM settings WHERE key = 'fee'`)[0]?.value;
    return v === undefined ? MARKET_FEE : Number(v);
  }
  setFee(fee: number): boolean {
    if (!(fee >= 0 && fee <= MAX_MARKET_FEE)) return false;
    this.sql.exec(`INSERT INTO settings (key, value) VALUES ('fee', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, String(fee));
    return true;
  }

  /** The current interval's number. */
  interval(at = this.now()) { return Math.floor(at / 1000 / AUCTION_SECONDS); }
  /** Unix seconds of the start of the hour a time falls in. */
  private hour(at = this.now()) { return Math.floor(at / 3_600_000) * 3600; }
  /** The UTC day number a time falls in. */
  private day(at = this.now()) { return Math.floor(at / 86_400_000); }

  // ---- Orders ----

  placeBid(b: NewBid): string {
    const id = crypto.randomUUID();
    this.sql.exec(`INSERT INTO bids (id, owner, site, job, market, price, budget, deadline, state, created, info, min) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
      id, b.owner, b.site, b.job, b.market, Math.round(b.price), Math.round(b.budget), b.deadline ?? null, this.now(), b.info === undefined ? null : JSON.stringify(b.info),
      b.min != null && b.min > 0 && b.min < b.price ? Math.round(b.min) : null);
    if (b.payer) this.setPayer(id, b.payer);
    this.bookCache = null;
    return id;
  }
  cancelBid(id: string): boolean {
    const b = this.bid(id);
    if (!b || b.state !== 'open') return false;
    this.sql.exec(`UPDATE bids SET state = 'cancelled' WHERE id = ?`, id);
    this.sql.exec('DELETE FROM house WHERE bid = ?', id);
    this.alloc.bids.delete(id);
    this.bookCache = null;
    return true;
  }
  bid(id: string): BidRow | undefined { return this.sql.exec<BidRow>('SELECT * FROM bids WHERE id = ?', id)[0]; }
  /** One owner's bids, newest first (indexed: reads only that owner's rows). */
  bidsOf(owner: string, limit = 50): BidRow[] { return this.sql.exec<BidRow>('SELECT * FROM bids WHERE owner = ? ORDER BY created DESC LIMIT ?', owner, limit); }

  /**
   * Places a bid for an owner who may have at most one open bid per job and `maxOpen` nano-dollars of
   * open budget in total (sites' speedrun bids while money is in test mode).
   */
  placeOwnBid(b: NewBid, maxOpen: number): { id: string } | { error: string } {
    const open = this.bidsOf(b.owner, 500).filter(x => x.state === 'open');
    if (open.some(x => x.job === b.job)) return { error: 'This job already has an open bid: cancel it first.' };
    const committed = open.reduce((s, x) => s + Math.max(0, x.budget - x.spent), 0);
    if (committed + b.budget > maxOpen) return { error: `Open budgets may total at most $${maxOpen / 1e9} (now $${(committed / 1e9).toFixed(2)} open).` };
    return { id: this.placeBid(b) };
  }
  /** Cancels an owner's open bid on a job. */
  cancelOwnBid(owner: string, job: string): boolean {
    const b = this.bidsOf(owner, 500).find(x => x.state === 'open' && x.job === job);
    return b ? this.cancelBid(b.id) : false;
  }
  openBids(): BidRow[] { return this.sql.exec<BidRow>(`SELECT * FROM bids WHERE state = 'open' ORDER BY created`); }

  // ---- House bids ----

  /** Places a house bid: `daily` nano-dollars to spend per UTC day, renewed on demand; it never closes on its own. */
  placeHouseBid(b: Omit<NewBid, 'budget' | 'deadline'>, daily: number, template = b.job): string {
    const id = this.placeBid({ ...b, budget: daily, deadline: null });
    this.sql.exec('INSERT INTO house (bid, daily, day, template) VALUES (?, ?, ?, ?)', id, Math.round(daily), this.day(), template);
    return id;
  }
  /** Open house bids, oldest first. */
  houseBids(): HouseBid[] {
    return this.sql.exec<HouseBid>(`SELECT b.*, h.daily, h.day, h.template FROM bids b JOIN house h ON h.bid = b.id WHERE b.state = 'open' ORDER BY b.created`);
  }
  isHouse(bid: string): boolean { return this.sql.exec('SELECT 1 FROM house WHERE bid = ?', bid).length > 0; }
  /** A new day: each house bid may spend its daily budget again (what was left yesterday does not carry over). */
  renewHouse(): number {
    const today = this.day();
    const due = this.sql.exec<{ bid: string; daily: number }>(`SELECT h.bid, h.daily FROM house h JOIN bids b ON b.id = h.bid WHERE b.state = 'open' AND h.day < ?`, today);
    for (const h of due) {
      this.sql.exec('UPDATE bids SET budget = spent + ? WHERE id = ?', h.daily, h.bid);
      this.sql.exec('UPDATE house SET day = ? WHERE bid = ?', today, h.bid);
    }
    // Capacity that did not come is not caught up for more than three hours: the rest of that budget lapses.
    for (const b of this.houseBids()) {
      const p = this.housePace(b);
      if (p && p.waiting > HOUSE_CATCH_UP) this.sql.exec('UPDATE bids SET budget = budget - ? WHERE id = ?', Math.round((p.waiting - HOUSE_CATCH_UP) * b.daily / 24), b.id);
    }
    return due.length;
  }
  /** A house bid moves to its job's next round (the previous one is done). */
  rebind(bid: string, job: string) { this.sql.exec(`UPDATE bids SET job = ? WHERE id = ? AND state = 'open'`, job, bid); }

  /**
   * A site sells its idle visitors' capacity at `reserve` µUSD per reference hour, or stops (null). auto: automatic
   * price, with `reserve` as the minimum (askOf). Left out, a seller keeps its choice; a new one gets automatic pricing
   * if it is PageWatt's own (its demo sites, and the sites and computers of the owner's organizations).
   */
  setSeller(site: string, reserve: number | null, auto?: boolean, max?: number | null) {
    if (reserve === null) this.sql.exec('DELETE FROM sellers WHERE site = ?', site);
    else {
      const a = auto ?? (this.sql.exec<{ auto: number }>('SELECT auto FROM sellers WHERE site = ?', site)[0]?.auto === 1 || (!this.sql.exec('SELECT 1 FROM sellers WHERE site = ?', site).length && this.isOwnSeller(site)));
      // max: the highest an automatic price goes (left out: kept; null: none). A new range starts again from the market.
      const top = max === undefined ? this.sql.exec<{ max: number | null }>('SELECT max FROM sellers WHERE site = ?', site)[0]?.max ?? null : max === null || !(max > reserve) ? null : Math.round(max);
      this.sql.exec('INSERT INTO sellers (site, reserve, auto, max, cur) VALUES (?, ?, ?, ?, NULL) ON CONFLICT (site) DO UPDATE SET reserve = excluded.reserve, auto = excluded.auto, max = excluded.max, cur = CASE WHEN sellers.reserve = excluded.reserve AND sellers.max IS excluded.max THEN sellers.cur ELSE NULL END',
        site, Math.round(reserve), a ? 1 : 0, top);
    }
    this.bookCache = null;
  }
  seller(site: string): { site: string; reserve: number | null; auto: boolean; max: number | null; ask: number | null; forecast: number } | undefined {
    const row = this.sql.exec<SellerRow>('SELECT site, reserve, auto, max, cur FROM sellers WHERE site = ?', site)[0];
    return row ? { site, reserve: row.reserve, auto: row.auto === 1, max: row.max ?? null, ask: this.askOf(row, this.bestBids()), forecast: this.forecast.get(site) ?? 0 } : undefined;
  }
  /** Every seller with its minimum (reserve), automatic pricing and the price it asks now, cheapest first. */
  sellersView(): Array<{ site: string; reserve: number; auto: boolean; max: number | null; ask: number }> {
    const open = this.bestBids();
    return this.sql.exec<SellerRow>('SELECT site, reserve, auto, max, cur FROM sellers').map(s => ({ site: s.site, reserve: s.reserve, auto: s.auto === 1, max: s.max ?? null, ask: this.askOf(s, open) })).sort((a, b) => a.ask - b.ask);
  }
  /** PageWatt's own inventory: its demo sites, and the sites and computers of the owner's organizations. */
  private isOwnSeller(site: string): boolean {
    return site in OWN_PAGES || this.sql.exec('SELECT 1 FROM seller_terms t JOIN own_payers o ON o.payer = t.org WHERE t.site = ?', site).length > 0;
  }
  /** Automatic pricing was turned on once for PageWatt's own sellers that existed before it (22 Dec 2026). */
  private autoDefaults() {
    if (this.sql.exec(`SELECT 1 FROM settings WHERE key = 'auto_own_sellers'`).length) return;
    for (const s of this.sql.exec<{ site: string }>('SELECT site FROM sellers')) if (this.isOwnSeller(s.site)) this.sql.exec('UPDATE sellers SET auto = 1 WHERE site = ?', s.site);
    this.sql.exec(`INSERT INTO settings (key, value) VALUES ('auto_own_sellers', '1')`);
  }
  /** Open bids' current prices and sites (a seller never trades with its own site's bids). */
  private bestBids(): Array<{ site: string; price: number }> { return this.openBids().map(b => ({ site: b.site, price: this.livePrice(b) })); }
  /**
   * After each auction, automatic prices move toward what it showed, each inside its own range. A seller that sold all
   * it offered moves a quarter of the way up to the best bid it could serve; one that sold nothing while lower bids were
   * waiting moves halfway down to the best of them. A buyer that got all it wanted moves a quarter of the way down to
   * the clearing price; one that did not moves halfway up to the cheapest seller it could reach, or 5% up when sellers
   * were in reach but their capacity went to a buyer paying as much or more. Scarce capacity alone does not raise it. A price within 1% of its target takes the target.
   */
  private adapt(bids: Array<{ id: string; price: number; qty: number; site: string; wants: boolean }>, asks: Array<{ id: string; price: number; qty: number }>,
    gotBids: Map<string, number>, gotAsks: Map<string, number>, clearing: number | null) {
    const toward = (cur: number, target: number, share: number) => {
      const next = Math.round(cur + (target - cur) * share);
      return Math.abs(target - next) <= cur * 0.01 ? target : next;
    };
    for (const s of this.sql.exec<SellerRow>('SELECT site, reserve, auto, max, cur FROM sellers WHERE auto = 1')) {
      const a = asks.find(x => x.id === s.site);
      if (!a || a.qty <= 0) continue; // nothing offered: nothing learned
      const sold = gotAsks.get(s.site) ?? 0, cur = a.price, hi = s.max ?? Infinity;
      const serve = bids.filter(b => b.site !== s.site && b.wants).map(b => b.price);
      let next = cur;
      if (sold >= a.qty) {
        const up = Math.min(hi, Math.max(0, ...serve));
        if (up > cur) next = Math.min(up, Math.max(toward(cur, up, 0.25), Math.round(cur * 1.01)));
      } else if (sold === 0) {
        const below = serve.filter(p => p < cur && p >= s.reserve);
        if (below.length) next = toward(cur, Math.max(...below), 0.5);
      }
      next = Math.min(hi, Math.max(s.reserve, next));
      if (next !== s.cur) { this.sql.exec('UPDATE sellers SET cur = ? WHERE site = ?', next, s.site); this.bookCache = null; }
    }
    for (const b of bids) {
      if (!b.wants) continue;
      const row = this.bid(b.id), r = row ? this.bidRange(row) : null;
      if (!row || !r || r.house) continue; // a house bid already follows its own backlog
      const got = gotBids.get(b.id) ?? 0, cur = b.price;
      const reach = asks.filter(a => a.id !== b.site && a.qty > 0).map(a => a.price);
      let next = cur;
      if (b.qty > 0 && got >= b.qty) { if (clearing !== null && clearing < cur) next = toward(cur, Math.max(r.min, clearing), 0.25); }
      else {
        const above = reach.filter(p => p > cur && p <= r.max);
        if (above.length) next = toward(cur, Math.min(...above), 0.5);
        // Sellers in reach, but their capacity went to a buyer paying at least as much: outbid it, 5% at a time.
        else if (reach.some(p => p <= cur) && bids.some(o => o.id !== b.id && o.price >= cur && (gotBids.get(o.id) ?? 0) > 0)) next = Math.round(cur * 1.05);
      }
      next = Math.min(r.max, Math.max(r.min, next));
      if (next !== row.cur) { this.sql.exec('UPDATE bids SET cur = ? WHERE id = ?', next, b.id); this.bookCache = null; }
    }
  }

  /**
   * What a seller asks now. A fixed price is the reserve. An automatic price stays between the seller's minimum
   * (reserve) and its maximum, if any. It starts 5% below the median price of the last 30 auctions that traded (else
   * the last price), then moves after each auction (adapt), and it is never above the best open bid it could serve.
   */
  askOf(s: SellerRow, bids: Array<{ site: string; price: number }>): number {
    if (s.auto !== 1) return s.reserve;
    const best = Math.max(0, ...bids.filter(b => b.site !== s.site).map(b => b.price));
    if (s.cur != null) { // moved by adapt after each auction; never above the best bid it can serve now, so it never misses a sale
      const ask = best > 0 ? Math.min(s.cur, best) : s.cur;
      return Math.min(s.max ?? Infinity, Math.max(s.reserve, ask));
    }
    const traded = this.recent.filter(r => r.volume > 0 && r.price !== null).slice(0, 30).map(r => r.price!).sort((a, b) => a - b);
    const ref = traded.length ? traded[traded.length >> 1]! : this.lastPrice();
    if (ref === null) return s.reserve; // no market yet: the minimum
    let ask = Math.round(ref * (1 - AUTO_DISCOUNT));
    if (best > 0) ask = Math.min(ask, best);
    return Math.min(s.max ?? Infinity, Math.max(s.reserve, ask));
  }

  /** An idle visitor of a selling site asked for work: counts toward the site's supply forecast (in memory). */
  observe(site: string) { this.seen.set(site, (this.seen.get(site) ?? 0) + 1); }

  /** Nano-dollars a bid has committed: spent, plus open claims at their price. */
  private committed(b: BidRow): number {
    const open = this.sql.exec<{ reserved: number; cost: number; lease: string | null; price: number }>('SELECT reserved, cost, lease, price FROM open_claims WHERE bid = ?', b.id);
    return b.spent + open.reduce((s, c) => s + amountNano(c.lease ? c.cost : c.reserved, c.price), 0);
  }

  // ---- The auction ----

  /** Whether a visitor's request should run the auction first: bids are open and this interval hasn't run. */
  auctionDue(): boolean { return this.alloc.n !== this.interval() && this.openBids().length > 0; }

  /**
   * Runs the auction for the current interval. `remaining` gives each open bid's job's work still to
   * do (millicredits); `asker` is the selling site whose visitor is waiting (it counts as supply now).
   * Returns the clearing, or null if this interval already ran.
   */
  auction(remaining: Map<string, number>, asker?: string): Clearing | null {
    const n = this.interval();
    if (this.alloc.n === n) return null;
    this.expire();
    const open = this.bestBids();
    const sellers = this.sql.exec<SellerRow>('SELECT site, reserve, auto, max, cur FROM sellers');
    // Supply forecast: a moving average of idle requests per interval, fading over intervals without an auction.
    const fade = 0.7 ** Math.min(50, this.lastAuction < 0 ? 1 : n - this.lastAuction);
    for (const s of sellers) {
      let f = (this.forecast.get(s.site) ?? 0) * fade + (this.seen.get(s.site) ?? 0) * MILLI_PER_REQUEST * 0.3;
      if (s.site === asker) f = Math.max(f, MILLI_PER_REQUEST);
      if (f < 1) this.forecast.delete(s.site); else this.forecast.set(s.site, f);
    }
    this.seen.clear();
    this.lastAuction = n;
    this.renewHouse();
    // A bid whose money left can't buy one reference second at its limit is spent (house bids wait for the next day).
    for (const b of this.openBids())
      if (!this.isHouse(b.id) && b.budget - this.committed(b) < amountNano(1000, b.price)) this.sql.exec(`UPDATE bids SET state = 'spent' WHERE id = ?`, b.id);
    const asks = sellers.map(s => ({ id: s.site, price: this.askOf(s, open), qty: Math.floor(this.forecast.get(s.site) ?? 0) }));
    const bids = this.openBids().map(row => ({ ...row, price: this.livePrice(row) })).map(b => {
      const affordable = Math.floor(Math.max(0, b.budget - this.committed(b)) * HOUR_MILLI / (b.price * 1000 || 1));
      const out = this.sql.exec<{ r: number | null }>('SELECT SUM(CASE WHEN lease IS NULL THEN reserved ELSE cost END) AS r FROM open_claims WHERE bid = ?', b.id)[0]!.r ?? 0;
      // Less than one reference second of money left (a house bid at the end of its day): nothing to buy.
      let qty = affordable < 1000 ? 0 : Math.max(0, Math.min(affordable, (remaining.get(b.id) ?? 0) - out));
      const pace = this.housePace(b);
      if (pace !== null) qty = pace.lot >= Math.min(pace.enough, affordable) ? Math.min(qty, pace.lot) : 0;
      // With direct payments a house bid costs nothing: readers may always take a little more than the hour's part (see settle).
      const fleet = pace !== null && this.direct ? qty : undefined;
      if (fleet !== undefined) qty = Math.max(qty, Math.min(READER_LOT, Math.max(0, (remaining.get(b.id) ?? 0) - out)));
      if (this.direct && qty > 0) {
        // Only capacity of sites that still extend this buyer a tab: a buyer at its limits must not take volume from others.
        qty = Math.min(qty, asks.reduce((s, a) => s + (a.price > b.price || a.id === b.site ? 0 : Math.min(a.qty, this.milliFor(this.room(b.id, a.id), b.price))), 0));
      }
      // Nothing here can run it (see confirm): it must not hold capacity that other bids could use.
      if (qty > 0 && asks.every(a => a.qty <= 0 || a.price > b.price || a.id === b.site || this.isUnfit(b.id, a.id))) qty = 0;
      // wants: work it would take at a reachable price (a bid priced below every seller gets qty 0 but still wants).
      const wants = affordable >= 1000 && (remaining.get(b.id) ?? 0) - out > 0 && (pace === null || qty > 0 || pace.lot >= Math.min(pace.enough, affordable));
      return { id: b.id, price: b.price, qty, fleet, site: b.site, wants };
    });
    const own = (id: string) => this.direct && this.paysNobody(id);
    const c = clear(bids.filter(b => !own(b.id)), asks);
    // PageWatt's own bids (direct payments): after the buyers, they take what is left of its own sites. They never
    // move the price buyers pay, nor hold capacity of sites they can't use.
    const share = (id: string) => this.housePace(this.bid(id)!)?.share ?? 0; // the bid furthest behind its day goes first
    let lo = c.price ?? 0, hi = c.price ?? Infinity; // the buyers' price when there is one, else these bids' own range
    for (const b of bids.filter(b => own(b.id) && b.qty > 0).sort((x, y) => share(x.id) - share(y.id))) {
      if (b.price < lo) continue;
      const site = this.bid(b.id)!.site, top = Math.min(hi, b.price);
      let want = b.qty, got = 0, computers = b.fleet ?? Infinity;
      for (const a of [...asks].sort((x, y) => x.price - y.price)) {
        const left = a.qty - (c.asks.get(a.id) ?? 0);
        if (left <= 0 || a.id === site || a.price > top || this.room(b.id, a.id) !== Infinity || this.isUnfit(b.id, a.id)) continue;
        const q = Math.min(want, left, isFleet(a.id) ? computers : Infinity);
        if (q <= 0) continue;
        if (isFleet(a.id)) computers -= q;
        want -= q; got += q; lo = Math.max(lo, a.price);
        c.asks.set(a.id, (c.asks.get(a.id) ?? 0) + q);
        if (want <= 0) break;
      }
      if (!got) continue;
      hi = top;
      c.bids.set(b.id, got); c.volume += got;
    }
    if (c.price === null && c.volume > 0) c.price = Math.round((lo + hi) / 2); // like clear(): halfway between seller and buyer
    const total = (o: Array<{ qty: number }>) => o.reduce((s, x) => s + x.qty, 0);
    const alloc = (m: Map<string, number>): Alloc => new Map([...m].map(([id, qty]) => [id, { qty, used: 0 }]));
    this.alloc = { n, price: c.price, bids: alloc(c.bids), asks: alloc(c.asks) };
    for (const b of bids) { const a = this.alloc.bids.get(b.id); if (a && b.fleet !== undefined) a.fleet = b.fleet; }
    this.recent.unshift({ n, price: c.price, volume: 0, demand: total(bids), supply: total(asks) });
    this.wanted = new Map(bids.filter(b => b.qty > 0).map(b => [b.id, b.qty]));
    this.adapt(bids, asks, c.bids, c.asks, c.price);
    this.recent.length = Math.min(this.recent.length, 60);
    this.sql.exec('INSERT OR REPLACE INTO auctions (n, price, volume, demand, supply, wanted) VALUES (?, ?, 0, ?, ?, ?)', n, c.price, total(bids), total(asks), JSON.stringify(Object.fromEntries(this.wanted)));
    if (this.recent.length === 60) this.sql.exec('DELETE FROM auctions WHERE n < ?', this.recent[59]!.n);
    // Jobs with nothing left and no work out are done (a house bid's job gets a new round instead).
    for (const b of this.openBids()) {
      if (this.isHouse(b.id)) continue;
      const out = this.sql.exec('SELECT 1 FROM open_claims WHERE bid = ? LIMIT 1', b.id).length > 0;
      if ((remaining.get(b.id) ?? 0) <= 0 && !out) { this.sql.exec(`UPDATE bids SET state = 'done' WHERE id = ?`, b.id); this.bookCache = null; }
    }
    return c;
  }

  /**
   * A house bid comes back to the market every hour with 1/24 of its daily budget, each bid at its own minutes past
   * the hour (12 apart), so the book trades all day. lot: millicredits it may buy now; enough: the least worth buying;
   * share: the part of the day's budget already used. Null for other bids.
   */
  private housePace(b: BidRow): { left: number; lot: number; enough: number; share: number; waiting: number } | null {
    const h = this.sql.exec<{ daily: number; place: number }>('SELECT daily, (SELECT COUNT(*) FROM house x WHERE x.rowid < house.rowid) AS place FROM house WHERE bid = ?', b.id)[0];
    if (!h) return null;
    const used = this.committed(b) - (b.budget - h.daily);
    // A lapsed part lowers the budget (renewHouse) and so counts as used.
    const released = h.daily * Math.max(0, Math.floor((this.now() % 86_400_000 - (h.place % 5) * 720_000) / 3_600_000) + 1) / 24;
    const milli = (nano: number) => Math.floor(nano * HOUR_MILLI / (b.price * 1000 || 1));
    return { left: Math.max(0, Math.floor(released - used)), lot: milli(Math.max(0, released - used)), enough: Math.max(1000, Math.min(HOUSE_LOT, milli(h.daily / 24))), share: used / h.daily, waiting: Math.max(0, released - used) / (h.daily / 24) };
  }
  /**
   * What a bid offers now. A buyer's bid is its limit. A house bid follows its own backlog: 85% of its base price when
   * little work is waiting, 30 points more for each hour's worth waiting, up to 175%. It falls again as work is done.
   */
  livePrice(b: BidRow): number {
    const r = this.bidRange(b);
    if (r === null) return b.price;
    return r.house ? r.start : Math.min(r.max, Math.max(r.min, b.cur ?? r.start));
  }
  /**
   * The range an automatic bid moves in (adapt), or null for a fixed bid. A buyer that set a minimum moves between it
   * and its price, starting at the minimum. A house bid moves between 85% and 175% of its base price, starting from its
   * backlog: 85% when little work is waiting, 30 points more for each hour's worth waiting.
   */
  private bidRange(b: BidRow): { min: number; max: number; start: number; house?: boolean } | null {
    const pace = this.housePace(b);
    if (pace !== null) return { min: Math.round(b.price * 0.85), max: Math.round(b.price * 1.75), start: Math.round(b.price * (0.85 + 0.3 * Math.min(3, pace.waiting)) / 1000) * 1000, house: true };
    return b.min != null ? { min: b.min, max: b.price, start: b.min } : null;
  }
  private isUnfit(bid: string, seller: string): boolean { return (this.unfit.get(`${bid} ${seller}`) ?? 0) > this.now(); }

  /** Millicredits `nano` dollars buy at `price`; none when that is under one reference second. */
  private milliFor(nano: number, price: number): number {
    if (nano === Infinity) return Infinity;
    const milli = Math.floor(nano * HOUR_MILLI / (price * 1000 || 1));
    return milli < 1000 ? 0 : milli;
  }

  // ---- Dispatch ----

  /**
   * An idle visitor of `seller` wants work: hands out part of an allocation both the seller and a
   * bid won this interval. The caller leases at most `limit` millicredits of the job, then confirms.
   */
  claim(seller: string, skip: string[] = []): Claim | null {
    const n = this.interval();
    if (this.alloc.n !== n || this.alloc.price === null) return null;
    const ask = this.alloc.asks.get(seller);
    if (!ask || ask.qty - ask.used <= 0) return null;
    const open = [...this.alloc.bids].filter(([id, a]) => a.qty > a.used && !skip.includes(id)).sort((x, y) => (y[1].qty - y[1].used) - (x[1].qty - x[1].used));
    for (const [bidId, a] of open) {
      const bid = this.bid(bidId);
      if (!bid || bid.state !== 'open' || bid.site === seller || this.isUnfit(bidId, seller)) continue; // a site never sells to its own bid
      const limit = Math.min(ask.qty - ask.used, a.qty - a.used, isFleet(seller) && a.fleet !== undefined ? a.fleet - (a.fleetUsed ?? 0) : Infinity, MAX_CLAIM, this.direct ? this.milliFor(this.room(bidId, seller), this.alloc.price) : Infinity);
      if (limit <= 0) continue; // this buyer owes this site its limit: another buyer's work, if any
      const id = crypto.randomUUID();
      ask.used += limit; a.used += limit;
      if (isFleet(seller)) a.fleetUsed = (a.fleetUsed ?? 0) + limit;
      this.sql.exec('INSERT INTO open_claims (id, bid, seller, price, reserved, expires) VALUES (?, ?, ?, ?, ?, ?)',
        id, bidId, seller, this.alloc.price, limit, this.now() + CLAIM_SECONDS * 1000);
      return { id, bid: bidId, site: bid.site, job: bid.job, limit };
    }
    return null;
  }

  /** After leasing: the lease and its cost (≤ limit), or no lease (the claim is released). */
  confirm(claimId: string, lease: string | null, cost: number): string | null {
    const c = this.sql.exec<{ bid: string; seller: string; reserved: number }>('SELECT bid, seller, reserved FROM open_claims WHERE id = ? AND lease IS NULL', claimId)[0];
    if (!c) return null;
    const unused = lease ? Math.max(0, c.reserved - cost) : c.reserved;
    for (const a of [this.alloc.asks.get(c.seller), this.alloc.bids.get(c.bid)]) if (a) {
      a.used = Math.max(0, a.used - unused);
      if (isFleet(c.seller) && a.fleetUsed) a.fleetUsed = Math.max(0, a.fleetUsed - unused);
    }
    if (lease) this.sql.exec('UPDATE open_claims SET lease = ?, cost = ? WHERE id = ?', lease, Math.min(cost, c.reserved), claimId);
    else {
      this.sql.exec('DELETE FROM open_claims WHERE id = ?', claimId);
      if (this.unfit.size > 500) this.unfit.clear();
      this.unfit.set(`${c.bid} ${c.seller}`, this.now() + UNFIT_MS);
    }
    // What was traded in an auction is the work devices took, not what was allocated.
    if (lease && this.recent[0]?.n === this.alloc.n) {
      this.recent[0].volume += Math.min(cost, c.reserved);
      this.sql.exec('UPDATE auctions SET volume = ? WHERE n = ?', this.recent[0].volume, this.alloc.n);
    }
    return c.bid;
  }

  /** Accepted work came back for a market lease: pays it at its claim's clearing price, adds it to the hour's sale. */
  settle(lease: string, work: number): { amount: number; fee: number } | null {
    const c = this.sql.exec<{ id: string; bid: string; seller: string; cost: number; price: number }>('SELECT id, bid, seller, cost, price FROM open_claims WHERE lease = ?', lease)[0];
    if (!c) return null;
    this.sql.exec('DELETE FROM open_claims WHERE id = ?', c.id);
    const b = this.bid(c.bid)!;
    const paid = Math.max(0, Math.min(work, c.cost));
    // A reader's work beyond a house bid's hour is added to its budget: the next hour's part still comes whole.
    const pace = this.direct && !isFleet(c.seller) ? this.housePace(b) : null, extra = pace ? amountNano(paid, c.price) - pace.left : 0;
    if (extra > 0) { this.sql.exec('UPDATE bids SET budget = budget + ? WHERE id = ?', extra, b.id); b.budget += extra; }
    const amount = Math.min(amountNano(paid, c.price), Math.max(0, b.budget - b.spent)); // never past the budget
    if (paid <= 0 || amount <= 0) return { amount: 0, fee: 0 };
    const fee = Math.round(amount * this.fee());
    this.sql.exec(`INSERT INTO sales (hour, bid, seller, work, amount, fee) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (hour, bid, seller) DO UPDATE SET work = work + excluded.work, amount = amount + excluded.amount, fee = fee + excluded.fee`,
      this.hour(), c.bid, c.seller, paid, amount, fee);
    this.sql.exec('INSERT INTO price_range (hour, lo, hi) VALUES (?, ?, ?) ON CONFLICT (hour) DO UPDATE SET lo = MIN(lo, excluded.lo), hi = MAX(hi, excluded.hi)', this.hour(), c.price, c.price);
    const t = Math.floor(this.now() / 1000);
    this.sql.exec(`INSERT INTO candles (at, open, high, low, close, work) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (at) DO UPDATE SET
      high = MAX(high, excluded.high), low = MIN(low, excluded.low), close = excluded.close, work = work + excluded.work`, t - t % CANDLE_SECONDS, c.price, c.price, c.price, c.price, paid);
    this.sql.exec('UPDATE bids SET spent = spent + ? WHERE id = ?', amount, c.bid);
    this.sql.exec('INSERT INTO latest (at, market, work, amount, price, own, computer) VALUES (?, ?, ?, ?, ?, ?, ?)',
      this.now(), b.market, paid, amount, c.price, this.paysNobody(c.bid) ? 1 : 0, isFleet(c.seller) ? 1 : 0);
    this.sql.exec('DELETE FROM latest WHERE id <= (SELECT MAX(id) FROM latest) - 40');
    const from = this.directFrom(), payer = from !== null && this.hour() >= from ? this.payerOf(c.bid) : null;
    if (payer) this.sql.exec('INSERT INTO tabs (payer, seller, used) VALUES (?, ?, ?) ON CONFLICT (payer, seller) DO UPDATE SET used = used + excluded.used', payer, c.seller, amount);
    return { amount, fee };
  }

  /** Drops claims whose lease ran out, and closes bids past their deadline or budget. */
  expire() {
    this.sql.exec('DELETE FROM open_claims WHERE expires < ?', this.now());
    this.sql.exec(`UPDATE bids SET state = 'expired' WHERE state = 'open' AND deadline IS NOT NULL AND deadline < ?`, this.now());
    this.sql.exec(`UPDATE bids SET state = 'spent' WHERE state = 'open' AND spent >= budget AND ${NOT_HOUSE}`);
  }

  // ---- Receipts ----

  /** When the oldest unreceipted hour can be closed (its last leases can no longer settle), or null. */
  nextClose(): number | null {
    const h = this.sql.exec<{ h: number | null }>('SELECT MIN(hour) AS h FROM sales WHERE body IS NULL')[0]!.h;
    return h === null ? null : (h + 3600 + CLAIM_SECONDS) * 1000;
  }

  /** Turns closed hours' sales into receipts (unsigned until sign()). */
  closeHours(): Receipt[] {
    const before = this.now() / 1000 - 3600 - CLAIM_SECONDS;
    const rows = this.sql.exec<{ hour: number; bid: string; seller: string; work: number; amount: number; fee: number; owner: string; market: string }>(
      `SELECT s.hour, s.bid, s.seller, s.work, s.amount, s.fee, b.owner, b.market FROM sales s JOIN bids b ON b.id = s.bid
        WHERE s.body IS NULL AND s.hour <= ? ORDER BY s.hour, s.bid, s.seller`, before);
    return rows.map(r => {
      const receipt: Receipt = { v: 2, hour: r.hour, market: r.market, bid: r.bid, buyer: r.owner, seller: `site:${r.seller}`, work: r.work, amount: r.amount, fee: r.fee };
      this.sql.exec('UPDATE sales SET body = ? WHERE hour = ? AND bid = ? AND seller = ?', JSON.stringify(receipt), r.hour, r.bid, r.seller);
      return receipt;
    });
  }
  unsigned(limit = 200): Receipt[] {
    return this.sql.exec<{ body: string }>('SELECT body FROM sales WHERE body IS NOT NULL AND sig IS NULL ORDER BY hour LIMIT ?', limit).map(r => JSON.parse(r.body) as Receipt);
  }
  sign(r: Receipt, sig: string) { this.sql.exec('UPDATE sales SET sig = ? WHERE hour = ? AND bid = ? AND seller = ?', sig, r.hour, r.bid, r.seller.replace(/^site:/, '')); }
  receipts(filter: { bid?: string; seller?: string }, limit = 500): Array<{ receipt: Receipt; signature: string | null }> {
    const rows = this.sql.exec<{ body: string; sig: string | null }>(
      `SELECT body, sig FROM sales WHERE body IS NOT NULL AND ${filter.bid ? 'bid' : 'seller'} = ? ORDER BY hour DESC LIMIT ?`, filter.bid ?? filter.seller ?? '', limit);
    return rows.map(r => ({ receipt: JSON.parse(r.body) as Receipt, signature: r.sig }));
  }

  /** Written receipts from `hour` on, oldest first (for billing). */
  receiptsFrom(hour: number, limit = 1000): Receipt[] {
    return this.sql.exec<{ body: string }>('SELECT body FROM sales WHERE body IS NOT NULL AND hour >= ? ORDER BY hour, bid, seller LIMIT ?', hour, limit).map(r => JSON.parse(r.body) as Receipt);
  }

  /** Cancels every open bid placed by these owners (e.g. "buyer:<id>", "site:<id>"), when their payment failed. */
  cancelOwners(owners: string[]): number {
    let n = 0;
    for (const o of owners) for (const b of this.sql.exec<{ id: string }>(`SELECT id FROM bids WHERE owner = ? AND state = 'open'`, o)) { if (this.cancelBid(b.id)) n++; }
    return n;
  }

  /**
   * A seller's sales: today (UTC), the last 7 days and all time, work in millicredits and money in
   * nano-dollars, and the part whose hourly receipt isn't written yet (the current hour, about an hour late).
   */
  sellerTotals(seller: string) {
    const now = this.now() / 1000, day = Math.floor(now / 86400) * 86400, week = this.hour() - 7 * 86400 + 3600;
    const zero = () => ({ work: 0, amount: 0, fee: 0 });
    const out = { today: zero(), week: zero(), all: zero(), pending: zero() };
    const rows = this.sql.exec<{ hour: number; work: number; amount: number; fee: number; pending: number }>(
      'SELECT hour, work, amount, fee, body IS NULL AS pending FROM sales WHERE seller = ?', seller);
    for (const r of rows) {
      const into = [out.all, ...(r.hour >= day ? [out.today] : []), ...(r.hour >= week ? [out.week] : []), ...(r.pending ? [out.pending] : [])];
      for (const t of into) { t.work += r.work; t.amount += r.amount; t.fee += r.fee; }
    }
    return out;
  }

  /**
   * The last price (µUSD per reference hour): the last completed lease,
   * else the average price of the latest hour with sales, or null.
   */
  lastPrice(): number | null {
    return this.fills()[0]?.price ?? this.trades(1)[0]?.price ?? null;
  }

  /** The last completed leases, newest first (the table keeps 40). */
  fills(): Fill[] {
    return this.sql.exec<{ at: number; market: string; work: number; amount: number; price: number; own: number; computer: number }>(
      'SELECT at, market, work, amount, price, own, computer FROM latest ORDER BY id DESC LIMIT 40').map(({ own, computer, ...f }) => ({ ...f, own: !!own, by: computer ? 'computer' : 'site' }));
  }

  private historyCache = new Map<Range, { until: number; view: History }>();
  /**
   * Accepted work per period over all markets, oldest first (a period without sales has no point). Sales are added up
   * once into parts of six hours when those are over, so a long range does not read every sale again.
   */
  history(range: Range): History {
    const hit = this.historyCache.get(range);
    if (hit && hit.until > this.now()) return hit.view;
    interface Row { at: number; market: string; computer: number; work: number; amount: number }
    const sums = (size: number, where: string) => `SELECT s.hour - s.hour % ${size} AS at, b.market AS market, s.seller LIKE 'fleet-%' AS computer, SUM(s.work) AS work, SUM(s.amount) AS amount
      FROM sales s JOIN bids b ON b.id = s.bid WHERE ${where} GROUP BY 1, 2, 3`;
    const hour = this.hour(), part = hour - hour % PART;
    const done = Number(this.sql.exec<{ value: string }>(`SELECT value FROM settings WHERE key = 'parts_to'`)[0]?.value ?? 0);
    if (done < part) {
      this.sql.exec(`INSERT INTO parts (at, market, computer, work, amount) ${sums(PART, 's.hour >= ? AND s.hour < ?')}`, done, part);
      this.sql.exec(`INSERT INTO settings (key, value) VALUES ('parts_to', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, String(part));
    }
    let { back, step, keep }: { back: number; step: number; keep: number } = RANGES[range];
    const first = this.sql.exec<{ at: number | null }>('SELECT MIN(at) AS at FROM parts')[0]?.at ?? hour;
    if (range === 'all') { // longer periods as the history grows, and at least a week of them
      const days = (hour - first) / 86_400;
      step *= days > 730 ? 30 : days > 90 ? 7 : 1;
      back = Math.max(7 * step, hour - hour % step + step - (first - first % step));
    }
    const from = hour - hour % step + step - back;
    const rows = range === '1d' ? this.sql.exec<Row>(sums(3600, 's.hour >= ?'), from)
      : [...this.sql.exec<Row>('SELECT at, market, computer, work, amount FROM parts WHERE at >= ?', from), ...this.sql.exec<Row>(sums(PART, 's.hour >= ?'), part)];
    const by = new Map<number, HistoryPoint>();
    for (const r of rows) {
      if (r.work <= 0) continue;
      const at = r.at - r.at % step, task = r.market.split('@')[0]!;
      const p = by.get(at) ?? { at, work: 0, amount: 0, price: 0, lo: 0, hi: 0, tasks: {}, computers: 0 };
      p.work += r.work; p.amount += r.amount; p.tasks[task] = (p.tasks[task] ?? 0) + r.work;
      if (r.computer) p.computers += r.work;
      by.set(at, p);
    }
    const ranges = new Map(this.sql.exec<{ at: number; lo: number; hi: number }>(`SELECT hour - hour % ${step} AS at, MIN(lo) AS lo, MAX(hi) AS hi FROM price_range WHERE hour >= ? GROUP BY 1`, from).map(r => [r.at, r]));
    const points = [...by.values()].sort((a, b) => a.at - b.at).map(p => {
      const price = Math.round(p.amount * HOUR_MILLI / (p.work * 1000)), r = ranges.get(p.at);
      return { ...p, price, lo: Math.min(price, r?.lo ?? price), hi: Math.max(price, r?.hi ?? price) };
    });
    // Candles: the 15-minute ones grouped by the chart's period (first open, last close).
    const cstep = range === '1d' ? 2 * CANDLE_SECONDS : step, candles: Candle[] = [];
    for (const r of this.sql.exec<Candle>('SELECT at, open, high, low, close, work FROM candles WHERE at >= ? ORDER BY at', from)) {
      const at = r.at - r.at % cstep, c = candles.at(-1);
      if (c && c.at === at) { c.high = Math.max(c.high, r.high); c.low = Math.min(c.low, r.low); c.close = r.close; c.work += r.work; }
      else candles.push({ ...r, at });
    }
    const before = this.sql.exec<{ close: number }>('SELECT close FROM candles WHERE at < ? ORDER BY at DESC LIMIT 1', from)[0]?.close ?? null;
    const view = { from, step, points, candles: { step: cstep, points: candles, before } };
    this.historyCache.set(range, { until: this.now() + keep, view });
    return view;
  }

  /** Recent trades, newest hour first: one row per hour and market (no identities). */
  trades(limit = 24): Trade[] {
    return this.sql.exec<{ hour: number; market: string; work: number; amount: number }>(
      `SELECT s.hour, b.market, SUM(s.work) AS work, SUM(s.amount) AS amount FROM sales s JOIN bids b ON b.id = s.bid
        GROUP BY s.hour, b.market ORDER BY s.hour DESC LIMIT ?`, limit)
      .filter(t => t.work > 0)
      .map(t => ({ ...t, price: Math.round(t.amount * HOUR_MILLI / (t.work * 1000)) }));
  }

  // ---- Public views ----

  /** Order book depth by price level (no identities) and the last auctions. Storage is read at most every 30 s. */
  book() {
    if (!this.bookCache || this.now() - this.bookCache.at > 30_000) this.bookCache = { at: this.now(), value: this.readBook() };
    const v = this.bookCache.value;
    // last: the last completed lease, else the latest hour of real sales (the book is read at most every 30 s).
    const { sellers, ...shown } = v, fills = this.fills();
    return { ...shown, places: sellers.filter(s => s.site in OWN_PAGES), recent: this.recent.map(r => ({ ...r, price: r.volume > 0 ? r.price : null })), fills, last: fills[0]?.price ?? v.lastTrade };
  }
  private readBook() {
    // house: how many of a level's orders are the platform's standing bids (shown as such).
    const byLevel = new Map<string, { market: string; price: number; n: number; house: number; want: number }>();
    for (const b of this.openBids()) {
      const price = this.livePrice(b), key = `${b.market} ${price}`;
      const l = byLevel.get(key) ?? { market: b.market, price, n: 0, house: 0, want: 0 };
      l.n++; if (this.isHouse(b.id)) l.house++;
      l.want += this.wanted.get(b.id) ?? 0;
      byLevel.set(key, l);
    }
    const bidLevels = [...byLevel.values()].sort((x, y) => y.price - x.price);
    // Asks at the price each seller asks now (automatic prices follow the market); auto: how many of a level's sellers.
    const levels = new Map<number, { price: number; n: number; supply: number; auto: number }>(), open = this.bestBids();
    const sellers = this.sql.exec<SellerRow>('SELECT site, reserve, auto, max, cur FROM sellers').map(s => ({ site: s.site, reserve: this.askOf(s, open), min: s.reserve, auto: s.auto === 1 })); // reserve: the ask now
    for (const s of sellers) {
      const l = levels.get(s.reserve) ?? { price: s.reserve, n: 0, supply: 0, auto: 0 };
      l.n++; l.supply += Math.round(this.forecast.get(s.site) ?? 0); if (s.auto) l.auto++;
      levels.set(s.reserve, l);
    }
    const totals = this.sql.exec<{ work: number | null; amount: number | null }>('SELECT SUM(work) AS work, SUM(amount) AS amount FROM sales WHERE hour >= ?', this.hour() - 23 * 3600)[0]!;
    const trades = this.trades(168); // a week of hours: the market page charts the price
    return { bids: bidLevels, sellers: sellers.sort((a, b) => a.reserve - b.reserve), asks: [...levels.values()].sort((x, y) => x.price - y.price), day: { work: totals.work ?? 0, amount: totals.amount ?? 0 }, trades, lastTrade: trades[0]?.price ?? null };
  }

  /** Totals for checks: what buyers paid, the platform kept, and what the receipts say. */
  totals() {
    const s = this.sql.exec<{ work: number | null; amount: number | null; fee: number | null }>('SELECT SUM(work) AS work, SUM(amount) AS amount, SUM(fee) AS fee FROM sales')[0]!;
    const spent = this.sql.exec<{ s: number | null }>('SELECT SUM(spent) AS s FROM bids')[0]!.s ?? 0;
    const receipts = this.sql.exec<{ body: string }>('SELECT body FROM sales WHERE body IS NOT NULL').map(r => JSON.parse(r.body) as Receipt);
    return {
      work: s.work ?? 0, amount: s.amount ?? 0, fee: s.fee ?? 0, spent,
      receipted: { amount: receipts.reduce((a, r) => a + r.amount, 0), fee: receipts.reduce((a, r) => a + r.fee, 0), count: receipts.length }
    };
  }
}
