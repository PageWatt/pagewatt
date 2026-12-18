// House orders: the platform owner's standing bid and ask (src/house.ts, market.ts, Queue.repeatJob).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { AUCTION_SECONDS, amountNano, type JobSpec } from '@pagewatt/spec';
import { Market } from '../src/market.ts';
import { Queue, type Sql } from '../src/queue.ts';
import { houseBidCheck } from '../src/house.ts';

function memorySql(): Sql {
  const db = new DatabaseSync(':memory:');
  return { exec(q, ...p) { const st = db.prepare(q); return (/^\s*SELECT/i.test(q) ? st.all(...p) : (st.run(...p), [])) as any[]; } };
}
const example = (name: string): JobSpec => JSON.parse(readFileSync(join(import.meta.dirname, '../../../packages/spec/examples', name + '.job.json'), 'utf8'));
const DAY = 86_400_000;

/** A market with demo selling at $0.05 and a house bid on a tales job at $0.10, $1 a day. */
function setup(daily = 1e9) {
  const clock = { t: 1_800_000_000_000 - (1_800_000_000_000 % DAY) + 3_600_000 }; // 01:00 UTC
  const sql = memorySql();
  const m = new Market(sql, () => clock.t);
  m.setSeller('demo-pagewatt-com', 50_000);
  const bid = m.placeHouseBid({ owner: 'buyer:org-owner', site: 'tales-pagewatt-com', job: 'round-1', market: 'feature-extraction@x', price: 100_000 }, daily, 'template');
  /** Runs the next interval's auction for a demo reader. */
  const tick = (remaining = 1e9) => { clock.t += AUCTION_SECONDS * 1000; m.observe('demo-pagewatt-com'); return m.auction(new Map([[bid, remaining]]), 'demo-pagewatt-com'); };
  return { clock, sql, m, bid, tick };
}

describe('house bids', () => {
  it('stand on the book as standing orders and trade with another site, never with their own', () => {
    const { m, bid, tick } = setup();
    const book = m.book();
    expect(book.bids).toEqual([{ market: 'feature-extraction@x', price: 100_000, n: 1, house: 1 }]);
    expect(book.asks.map(a => a.price)).toEqual([50_000]);
    expect(m.houseBids()).toMatchObject([{ id: bid, daily: 1e9, template: 'template', budget: 1e9, state: 'open' }]);

    expect(tick()!.price).toBe(75_000);
    expect(m.claim('tales-pagewatt-com')).toBeNull(); // self-trade: the bid's own site never sells to it
    const c = m.claim('demo-pagewatt-com')!;
    expect(c).toMatchObject({ bid, site: 'tales-pagewatt-com', job: 'round-1' });
    m.confirm(c.id, 'lease-1', 3000);
    expect(m.settle('lease-1', 3000)!.amount).toBe(amountNano(3000, 75_000));
  });

  it('renew their daily budget the next day instead of closing, and do not carry over what was left', () => {
    const daily = 2e6; // $0.002 a day: about 72 reference seconds at $0.10 per hour
    const { clock, m, bid, tick } = setup(daily);
    m.setSeller('demo-pagewatt-com', 99_000);
    // Spend the whole day's budget.
    let lease = 0;
    for (let k = 0; k < 200 && m.bid(bid)!.spent < daily - amountNano(1000, 100_000); k++) {
      tick();
      const c = m.claim('demo-pagewatt-com');
      if (!c) continue;
      m.confirm(c.id, `L${++lease}`, c.limit);
      m.settle(`L${lease}`, c.limit);
    }
    expect(m.bid(bid)!.spent).toBeGreaterThan(daily - amountNano(1000, 100_000));
    tick();
    expect(m.bid(bid)!.state).toBe('open'); // a regular bid would be "spent" now
    expect(m.claim('demo-pagewatt-com')).toBeNull(); // but it buys nothing more today
    m.expire();
    expect(m.bid(bid)!.state).toBe('open');
    expect(m.book().bids).toHaveLength(1);

    clock.t += DAY;
    tick();
    const b = m.bid(bid)!;
    expect(b.budget).toBe(b.spent + daily);
    expect(m.claim('demo-pagewatt-com')).not.toBeNull();
    // A day with no spending: still one day's budget, not two.
    const before = m.bid(bid)!.budget;
    clock.t += DAY; tick();
    expect(m.bid(bid)!.budget - m.bid(bid)!.spent).toBeLessThanOrEqual(daily);
    expect(m.bid(bid)!.budget).toBeGreaterThanOrEqual(before);
  });

  it('stay open when their job has no work left (the next round comes), and move to the next round', () => {
    const { m, bid, tick } = setup();
    const other = m.placeBid({ owner: 'buyer:b', site: 'buyer-b', job: 'j', market: 'feature-extraction@x', price: 100_000, budget: 1e9 });
    // No work left: an ordinary bid is done, a house bid stays.
    tick(0);
    m.auction(new Map([[bid, 0], [other, 0]]));
    expect(m.bid(other)!.state).toBe('done');
    expect(m.bid(bid)!.state).toBe('open');
    m.rebind(bid, 'round-2');
    tick();
    expect(m.claim('demo-pagewatt-com')).toMatchObject({ bid, job: 'round-2' });
  });

  it('can be cancelled, which takes them off the book', () => {
    const { m, bid } = setup();
    expect(m.cancelBid(bid)).toBe(true);
    expect(m.bid(bid)!.state).toBe('cancelled');
    expect(m.isHouse(bid)).toBe(false);
    expect(m.houseBids()).toEqual([]);
    expect(m.book().bids).toEqual([]);
    expect(m.auctionDue()).toBe(false);
  });

  it('keep a last price after the market object restarts: the average of the latest hour of real sales', () => {
    const { clock, sql, m, bid, tick } = setup();
    expect(m.book().last).toBeNull();
    tick();
    const c = m.claim('demo-pagewatt-com')!;
    m.confirm(c.id, 'L', 3600);
    m.settle('L', 3600);
    const restarted = new Market(sql, () => clock.t);
    const book = restarted.book();
    expect(book.recent).toEqual([]); // auctions are in memory only
    expect(book.last).toBe(75_000);
    expect(book.trades).toMatchObject([{ market: 'feature-extraction@x', work: 3600, amount: amountNano(3600, 75_000), price: 75_000 }]);
    expect(book.day.work).toBe(3600);
    expect(restarted.isHouse(bid)).toBe(true);
  });
});

describe('repeated rounds of a finished job (Queue.repeatJob)', () => {
  const inputs = Array.from({ length: 5 }, (_, k) => ({ ref: `p${k}`, input: `Passage ${k} about harbors and libraries.`, title: `Page ${k}`, url: `https://tales.example/${k}` }));
  const finish = (sql: Sql, job: string) => { sql.exec(`UPDATE tasks SET state = 'done', result = '[1]' WHERE job = ?`, job); sql.exec(`UPDATE jobs SET state = 'done' WHERE id = ?`, job); };

  it('copies a finished open job into a new market-only round, and keeps only the original and the previous round', async () => {
    let t = 1_000_000;
    const sql = memorySql();
    const q = new Queue(sql, () => t++);
    const created = await q.createJob({ spec: example('embed-minilm'), inputs, knownAnswers: [{ input: 'known', expected: { webgpu: [1], wasm: [1] } }] });
    if (!('id' in created)) throw new Error(created.errors.join());
    const template = created.id;
    expect(q.repeatJob(template)).toBeNull(); // still running: nothing to repeat
    finish(sql, template);

    const r1 = q.repeatJob(template)!;
    expect(q.status(r1)).toMatchObject({ state: 'active', tasks: 5, done: 0, queued: 5 });
    expect(q.spec(r1)!.modes).toEqual(['market']);
    expect(q.remainingMilli(r1)).toBeGreaterThan(0);
    expect(q.catalog(r1).map(x => x.url)).toEqual(inputs.map(x => x.url));
    expect(sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM tasks WHERE job = ? AND kind = 'canary'`, r1)[0]!.n).toBe(1);
    expect(q.latestSearch()).toBe(template); // widgets keep the finished index while the round runs

    finish(sql, r1);
    const r2 = q.repeatJob(r1)!;
    finish(sql, r2);
    const r3 = q.repeatJob(r2)!;
    const jobs = sql.exec<{ id: string }>('SELECT id FROM jobs').map(j => j.id).sort();
    expect(jobs).toEqual([template, r2, r3].sort()); // round 1 deleted
    expect(sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM tasks WHERE job = ?`, r1)[0]!.n).toBe(0);
    expect(q.latestSearch()).toBe(r2);
  });

  it('refuses jobs that are not open', async () => {
    const sql = memorySql();
    const q = new Queue(sql);
    const created = await q.createJob({ spec: example('embed-minilm'), inputs });
    if (!('id' in created)) throw new Error(created.errors.join());
    finish(sql, created.id);
    const spec = { ...example('embed-minilm'), privacy: 'fragmented' };
    sql.exec('UPDATE jobs SET spec = ? WHERE id = ?', JSON.stringify(spec), created.id);
    expect(q.repeatJob(created.id)).toBeNull();
  });
});

describe('house bid checks', () => {
  const spec = example('embed-minilm');
  const ok = { site: 'tales-pagewatt-com', usdPerHour: 0.1, dailyUsd: 1 };
  it('accepts a running or finished open job, and says when it starts a new round', () => {
    expect(houseBidCheck(ok, spec, { state: 'done' })).toMatchObject({ price: 100_000, daily: 1e9, repeat: true });
    expect(houseBidCheck(ok, spec, { state: 'active' })).toMatchObject({ repeat: false });
  });
  it('refuses what cannot stand on the book', () => {
    expect(houseBidCheck(ok, null, null)).toMatchObject({ status: 404 });
    expect(houseBidCheck(ok, { ...spec, privacy: 'fragmented' } as JobSpec, { state: 'done' })).toMatchObject({ status: 422 });
    expect(houseBidCheck(ok, spec, { state: 'paused' })).toMatchObject({ status: 409 });
    expect(houseBidCheck({ ...ok, usdPerHour: 0 }, spec, { state: 'done' })).toMatchObject({ status: 400 });
    expect(houseBidCheck({ ...ok, dailyUsd: 50 }, spec, { state: 'done' })).toMatchObject({ status: 400 });
    expect(houseBidCheck({ ...ok, site: 'Bad Site' }, spec, { state: 'done' })).toMatchObject({ status: 400 });
  });
});
