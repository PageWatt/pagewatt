import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { AUCTION_SECONDS, hourFromPerUnit, unitSeconds, type JobSpec } from '@pagewatt/spec';
import embedJob from '../../../packages/spec/examples/embed-minilm.job.json';
import { Market } from '../src/market.ts';
import { SPEEDRUN_LIMIT_USD, speedrunBid } from '../src/sell.ts';
import type { Sql } from '../src/queue.ts';

function memorySql(): Sql {
  const db = new DatabaseSync(':memory:');
  return { exec(q, ...p) { const st = db.prepare(q); return (/^\s*SELECT/i.test(q) ? st.all(...p) : (st.run(...p), [])) as any[]; } };
}

const spec = embedJob as unknown as JobSpec;
const LIMIT = SPEEDRUN_LIMIT_USD * 1e9;

describe('speedrun bids', () => {
  it('checks the job, the price and the budget', () => {
    const ok = speedrunBid('tales', 'j1', { usdPerHour: 0.2, budgetUsd: 5 }, spec, 'active');
    expect(ok).toMatchObject({ bid: { owner: 'site:tales', site: 'tales', job: 'j1', price: 200_000, budget: 5e9, deadline: null } });
    const perUnit = speedrunBid('tales', 'j1', { usdPerUnit: 0.01, budgetUsd: 1 }, spec, 'active');
    expect('bid' in perUnit && perUnit.bid.price).toBe(hourFromPerUnit(0.01, unitSeconds(spec)!));

    expect(speedrunBid('tales', 'j1', { usdPerHour: 0.2, budgetUsd: 5 }, null, null)).toMatchObject({ status: 404 });
    expect(speedrunBid('tales', 'j1', { usdPerHour: 0.2, budgetUsd: 5 }, spec, 'paused')).toMatchObject({ status: 409 });
    expect(speedrunBid('tales', 'j1', { usdPerHour: 0.2, budgetUsd: 5 }, spec, 'cancelled')).toMatchObject({ status: 409 });
    const noSpeed = { ...spec, model: { ...spec.model, sha256: '0'.repeat(64) } };
    expect(speedrunBid('tales', 'j1', { usdPerHour: 0.2, budgetUsd: 5 }, noSpeed, 'active')).toMatchObject({ status: 422 });
    expect(speedrunBid('tales', 'j1', { usdPerHour: 0, budgetUsd: 5 }, spec, 'active')).toMatchObject({ status: 400 });
    expect(speedrunBid('tales', 'j1', { usdPerHour: 101, budgetUsd: 5 }, spec, 'active')).toMatchObject({ status: 400 });
    expect(speedrunBid('tales', 'j1', { usdPerHour: 0.2, budgetUsd: 101 }, spec, 'active')).toMatchObject({ status: 400 });
    expect(speedrunBid('tales', 'j1', { usdPerHour: 0.2, budgetUsd: 5, deadline: '2001-01-01T00:00:00Z' }, spec, 'active')).toMatchObject({ status: 400 });
  });

  it('allows one open bid per job and $100 open per site, and cancels by job', () => {
    const m = new Market(memorySql());
    const bid = (job: string, budget: number) => ({ owner: 'site:tales', site: 'tales', job, market: 'm', price: 100_000, budget: budget * 1e9 });
    const a = m.placeOwnBid(bid('j1', 60), LIMIT);
    expect('id' in a).toBe(true);
    expect(m.placeOwnBid(bid('j1', 1), LIMIT)).toMatchObject({ error: expect.stringContaining('already') });
    expect(m.placeOwnBid(bid('j2', 50), LIMIT)).toMatchObject({ error: expect.stringContaining('$100') });
    expect('id' in m.placeOwnBid(bid('j2', 40), LIMIT)).toBe(true);
    // Another site's limit is its own.
    expect('id' in m.placeOwnBid({ ...bid('j9', 100), owner: 'site:other', site: 'other' }, LIMIT)).toBe(true);
    expect(m.cancelOwnBid('site:tales', 'j1')).toBe(true);
    expect(m.cancelOwnBid('site:tales', 'j1')).toBe(false);
    expect('id' in m.placeOwnBid(bid('j1', 60), LIMIT)).toBe(true); // room again after cancelling
    expect(m.bidsOf('site:tales').map(b => b.state).sort()).toEqual(['cancelled', 'open', 'open']);
  });

  it("is never sold to the bidding site's own visitors", () => {
    let t = 1_800_000_000_000;
    const m = new Market(memorySql(), () => t);
    m.setSeller('tales', 40_000);
    m.setSeller('other', 40_000);
    const b = m.placeBid({ owner: 'site:tales', site: 'tales', job: 'j1', market: 'm', price: 100_000, budget: 1e9 });
    t += AUCTION_SECONDS * 1000;
    m.auction(new Map([[b, 1e7]]), 'tales');
    m.observe('other');
    expect(m.claim('tales')).toBeNull();
    t += AUCTION_SECONDS * 1000;
    m.observe('other');
    m.auction(new Map([[b, 1e7]]), 'other');
    expect(m.claim('other')).toMatchObject({ bid: b, site: 'tales' });
  });
});

describe('seller earnings', () => {
  it('sums sales today, over 7 days and all time, and shows what is not receipted yet', () => {
    const start = Date.UTC(2027, 0, 10, 12); // noon UTC
    let t = start;
    const m = new Market(memorySql(), () => t);
    m.setSeller('tales', 40_000);
    const b = m.placeBid({ owner: 'buyer:a', site: 'buyer--a', job: 'j1', market: 'm', price: 100_000, budget: 1e12 });
    const sell = (lease: string, work: number) => {
      t += AUCTION_SECONDS * 1000;
      m.observe('tales');
      m.auction(new Map([[b, 1e9]]), 'tales');
      const c = m.claim('tales')!;
      m.confirm(c.id, lease, work);
      return m.settle(lease, work)!;
    };
    const old = sell('L0', 3000); // 10 days ago
    t = start + 10 * 86400e3;
    const recent = sell('L1', 4000); // today
    t += 2 * 3600e3;
    m.closeHours();
    const now = sell('L2', 5000); // still the open hour: no receipt yet
    const s = m.sellerTotals('tales');
    expect(s.all).toEqual({ work: 12_000, amount: old.amount + recent.amount + now.amount, fee: old.fee + recent.fee + now.fee });
    expect(s.week.work).toBe(9000);
    expect(s.today.work).toBe(9000);
    expect(s.pending).toEqual({ work: 5000, amount: now.amount, fee: now.fee });
    expect(m.sellerTotals('nobody').all.work).toBe(0);
    expect(m.lastPrice()).toBe(70_000);
  });
});
