import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  amountNano, clear, hourFromPerUnit, perUnitFromHour, signReceipt, unitSeconds, verifyReceipt,
  type JobSpec, type Order, type Receipt
} from '../src/index.ts';

const job = (name: string): JobSpec => JSON.parse(readFileSync(join(import.meta.dirname, '..', 'examples', name + '.job.json'), 'utf8'));
const o = (id: string, price: number, qty: number): Order => ({ id, price, qty });

describe('batch auction', () => {
  it('clears at one price where the most work trades, best orders first', () => {
    const c = clear([o('b1', 900, 50), o('b2', 500, 50), o('b3', 100, 50)], [o('s1', 200, 40), o('s2', 400, 40), o('s3', 800, 40)]);
    // Demand at 400–500: 100; supply at 400–500: 80. 80 trades; price between 400 and 500.
    expect(c).toMatchObject({ price: 450, volume: 80 });
    expect([...c.bids]).toEqual([['b1', 50], ['b2', 30]]);
    expect([...c.asks]).toEqual([['s1', 40], ['s2', 40]]);
  });
  it('trades nothing when every bid is under every reserve', () => {
    expect(clear([o('b', 100, 10)], [o('s', 200, 10)])).toMatchObject({ price: null, volume: 0 });
    expect(clear([], [o('s', 1, 10)]).price).toBeNull();
  });
  it('shares the margin pro rata', () => {
    const c = clear([o('a', 500, 30), o('b', 500, 10)], [o('s', 100, 20)]);
    expect(c.volume).toBe(20);
    expect(c.bids.get('a')! + c.bids.get('b')!).toBe(20);
    expect(c.bids.get('a')).toBe(15);
  });
  it('matches brute force on random books: the price maximizes volume, nobody trades against their limit', () => {
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
    for (let k = 0; k < 500; k++) {
      const bids = Array.from({ length: 1 + rnd(6) }, (_, i) => o(`b${i}`, 1 + rnd(1000), 1 + rnd(5000)));
      const asks = Array.from({ length: 1 + rnd(25) }, (_, i) => o(`s${i}`, 1 + rnd(1000), 1 + rnd(800)));
      const c = clear(bids, asks);
      let best = 0;
      for (let p = 0; p <= 1001; p++)
        best = Math.max(best, Math.min(bids.filter(b => b.price >= p).reduce((s, b) => s + b.qty, 0), asks.filter(a => a.price <= p).reduce((s, a) => s + a.qty, 0)));
      expect(c.volume).toBe(best);
      if (!best) continue;
      const sum = (m: Map<string, number>) => [...m.values()].reduce((s, v) => s + v, 0);
      expect(sum(c.bids)).toBe(best);
      expect(sum(c.asks)).toBe(best);
      for (const [id, q] of c.bids) { const b = bids.find(x => x.id === id)!; expect(b.price).toBeGreaterThanOrEqual(c.price!); expect(q).toBeLessThanOrEqual(b.qty); }
      for (const [id, q] of c.asks) { const a = asks.find(x => x.id === id)!; expect(a.price).toBeLessThanOrEqual(c.price!); expect(q).toBeLessThanOrEqual(a.qty); }
    }
  });
});

describe('prices and units', () => {
  it('converts a reference hour to each market unit and back', () => {
    const s = unitSeconds(job('embed-minilm'))!; // 1M tokens ≈ 5.2M characters at 50,400 chars/s ≈ 103 s
    expect(s).toBeCloseTo(103.2, 0);
    expect(perUnitFromHour(hourFromPerUnit(0.01, s), s)).toBeCloseTo(0.01, 4);
    expect(unitSeconds(job('transcribe-moonshine-tiny'))).toBeCloseTo(3600 / 23, 3); // 1 hour of audio
    expect(amountNano(3_600_000, 1_000_000)).toBe(1e9); // one reference hour at $1/hour = $1
  });
});

describe('receipts', () => {
  it('verify with the public key, and fail when any field changes', async () => {
    const keys = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair;
    const pub = await crypto.subtle.exportKey('jwk', keys.publicKey) as JsonWebKey;
    const r: Receipt = { v: 2, hour: 1_797_566_400, market: 'feature-extraction@ab', bid: 'b1', buyer: 'buyer:x', seller: 'site:y', work: 12_345, amount: 171, fee: 8 };
    const sig = await signReceipt(r, keys.privateKey);
    expect(await verifyReceipt(r, sig, pub)).toBe(true);
    expect(await verifyReceipt({ ...r, amount: 172 }, sig, pub)).toBe(false);
    const flipped = sig.slice(0, 10) + (sig[10] === 'A' ? 'B' : 'A') + sig.slice(11); // one character changed, always a different signature
    expect(await verifyReceipt(r, flipped, pub)).toBe(false);
  });
});
