// The live market's Durable Object: one for the whole platform (SPEC §7). Every call runs here one
// at a time, so allocations are never handed out twice. Nothing runs on a timer while the market is
// quiet: the auction runs when a selling site's visitor asks for work while bids are open (at most
// once per interval), and the only alarm is one per hour with sales, to sign that hour's receipts.

import { DurableObject } from 'cloudflare:workers';
import { signReceipt, type JobSpec, type Receipt } from '@pagewatt/spec';
import type { Env } from './http.ts';
import { Market, type Range, type BidRow, type Claim, type NewBid } from './market.ts';
import { marketAdmin, marketDay, marketPaused, setMarketPaused } from './admin-market.ts';
import type { Sql } from './queue.ts';
import { refreshSpeeds } from './models.ts';

/** What a bid's job runs, kept with the bid for consent banners and market pages. */
export interface BidInfo { runtime: JobSpec['runtime']; task: string; preset?: JobSpec['preset']; model: { id: string; sha256: string; dtype: JobSpec['model']['dtype']; bytes: JobSpec['model']['bytes'] };
  /** The job takes computers only (no phones or tablets). */ devices?: 'computers' }
export interface OpenBid { bid: string; site: string; job: string; market: string; info: BidInfo | null }

export class MarketDO extends DurableObject<Env> {
  private market: Market;
  private key: Promise<CryptoKey | null> | null = null;
  /** Each bid's remaining work, refreshed at most every 5 minutes (it costs a read of up to 100 of the job's tasks). */
  private remaining = new Map<string, { milli: number; at: number }>();
  private alarmAt: number | null = null;
  private sql: Sql;
  /** Admin pause (SPEC §9.5): no auctions, no claims. Kept in memory after the first read. */
  private paused: boolean;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    this.sql = { exec: (q, ...p) => sql.exec(q, ...p).toArray() as any[] };
    this.market = new Market(this.sql, Date.now, env.SETTLEMENT === 'direct');
    this.paused = marketPaused(this.sql);
  }

  // ---- Admin console ----
  isPaused() { return this.paused; }
  setPaused(paused: boolean) { setMarketPaused(this.sql, paused); this.paused = paused; }
  admin() { return { ...marketAdmin(this.sql, Date.now()), sellers: this.market.sellersView(), paused: this.paused, fee: this.market.fee(), book: this.market.book() }; }
  day(day: string) { return marketDay(this.sql, day); }

  placeBid(b: NewBid) { return this.market.placeBid(b); }
  cancelBid(id: string) { return this.market.cancelBid(id); }
  bid(id: string): (Omit<BidRow, 'info'> & { info: BidInfo | null; now: number; receipts: Array<{ receipt: Receipt; signature: string | null }> }) | null {
    const b = this.market.bid(id);
    return b ? { ...b, now: this.market.livePrice(b), info: b.info ? JSON.parse(b.info) as BidInfo : null, receipts: this.market.receipts({ bid: id }, 200) } : null;
  }
  setSeller(site: string, reserve: number | null, auto?: boolean, max?: number | null) { this.market.setSeller(site, reserve, auto, max); }
  seller(site: string) { return this.market.seller(site) ?? null; }
  sellerReceipts(site: string) { return this.market.receipts({ seller: site }, 200); }
  receiptsFrom(hour: number, limit = 1000) { return this.market.receiptsFrom(hour, limit); }
  cancelOwners(owners: string[]) { return this.market.cancelOwners(owners); }
  /** A site's market page in the dashboard, in one call: reserve, earnings, receipts, its own bids. */
  siteMarket(site: string) {
    return {
      reserve: this.market.seller(site)?.reserve ?? null, auto: this.market.seller(site)?.auto ?? false, max: this.market.seller(site)?.max ?? null, ask: this.market.seller(site)?.ask ?? null, fee: this.market.fee(), last: this.market.lastPrice(),
      totals: this.market.sellerTotals(site), receipts: this.market.receipts({ seller: site }, 100),
      bids: this.market.bidsOf(`site:${site}`, 50).map(b => ({ ...b, info: b.info ? JSON.parse(b.info) as BidInfo : null })),
      work: this.openWork()
    };
  }
  // ---- House bids (admin console): the platform owner's standing bids ----
  placeHouseBid(b: Omit<NewBid, 'budget' | 'deadline'>, daily: number, template: string) { return this.market.placeHouseBid(b, daily, template); }
  houseBids() { return this.market.houseBids().map(({ info, ...b }) => ({ ...b, now: this.market.livePrice({ ...b, info }), info: info ? JSON.parse(info) as BidInfo : null })); }
  isHouse(bid: string) { return this.market.isHouse(bid); }

  placeOwnBid(b: NewBid, maxOpen: number) { return this.market.placeOwnBid(b, maxOpen); }
  cancelOwnBid(owner: string, job: string) { return this.market.cancelOwnBid(owner, job); }
  // ---- Direct payments (direct.ts) ----
  directFrom() { return this.market.directFrom(); }
  directInfo() { return { from: this.market.directFrom(), sellers: this.market.sellerSites(), unknown: this.market.unknownPayers() }; }
  /** What the account database knows: who pays a bid, each selling site's organization and limit, totals paid. */
  directSync(s: { own?: string[]; payers?: Array<[bid: string, payer: string]>; terms?: Array<[site: string, org: string | null, limit: number]>; paid?: Array<[payer: string, seller: string, nano: number]> }) {
    for (const o of s.own ?? []) this.market.setOwnPayer(o);
    for (const [bid, payer] of s.payers ?? []) this.market.setPayer(bid, payer);
    for (const [site, org, limit] of s.terms ?? []) this.market.setSellerTerms(site, org, limit);
    for (const [payer, seller, nano] of s.paid ?? []) this.market.setPaid(payer, seller, nano);
  }
  tab(payer: string, seller: string) { return this.market.tab(payer, seller); }

  book() { return { ...this.market.book(), fee: this.market.fee() }; }
  history(range: Range) { return this.market.history(range); }
  fee() { return this.market.fee(); }
  setFee(fee: number) { return this.market.setFee(fee); }

  /** Open bids' jobs, for consent banners: which models a selling site's visitors may run. */
  openWork(): OpenBid[] {
    return this.market.openBids().map(b => ({ bid: b.id, site: b.site, job: b.job, market: b.market, info: b.info ? JSON.parse(b.info) as BidInfo : null }));
  }

  /**
   * An idle visitor of a selling site asks for work: counts it as supply, runs this interval's
   * auction if bids are open and it hasn't run yet, and hands out a claim if the site won some.
   */
  async claim(seller: string, skip: string[] = []): Promise<Claim | null> {
    await refreshSpeeds(this.env.DB);
    if (this.paused) return null;
    if (!skip.length) {
      this.market.observe(seller); // once per visitor request, not per retry
      if (this.market.auctionDue()) this.market.auction(await this.remainingWork(), seller);
    }
    return this.market.claim(seller, skip);
  }
  confirm(claim: string, lease: string | null, cost: number) {
    const bid = this.market.confirm(claim, lease, cost);
    if (bid && !lease) this.remaining.delete(bid); // no task of that job fits: read its remaining work again next auction
  }

  async settle(lease: string, work: number) {
    const out = this.market.settle(lease, work);
    if (out && out.amount > 0) await this.scheduleClose();
    return out;
  }

  /** Signs the receipts of hours whose last leases can no longer settle. */
  override async alarm() {
    this.alarmAt = null;
    this.market.expire();
    this.market.closeHours();
    const key = await this.signingKey();
    if (key) for (let i = 0, batch; i < 10 && (batch = this.market.unsigned()).length; i++)
      for (const r of batch) this.market.sign(r, await signReceipt(r, key));
    await this.scheduleClose();
  }

  private async scheduleClose() {
    const at = this.market.nextClose();
    if (at === null || this.alarmAt === at) return;
    this.alarmAt = at;
    await this.ctx.storage.setAlarm(Math.max(at, Date.now() + 1000));
  }

  private async remainingWork(): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const b of this.market.openBids()) {
      const hit = this.remaining.get(b.id);
      if (hit && Date.now() - hit.at < 300_000) { out.set(b.id, hit.milli); continue; }
      let milli = 0;
      try {
        const q = this.env.SITES.get(this.env.SITES.idFromName(b.site));
        milli = await q.remainingMilli(b.job);
        if (milli > 0 && this.market.isHouse(b.id) && await q.closeStalledRound(b.job)) milli = 0;
        // A house bid's job is done: its next round keeps the bid on the book (Queue.repeatJob).
        if (milli <= 0 && this.market.isHouse(b.id)) {
          const next = await q.repeatJob(b.job);
          if (next) { this.market.rebind(b.id, next); milli = await q.remainingMilli(next); }
        }
      } catch { /* counted as none */ }
      this.remaining.set(b.id, { milli, at: Date.now() });
      out.set(b.id, milli);
    }
    return out;
  }

  private signingKey(): Promise<CryptoKey | null> {
    if (!this.env.RECEIPT_KEY) return Promise.resolve(null);
    this.key ??= crypto.subtle.importKey('jwk', JSON.parse(this.env.RECEIPT_KEY) as JsonWebKey, { name: 'Ed25519' }, false, ['sign']).catch(() => null);
    return this.key;
  }
}
