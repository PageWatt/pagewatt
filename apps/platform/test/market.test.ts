import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { amountNano, AUCTION_SECONDS, MARKET_FEE, signReceipt, verifyReceipt } from '@pagewatt/spec';
import { Market, MAX_CLAIM } from '../src/market.ts';
import type { Sql } from '../src/queue.ts';

function memorySql(): Sql {
  const db = new DatabaseSync(':memory:');
  const prepared = new Map<string, ReturnType<typeof db.prepare>>();
  return { exec(q, ...p) { let st = prepared.get(q); if (!st) prepared.set(q, st = db.prepare(q)); return (/^\s*SELECT/i.test(q) ? st.all(...p) : (st.run(...p), [])) as any[]; } };
}

/** Seeded random numbers, so a failing run can be replayed. */
function rng(seed: number) { return () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; }; }

describe('market', () => {
  it('pays a seller for accepted work at the clearing price, and never more than the claim', () => {
    let t = 1_800_000_000_000;
    const m = new Market(memorySql(), () => t);
    m.setSeller('tales', 40_000); // $0.04 per reference hour
    const bid = m.placeBid({ owner: 'buyer:a', site: 'buyer-a', job: 'j1', market: 'feature-extraction@x', price: 100_000, budget: 1e9 });
    for (let i = 0; i < 5; i++) m.observe('tales');
    t += AUCTION_SECONDS * 1000;
    expect(m.auctionDue()).toBe(true);
    const c = m.auction(new Map([[bid, 10_000_000]]), 'tales')!;
    expect(m.auctionDue()).toBe(false); // once per interval
    expect(c.price).toBe(70_000); // between the reserve and the bid
    const claim = m.claim('tales')!;
    expect(claim).toMatchObject({ bid, site: 'buyer-a', job: 'j1' });
    m.confirm(claim.id, 'lease-1', 4000);
    expect(m.settle('lease-1', 9999)).toEqual({ amount: amountNano(4000, 70_000), fee: Math.round(amountNano(4000, 70_000) * MARKET_FEE) });
    expect(m.settle('lease-1', 4000)).toBeNull(); // once only
    expect(m.claim('nobody')).toBeNull();
    expect(m.setFee(0.3)).toBe(false);
    expect(m.setFee(0.02)).toBe(true);
    expect(m.fee()).toBe(0.02);
  });

  it('stays idle with no bids, and keeps only one sales row per hour, bid and seller', () => {
    let t = 1_800_000_000_000;
    const m = new Market(memorySql(), () => t);
    m.setSeller('tales', 40_000);
    expect(m.auctionDue()).toBe(false); // no bids: nothing to run
    const bid = m.placeBid({ owner: 'buyer:a', site: 'buyer-a', job: 'j1', market: 'm', price: 100_000, budget: 1e12 });
    for (let k = 0; k < 30; k++) {
      t += AUCTION_SECONDS * 1000;
      m.observe('tales');
      if (m.auctionDue()) m.auction(new Map([[bid, 1e9]]), 'tales');
      const c = m.claim('tales')!;
      m.confirm(c.id, `L${k}`, 3000);
      m.settle(`L${k}`, 3000);
    }
    expect(m.nextClose()).not.toBeNull();
    t += 2 * 3600e3;
    const receipts = m.closeHours();
    expect(receipts.length).toBeLessThanOrEqual(2); // 300 s of trading span at most two hours
    expect(receipts.reduce((a, r) => a + r.work, 0)).toBe(90_000);
    expect(m.nextClose()).toBeNull();
  });

  // The M5 gate runs 24 simulated hours (about 90 s): PAGEWATT_GATE=1 npx vitest run apps/platform/test/market.test.ts
  // Every other run simulates 1 hour with the same checks.
  const gate = !!process.env.PAGEWATT_GATE, hours = gate ? 24 : 1;
  it(`gate: 3 buyers and 20 sellers for ${hours} h clear correctly, stay within budgets, and receipts verify and add up`, async () => {
    const random = rng(42);
    let t = 1_800_000_000_000;
    const m = new Market(memorySql(), () => t);
    const sellers = Array.from({ length: 20 }, (_, i) => ({ site: `site-${i}`, reserve: 10_000 + i * 6_000, traffic: 0.3 + random() * 2.5 }));
    for (const s of sellers) m.setSeller(s.site, s.reserve);
    // Three buyers: a big patient one, a mid one with a deadline, and a high bidder with a small budget.
    const buyers = [
      { owner: 'buyer:big', price: 60_000, budget: 40e9 * hours / 24, work: 4e9 * hours / 24, deadline: null },
      { owner: 'buyer:mid', price: 90_000, budget: 20e9 * hours / 24, work: 3e8 * hours / 24, deadline: t + 18 * 3600e3 * hours / 24 },
      { owner: 'buyer:rush', price: 150_000, budget: 2e9 * hours / 24, work: 1e9 * hours / 24, deadline: null }
    ].map(b => ({ ...b, id: m.placeBid({ owner: b.owner, site: `site-of-${b.owner}`, job: `job-${b.owner}`, market: 'feature-extraction@x', price: b.price, budget: b.budget, deadline: b.deadline }), left: b.work }));
    const pending: Array<{ lease: string; bid: string; work: number; at: number }> = [];
    let leaseNo = 0, traded = 0, intervals = 0, auctions = 0;
    const maxPrice = Math.max(...buyers.map(b => b.price));

    for (let k = 0; k < hours * 360; k++) {
      t += AUCTION_SECONDS * 1000;
      intervals++;
      // Idle visitors of each seller ask for work during the interval; the first request runs the auction.
      for (const s of sellers) {
        const requests = Math.floor(s.traffic + random());
        for (let r = 0; r < requests; r++) {
          m.observe(s.site);
          if (m.auctionDue()) {
            const c = m.auction(new Map(buyers.map(b => [b.id, Math.max(0, b.left)])), s.site)!;
            auctions++;
            if (c.price !== null) {
              traded++;
              for (const [id] of c.bids) expect(buyers.find(b => b.id === id)!.price).toBeGreaterThanOrEqual(c.price);
              for (const [id] of c.asks) expect(sellers.find(x => x.site === id)!.reserve).toBeLessThanOrEqual(c.price);
              const sum = (x: Map<string, number>) => [...x.values()].reduce((a, v) => a + v, 0);
              expect(sum(c.bids)).toBe(c.volume);
              expect(sum(c.asks)).toBe(c.volume);
            }
          }
          const claim = m.claim(s.site);
          if (!claim) continue;
          if (random() < 0.05) { m.confirm(claim.id, null, 0); continue; } // the lease found no fitting task
          const lease = `L${++leaseNo}`, cost = Math.max(1, Math.floor(claim.limit * (0.4 + random() * 0.6)));
          m.confirm(claim.id, lease, cost);
          // Most leases come back within seconds; some late, some partly done, some never (tab closed).
          const fate = random();
          if (fate < 0.9) pending.push({ lease, bid: claim.bid, work: fate < 0.8 ? cost : Math.floor(cost / 2), at: t + Math.floor(random() * 120_000) });
        }
      }
      for (let i = pending.length - 1; i >= 0; i--) {
        if (pending[i]!.at > t) continue;
        const p = pending.splice(i, 1)[0]!;
        const got = m.settle(p.lease, p.work);
        if (got && got.amount > 0) buyers.find(b => b.id === p.bid)!.left -= p.work;
      }
    }
    // Let every lease settle or expire, then close every hour.
    t += 600_000;
    for (const p of pending) m.settle(p.lease, p.work);
    if (m.auctionDue()) m.auction(new Map(buyers.map(b => [b.id, Math.max(0, b.left)])));
    t += 2 * 3600e3;
    m.closeHours();
    expect(m.nextClose()).toBeNull();

    expect(intervals).toBe(hours * 360);
    expect(auctions).toBeLessThanOrEqual(intervals); // at most one auction per interval
    expect(traded).toBeGreaterThan(auctions * 0.9); // and nearly every one trades
    for (const b of buyers) {
      const row = m.bid(b.id)!;
      expect(row.spent).toBeLessThanOrEqual(row.budget);
    }
    const rush = m.bid(buyers[2]!.id)!;
    expect(rush.budget - rush.spent).toBeLessThan(amountNano(MAX_CLAIM, rush.price)); // the small budget ran out (to within one claim)
    expect(m.bid(buyers[1]!.id)!.state).not.toBe('open'); // past its deadline or done

    const totals = m.totals();
    expect(totals.amount).toBe(totals.spent); // what buyers were charged = what fills record
    expect(totals.receipted).toMatchObject({ amount: totals.amount, fee: totals.fee });
    expect(totals.fee).toBeGreaterThan(0);

    // Every receipt is signed and verifies; a changed one doesn't.
    const keys = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair;
    const pub = await crypto.subtle.exportKey('jwk', keys.publicKey) as JsonWebKey;
    for (let batch; (batch = m.unsigned()).length;) for (const r of batch) m.sign(r, await signReceipt(r, keys.privateKey));
    const all = sellers.flatMap(s => m.receipts({ seller: s.site }, 1e6));
    expect(all.length).toBe(totals.receipted.count);
    let checked = 0;
    for (const { receipt, signature } of all) {
      expect(receipt.amount).toBeLessThanOrEqual(amountNano(receipt.work, maxPrice));
      if (checked++ < 300) expect(await verifyReceipt(receipt, signature!, pub)).toBe(true);
    }
    expect(await verifyReceipt({ ...all[0]!.receipt, work: all[0]!.receipt.work + 1 }, all[0]!.signature!, pub)).toBe(false);
    console.log(`gate: ${traded}/${auctions} auctions traded, ${(totals.work / 3.6e6).toFixed(1)} reference hours, buyers paid $${(totals.amount / 1e9).toFixed(2)}, fees $${(totals.fee / 1e9).toFixed(2)}, ${all.length} receipts`);
  }, 300_000);
});
