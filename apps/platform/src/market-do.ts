// The live market's Durable Object: one for the whole platform (SPEC §7). Every call runs here one
// at a time, so allocations are never handed out twice. While bids are open, an alarm runs the
// auction every AUCTION_SECONDS, closes intervals whose leases can no longer settle, and signs
// their receipts with the platform's Ed25519 key.

import { DurableObject } from 'cloudflare:workers';
import { AUCTION_SECONDS, signReceipt, type JobSpec, type Receipt } from '@pagewatt/spec';
import type { Env } from './http.ts';
import { Market, type BidRow, type NewBid } from './market.ts';

/** What a bid's job runs, kept with the bid for consent banners and market pages. */
export interface BidInfo { runtime: JobSpec['runtime']; task: string; preset?: JobSpec['preset']; model: { id: string; sha256: string; dtype: JobSpec['model']['dtype']; bytes: JobSpec['model']['bytes'] } }
export interface OpenBid { bid: string; site: string; job: string; market: string; info: BidInfo | null }

export class MarketDO extends DurableObject<Env> {
  private market: Market;
  private key: Promise<CryptoKey | null> | null = null;
  /** Each bid's remaining work, refreshed at most every 5 minutes (it costs a read of up to 100 of the job's tasks). */
  private remaining = new Map<string, { milli: number; at: number }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    this.market = new Market({ exec: (q, ...p) => sql.exec(q, ...p).toArray() as any[] });
  }

  async placeBid(b: NewBid) { const id = this.market.placeBid(b); await this.wake(); return id; }
  cancelBid(id: string) { return this.market.cancelBid(id); }
  bid(id: string): (Omit<BidRow, 'info'> & { info: BidInfo | null; receipts: Array<{ receipt: Receipt; signature: string | null }> }) | null {
    const b = this.market.bid(id);
    return b ? { ...b, info: b.info ? JSON.parse(b.info) as BidInfo : null, receipts: this.market.receipts({ bid: id }, 200) } : null;
  }
  setSeller(site: string, reserve: number | null) { this.market.setSeller(site, reserve); }
  seller(site: string) { return this.market.seller(site) ?? null; }
  sellerReceipts(site: string) { return this.market.receipts({ seller: site }, 200); }
  book() { return this.market.book(); }

  /** Open bids' jobs, for consent banners: which models a selling site's visitors may run. */
  openWork(): OpenBid[] {
    return this.market.openBids().map(b => ({ bid: b.id, site: b.site, job: b.job, market: b.market, info: b.info ? JSON.parse(b.info) as BidInfo : null }));
  }

  /** An idle visitor of a selling site asks for work: counts it as supply, and hands out a claim if the site won some. */
  claim(seller: string, skip: string[] = []) {
    if (!skip.length) this.market.observe(seller); // once per visitor request, not per retry
    return this.market.claim(seller, skip);
  }
  confirm(claim: string, lease: string | null, cost: number) { this.market.confirm(claim, lease, cost); }
  settle(lease: string, work: number) { return this.market.settle(lease, work); }

  override async alarm() {
    const open = this.market.openBids();
    const remaining = new Map<string, number>();
    for (const b of open) {
      const hit = this.remaining.get(b.id);
      if (hit && Date.now() - hit.at < 300_000) { remaining.set(b.id, hit.milli); continue; }
      let milli = 0;
      try { milli = await this.env.SITES.get(this.env.SITES.idFromName(b.site)).remainingMilli(b.job); } catch { /* counted as none */ }
      this.remaining.set(b.id, { milli, at: Date.now() });
      remaining.set(b.id, milli);
    }
    // No open bids: no auction (and no new interval to close), so the alarm winds down.
    if (open.length) this.market.auction(remaining);
    else this.market.expire();
    this.market.closeIntervals();
    await this.signReceipts();
    await this.wake();
  }

  /** Keeps the auction running while there are open bids or receipts to write. */
  private async wake() {
    const busy = this.market.openBids().length > 0 || this.market.unsigned(1).length > 0 || this.market.hasOpenIntervals();
    if (!busy || (await this.ctx.storage.getAlarm()) !== null) return;
    const next = (Math.floor(Date.now() / 1000 / AUCTION_SECONDS) + 1) * AUCTION_SECONDS * 1000;
    await this.ctx.storage.setAlarm(next);
  }

  private async signReceipts() {
    const key = await this.signingKey();
    if (!key) return;
    for (let i = 0, batch; i < 10 && (batch = this.market.unsigned()).length; i++)
      for (const r of batch) this.market.sign(r, await signReceipt(r, key));
  }

  private signingKey(): Promise<CryptoKey | null> {
    if (!this.env.RECEIPT_KEY) return Promise.resolve(null);
    this.key ??= crypto.subtle.importKey('jwk', JSON.parse(this.env.RECEIPT_KEY) as JsonWebKey, { name: 'Ed25519' }, false, ['sign']).catch(() => null);
    return this.key;
  }
}
