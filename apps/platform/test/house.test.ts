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
function setup(daily = 1e9, auto?: boolean) {
  const clock = { t: 1_800_000_000_000 - (1_800_000_000_000 % DAY) + 3_600_000 }; // 01:00 UTC
  const sql = memorySql();
  const m = new Market(sql, () => clock.t);
  m.setSeller('demo-pagewatt-com', 50_000, auto ?? false); // fixed unless a test is about automatic prices
  const bid = m.placeHouseBid({ owner: 'buyer:org-owner', site: 'tales-pagewatt-com', job: 'round-1', market: 'feature-extraction@x', price: 100_000 }, daily, 'template');
  /** Runs the next interval's auction for a demo reader. */
  const tick = (remaining = 1e9) => { clock.t += AUCTION_SECONDS * 1000; m.observe('demo-pagewatt-com'); return m.auction(new Map([[bid, remaining]]), 'demo-pagewatt-com'); };
  return { clock, sql, m, bid, tick };
}

describe('house bids', () => {
  it('stand on the book as standing orders and trade with another site, never with their own', () => {
    const { clock, sql, m, bid, tick } = setup();
    const book = m.book();
    expect(book.bids).toEqual([{ market: 'feature-extraction@x', price: 145_000, n: 1, house: 1, want: 0 }]); // base 0.10, two hours' worth waiting; want: none yet (no auction)
    expect(book.asks.map(a => a.price)).toEqual([50_000]);
    expect(m.houseBids()).toMatchObject([{ id: bid, daily: 1e9, template: 'template', budget: 1e9, state: 'open' }]);

    expect(tick()!.price).toBe(97_500);
    expect(m.claim('tales-pagewatt-com')).toBeNull(); // self-trade: the bid's own site never sells to it
    const c = m.claim('demo-pagewatt-com')!;
    expect(c).toMatchObject({ bid, site: 'tales-pagewatt-com', job: 'round-1' });
    m.confirm(c.id, 'lease-1', 3000);
    expect(m.settle('lease-1', 3000)!.amount).toBe(amountNano(3000, 97_500));
    clock.t += 31_000; // the book is read again at most every 30 s
    expect(m.book().bids[0]!.want).toBeGreaterThan(0); // the work this bid asked for at that auction
    const candle = m.history('1d').candles; // a price candle from that lease (30 minutes on the 1-day chart)
    expect(candle.step).toBe(1800);
    expect(candle.points).toEqual([{ at: expect.any(Number), open: 97_500, high: 97_500, low: 97_500, close: 97_500, work: 3000 }]);
    const again = new Market(sql, () => clock.t); // the object restarts: the last auctions are kept
    expect(again.book().recent).toEqual(m.book().recent);
    expect(again.book().bids[0]!.want).toBe(m.book().bids[0]!.want);
  });

  it('renew their daily budget the next day instead of closing, and do not carry over what was left', () => {
    const daily = 2e6; // $0.002 a day: about 72 reference seconds at $0.10 per hour
    const { clock, m, bid, tick } = setup(daily);
    m.setSeller('demo-pagewatt-com', 99_000);
    // Spend the whole day's budget, hour by hour.
    let lease = 0;
    for (let k = 0; k < 23 * 6; k++) {
      tick();
      const c = m.claim('demo-pagewatt-com');
      if (c) { m.confirm(c.id, `L${++lease}`, c.limit); m.settle(`L${lease}`, c.limit); }
      if (k % 6 === 5 && k < 22 * 6) clock.t += 3_540_000;
    }
    expect(m.bid(bid)!.spent).toBeGreaterThan(daily * 0.9);
    tick();
    expect(m.bid(bid)!.state).toBe('open'); // a regular bid would be "spent" now
    expect(m.claim('demo-pagewatt-com')).toBeNull(); // but it buys nothing more today
    m.expire();
    expect(m.bid(bid)!.state).toBe('open');
    expect(m.book().bids).toHaveLength(1);

    clock.t += DAY;
    tick();
    const b = m.bid(bid)!;
    expect(b.budget).toBeGreaterThan(b.spent); // renewed
    expect(b.budget).toBeLessThanOrEqual(b.spent + daily); // less what lapsed while no device was there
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

  it('come back every hour with a 24th of the daily budget', () => {
    const { clock, m, bid, tick } = setup(24e6); // $0.024 a day: 36 reference seconds an hour at $0.10
    m.setSeller('demo-pagewatt-com', 100_000);
    let n = 0;
    const hour = () => { // trades of the next 55 minutes
      let work = 0;
      for (let k = 0; k < 330; k++) { tick(); const c = m.claim('demo-pagewatt-com'); if (c) { m.confirm(c.id, `H${++n}`, c.limit); work += c.limit; m.settle(`H${n}`, c.limit); } }
      return work;
    };
    expect(hour()).toBeGreaterThan(45_000); // 01:00: two hours' worth since midnight
    const spent = m.bid(bid)!.spent;
    tick();
    expect(m.claim('demo-pagewatt-com')).toBeNull(); // nothing more until the next hour
    clock.t += 300_000;
    const next = hour();
    expect(next).toBeGreaterThan(25_000);
    expect(next).toBeLessThanOrEqual(36_000 + 5_000);
    expect(m.bid(bid)!.spent).toBeGreaterThan(spent);
  });

  it('offer more while work waits, and less as it is done', () => {
    const { m, bid, tick } = setup(24e6);
    const offer = () => m.livePrice(m.bid(bid)!), start = offer();
    let n = 0;
    for (let k = 0; k < 60; k++) { tick(); const c = m.claim('demo-pagewatt-com'); if (c) { m.confirm(c.id, `P${++n}`, c.limit); m.settle(`P${n}`, c.limit); } }
    expect(start).toBe(145_000);
    expect(offer()).toBeLessThan(95_000);
    const prices = m.book().fills.map(f => f.price);
    expect(new Set(prices).size).toBeGreaterThan(3); // the clearing price moved
    const h = m.history('1d').points[0]!; // and the chart has its range and average
    expect([h.lo, h.hi]).toEqual([Math.min(...prices), Math.max(...prices)]);
    expect(h.price).toBeGreaterThan(h.lo); expect(h.price).toBeLessThan(h.hi);
  });

  it('catch up on three hours at most after capacity was away', () => {
    const { clock, m, bid, tick } = setup(24e6);
    clock.t += 12 * 3_600_000;
    tick();
    const left = m.bid(bid)!.budget - m.bid(bid)!.spent;
    expect(left).toBeLessThanOrEqual(24e6 * (11 + 3) / 24); // 13:00: 10 hours left today, and 3 of those missed
    expect(left).toBeGreaterThan(24e6 * 12 / 24);
  });

  it('share the capacity: a bid whose work does not fit the device leaves it to the others', () => {
    const { clock, m, bid } = setup(24e6);
    const second = m.placeHouseBid({ owner: 'buyer:org-owner', site: 'poems-pagewatt-com', job: 'p', market: 'text@y', price: 120_000 }, 24e6);
    clock.t += 1_800_000;
    const turn = () => { clock.t += 10_000; m.observe('demo-pagewatt-com'); m.auction(new Map([[bid, 1e6], [second, 1e6]]), 'demo-pagewatt-com'); return m.claim('demo-pagewatt-com')!; };
    const c = turn();
    m.confirm(c.id, null, 0);
    expect(turn().bid).not.toBe(c.bid);
  });

  it('count as traded what devices took, and list completed leases', () => {
    const { m, tick } = setup();
    tick();
    const c = m.claim('demo-pagewatt-com')!;
    expect(m.book().recent[0]).toMatchObject({ volume: 0, price: null });
    m.confirm(c.id, 'L', 2000);
    expect(m.book().recent[0]).toMatchObject({ volume: 2000, price: 97_500 });
    expect(m.book().fills).toEqual([]);
    m.settle('L', 2000);
    expect(m.book().fills).toMatchObject([{ work: 2000, price: 97_500, own: true, by: 'site' }]);
  });

  it('give a history per period for each range of the charts, by task and by kind of device', () => {
    const { clock, sql, m, bid } = setup();
    const b2 = m.placeBid({ owner: 'buyer:b', site: 'buyer-b', job: 'j', market: 'text-generation@y#prompt', price: 100_000, budget: 1e9 });
    const now = Math.floor(clock.t / 3_600_000) * 3600;
    const sale = (hoursAgo: number, id: string, seller: string, work: number, price: number) =>
      sql.exec('INSERT INTO sales (hour, bid, seller, work, amount, fee) VALUES (?, ?, ?, ?, ?, 0)', now - hoursAgo * 3600, id, seller, work, amountNano(work, price));
    sale(0, bid, 'demo-pagewatt-com', 3000, 100_000); sale(0, b2, 'fleet-x', 1000, 200_000);
    sale(3 * 24 + 2, bid, 's', 1000, 120_000); sale(3 * 24 + 3, bid, 's', 1000, 120_000); // 23:00 and 22:00: one part, one day
    sale(20 * 24, bid, 's', 1000, 140_000);
    sale(200 * 24, bid, 's', 1000, 160_000);
    const points = (r: '1d' | '7d' | '30d' | 'all') => m.history(r).points;
    expect([points('1d'), points('7d'), points('30d'), points('all')].map(p => p.length)).toEqual([1, 2, 3, 4]);
    for (const r of ['1d', '7d', '30d', 'all'] as const) { // the period in progress is complete in every range
      const last = points(r).at(-1)!;
      expect(last).toMatchObject({ tasks: { 'text-generation': 1000 }, computers: 1000 });
      expect((last.at - m.history(r).from) % m.history(r).step).toBe(0);
      expect(points(r).reduce((s, p) => s + p.work, 0)).toBe({ '1d': 4000, '7d': 6000, '30d': 7000, all: 8000 }[r]);
    }
    expect(points('1d')[0]).toMatchObject({ work: 4000, tasks: { 'feature-extraction': 3000, 'text-generation': 1000 } });
    expect(points('1d')[0]!.price).toBeCloseTo(125_000, -2);
    expect(points('7d')[0]!.work).toBe(2000);
    // Six hours later the finished part is read from its sum, and nothing is counted twice.
    clock.t += 6 * 3_600_000;
    expect(points('7d').map(p => p.work)).toEqual([2000, 4000]);
    clock.t += 6 * 3_600_000;
    expect(points('all').reduce((s, p) => s + p.work, 0)).toBe(8000);
  });

  it('always leave work for readers, on top of the part that computers may take', () => {
    const clock = { t: 1_800_000_000_000 - (1_800_000_000_000 % DAY) + 3_600_000 }, sql = memorySql();
    const m = new Market(sql, () => clock.t, true), daily = 24e5; // an hour's part: 3.6 reference seconds at $0.10
    m.setOwnPayer('org');
    for (const s of ['demo-pagewatt-com', 'fleet-x']) { m.setSeller(s, 50_000); m.setSellerTerms(s, 'org', 0); }
    const bid = m.placeHouseBid({ owner: 'buyer:org', payer: 'org', site: 'tales-pagewatt-com', job: 'j', market: 'feature-extraction@x', price: 100_000 }, daily);
    let n = 0;
    const work = (seller: string, turns: number) => { // how many turns found work
      let got = 0;
      for (let k = 0; k < turns; k++) {
        clock.t += 10_000; m.observe(seller); m.auction(new Map([[bid, 1e9]]), seller);
        const c = m.claim(seller);
        if (!c) continue;
        got++; m.confirm(c.id, `R${++n}`, c.limit);
        expect(m.settle(`R${n}`, c.limit)!.amount).toBe(amountNano(c.limit, m.book().fills[0]!.price)); // counted in full
      }
      return got;
    };
    expect(work('fleet-x', 60)).toBeLessThan(6); // a computer does the hour's part, then waits
    expect(work('fleet-x', 5)).toBe(0);
    expect(work('demo-pagewatt-com', 100)).toBeGreaterThanOrEqual(99); // a reader always finds work
    expect(work('fleet-x', 5)).toBe(0); // and does not open more of it to computers
    clock.t = clock.t - clock.t % 3_600_000 + 3_600_000;
    expect(work('fleet-x', 20)).toBeGreaterThan(0); // the next hour's part still comes
    clock.t = clock.t - clock.t % DAY + DAY - 600_000; // the end of the day
    expect(work('demo-pagewatt-com', 20)).toBeGreaterThanOrEqual(19);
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
    expect(book.recent).toHaveLength(1); // the last auctions are stored, so a restart keeps them
    expect(book.last).toBe(97_500);
    expect(book.trades).toMatchObject([{ market: 'feature-extraction@x', work: 3600, amount: amountNano(3600, 97_500), price: 97_500 }]);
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

  it('ends a round in which only second checks are missing, when no second device has come for 10 minutes', async () => {
    let t = 1_000_000;
    const sql = memorySql();
    const q = new Queue(sql, () => t, () => 0, 0); // every task is sampled for a second check; contributors trusted
    const created = await q.createJob({ spec: example('embed-minilm'), inputs });
    if (!('id' in created)) throw new Error(created.errors.join());
    const job = created.id;
    expect(q.closeStalledRound(job)).toBe(false); // nothing done yet
    const tasks = sql.exec<{ id: string }>(`SELECT id FROM tasks WHERE job = ? AND kind = 'work'`, job);
    sql.exec(`INSERT INTO contributors (key, accepted) VALUES ('one', 100)`);
    for (const x of tasks) sql.exec(`INSERT INTO results (task, contributor, backend, output, at) VALUES (?, 'one', 'webgpu', '[1]', ?)`, x.id, t);
    expect(q.closeStalledRound(job)).toBe(false); // a second device may still come
    t += 601_000;
    expect(q.closeStalledRound(job)).toBe(true);
    expect(q.status(job)).toMatchObject({ state: 'done', done: 5, verified: 0 });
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

describe('automatic prices', () => {
  it("are on by default for PageWatt's own sellers, off for others, and kept when the minimum changes", () => {
    const { m } = setup(1e9, undefined);
    m.setSeller('demo-pagewatt-com', null); m.setSeller('demo-pagewatt-com', 50_000);
    expect(m.seller('demo-pagewatt-com')).toMatchObject({ reserve: 50_000, auto: true });
    m.setSeller('example-org', 70_000);
    expect(m.seller('example-org')).toMatchObject({ auto: false, ask: 70_000 });
    m.setSeller('example-org', 70_000, true);
    m.setSeller('example-org', 80_000); // a new minimum keeps the choice
    expect(m.seller('example-org')).toMatchObject({ reserve: 80_000, auto: true });
    m.setSeller('demo-pagewatt-com', 50_000, false);
    expect(m.seller('demo-pagewatt-com')!.auto).toBe(false);
  });

  it('ask 5% below the recent market price, never above the best bid, never below the minimum', () => {
    const { m, tick } = setup(1e9, true);
    expect(m.seller('demo-pagewatt-com')!.ask).toBe(50_000); // no trade yet: the minimum
    for (let k = 0; k < 3; k++) { // three auctions that trade
      const price = tick()!.price!;
      const c = m.claim('demo-pagewatt-com')!;
      m.confirm(c.id, `lease-${k}`, 1000);
      m.settle(`lease-${k}`, 1000);
      expect(price).toBeGreaterThan(0);
    }
    const best = Math.max(...m.book().bids.map(b => b.price));
    const ask = m.seller('demo-pagewatt-com')!.ask!;
    expect(ask).toBeGreaterThan(50_000); // it sold all it offered, so it rose toward the bids
    expect(ask).toBeLessThanOrEqual(best);
    m.setSeller('demo-pagewatt-com', 200_000); // a minimum above the market: the minimum wins
    expect(m.seller('demo-pagewatt-com')!.ask).toBe(200_000);
  });
});

describe('price ranges', () => {
  it("move a buyer's automatic bid up from its minimum while it misses work, never past its maximum", () => {
    const clock = { t: 1_800_000_000_000 }, m = new Market(memorySql(), () => clock.t);
    m.setSeller('example-org', 90_000, false); // a fixed seller at $0.09
    const bid = m.placeBid({ owner: 'buyer:b', site: 'buyer-site', job: 'j', market: 'feature-extraction@x', price: 120_000, min: 40_000, budget: 1e9 });
    const live = () => m.livePrice(m.bid(bid)!);
    expect(live()).toBe(40_000);
    for (let k = 0; k < 8; k++) { clock.t += AUCTION_SECONDS * 1000; m.observe('example-org'); m.auction(new Map([[bid, 1e9]]), 'example-org'); }
    expect(live()).toBe(90_000); // it reached the seller and stopped there
    expect(live()).toBeLessThanOrEqual(120_000);
  });

  it('outbid a buyer that takes the scarce capacity, up to the maximum and no further', () => {
    const clock = { t: 1_800_000_000_000 }, m = new Market(memorySql(), () => clock.t);
    m.setSeller('example-org', 50_000, false);
    const rival = m.placeBid({ owner: 'buyer:r', site: 'rival-site', job: 'r', market: 'feature-extraction@x', price: 100_000, budget: 1e9 });
    const bid = m.placeBid({ owner: 'buyer:b', site: 'buyer-site', job: 'j', market: 'feature-extraction@x', price: 110_000, min: 50_000, budget: 1e9 });
    for (let k = 0; k < 30; k++) { clock.t += AUCTION_SECONDS * 1000; m.observe('example-org'); m.auction(new Map([[bid, 1e9], [rival, 1e9]]), 'example-org'); }
    const live = m.livePrice(m.bid(bid)!);
    expect(live).toBeGreaterThan(100_000); // above the rival
    expect(live).toBeLessThanOrEqual(110_000); // never past its maximum
  });

  it("move a seller's automatic price down toward waiting bids when nothing sells, and keep it inside its range", () => {
    const clock = { t: 1_800_000_000_000 }, m = new Market(memorySql(), () => clock.t);
    m.setSeller('example-org', 30_000, true, 200_000);
    m.placeBid({ owner: 'buyer:b', site: 'buyer-site', job: 'j', market: 'feature-extraction@x', price: 60_000, budget: 1e9 });
    const sql = (m as unknown as { sql: { exec: (q: string, ...a: unknown[]) => unknown } }).sql;
    sql.exec('UPDATE sellers SET cur = 150000 WHERE site = ?', 'example-org'); // it had risen in a busier market
    expect(m.seller('example-org')!.ask).toBe(60_000); // never above the best bid it can serve
    m.setSeller('example-org', 30_000, true, 50_000); // a lower maximum: the ask follows it
    expect(m.seller('example-org')!.ask).toBeLessThanOrEqual(50_000);
  });
});
