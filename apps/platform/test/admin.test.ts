import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { AUCTION_SECONDS, type JobSpec, type LeaseRequest } from '@pagewatt/spec';
import { AdminDb, toCsv } from '../src/admin-db.ts';
import { marketAdmin, marketDay, marketPaused, setMarketPaused } from '../src/admin-market.ts';
import { adminRoutes, estimateUsage, leaseHold } from '../src/admin.ts';
import { d1 } from '../src/db.ts';
import type { Env } from '../src/http.ts';
import { whoOf } from '../src/impact.ts';
import { Ledger } from '../src/ledger.ts';
import { Market } from '../src/market.ts';
import { Queue, type Sql } from '../src/queue.ts';
import { memoryD1 } from './helpers.ts';

function memorySql(): Sql {
  const db = new DatabaseSync(':memory:');
  return { exec(q, ...p) { const st = db.prepare(q); return (/^\s*SELECT/i.test(q) ? st.all(...p) : (st.run(...p), [])) as any[]; } };
}
const embed = JSON.parse(readFileSync(join(import.meta.dirname, '../../../packages/spec/examples/embed-minilm.job.json'), 'utf8')) as JobSpec;
const laptop = (contributor: string): LeaseRequest => ({ site: 'demo', contributor, device: { backends: ['webgpu', 'wasm'], cap: 30, memoryGB: 8, shaderF16: true } });
const inputs = (n: number) => Array.from({ length: n }, (_, k) => ({ ref: `p${k}`, input: `Passage number ${k} about harbors and libraries.` }));
const NOW = Date.parse('2026-12-17T12:00:00Z');
// Workers have crypto.subtle.timingSafeEqual (used to compare the admin token); Node does not.
const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => Buffer.from(a).equals(Buffer.from(b));

/** A fake platform environment: real D1 tables in memory, recorded calls to site queues and the market. */
function fakeEnv() {
  const calls: unknown[][] = [];
  const site = {
    setStopped: async (s: string, stopped: boolean) => { calls.push(['setStopped', s, stopped]); },
    setJobState: async (job: string, state: string) => { calls.push(['setJobState', job, state]); return job !== 'gone'; },
    banContributor: async (who: string, banned: boolean) => { calls.push(['ban', who, banned]); return who.startsWith('a') ? 1 : 0; },
    adminStats: async () => null, jobs: async () => []
  };
  const market = {
    paused: false, feeValue: 0.01,
    setPaused: async (p: boolean) => { market.paused = p; },
    isPaused: async () => market.paused,
    fee: async () => market.feeValue,
    setFee: async (f: number) => { if (!(f >= 0 && f <= 0.2)) return false; market.feeValue = f; return true; },
    book: async () => ({ bids: [], asks: [], recent: [], day: { work: 0, amount: 0 }, fee: market.feeValue })
  };
  const env = {
    DB: memoryD1(), ADMIN_TOKEN: 'admin-secret',
    SITES: { idFromName: (x: string) => x, get: () => site },
    MARKET: { idFromName: (x: string) => x, get: () => market }
  } as unknown as Env;
  const call = (method: string, path: string, body?: unknown, token = 'admin-secret') =>
    adminRoutes(new Request(`https://api.test${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }),
      env, path.split('?')[0]!.split('/').filter(Boolean));
  return { env, calls, market, call, admin: new AdminDb(d1(env.DB!)) };
}

describe('admin controls (kill switches)', () => {
  it('refuses calls without the admin token', async () => {
    const { call } = fakeEnv();
    expect((await call('GET', '/v1/admin/controls', undefined, 'wrong')).status).toBe(401);
    expect((await call('POST', '/v1/admin/controls/pause', { paused: true }, '')).status).toBe(401);
  });

  it('global pause: the lease route hands out no work, and the action is logged', async () => {
    const { env, call, admin } = fakeEnv();
    expect(await leaseHold(env, 'demo')).toBeNull();
    const r = await call('POST', '/v1/admin/controls/pause', { paused: true, note: 'drill' });
    expect(r.status).toBe(200);
    expect(await leaseHold(env, 'demo')).toMatchObject({ lease: null, reason: expect.stringMatching(/paused/) });
    expect(await leaseHold(env, 'any-other-site')).toMatchObject({ lease: null });
    await call('POST', '/v1/admin/controls/pause', { paused: false });
    expect(await leaseHold(env, 'demo')).toBeNull();
    const log = await admin.audit();
    expect(log.map(e => [e.who, e.action, e.target, e.note])).toEqual([['admin', 'global.resume', 'platform', null], ['admin', 'global.pause', 'platform', 'drill']]);
    expect((await call('POST', '/v1/admin/controls/pause', { paused: 'yes' })).status).toBe(400);
  });

  it('site stop: no leases for that site, its queue is told, and starting it again works', async () => {
    const { env, call, calls, admin } = fakeEnv();
    await call('POST', '/v1/admin/controls/sites/tales/', { stopped: true, note: 'abuse report' });
    expect(calls).toContainEqual(['setStopped', 'tales', true]);
    expect(await leaseHold(env, 'tales')).toMatchObject({ lease: null, reason: expect.stringMatching(/stopped/) });
    expect(await leaseHold(env, 'demo')).toBeNull();
    const controls = await (await call('GET', '/v1/admin/controls')).json() as any;
    expect(controls.stoppedSites).toEqual([expect.objectContaining({ site: 'tales', note: 'abuse report' })]);
    await call('POST', '/v1/admin/controls/sites/tales', { stopped: false });
    expect(await leaseHold(env, 'tales')).toBeNull();
    expect((await admin.audit()).map(e => e.action)).toEqual(['site.start', 'site.stop']);
  });

  it('job, contributor key, market pause and fee controls each write an audit row', async () => {
    const { call, calls, market, admin } = fakeEnv();
    expect((await call('POST', '/v1/admin/controls/sites/demo/jobs/j1/cancel', { note: 'bad input' })).status).toBe(200);
    expect(calls).toContainEqual(['setJobState', 'j1', 'cancelled']);
    expect((await call('POST', '/v1/admin/controls/sites/demo/jobs/gone/cancel')).status).toBe(409);
    expect((await call('POST', '/v1/admin/controls/sites/demo/jobs/j1/explode')).status).toBe(404);
    const who = 'a'.repeat(64);
    expect((await call('POST', `/v1/admin/controls/sites/demo/contributors/${who}`, { banned: true })).status).toBe(200);
    expect((await call('POST', `/v1/admin/controls/sites/demo/contributors/${'b'.repeat(64)}`, { banned: true })).status).toBe(404);
    expect((await call('POST', '/v1/admin/controls/sites/demo/contributors/raw-key-not-a-hash', { banned: true })).status).toBe(400);
    await call('POST', '/v1/admin/controls/market', { paused: true });
    expect(market.paused).toBe(true);
    expect((await call('PUT', '/v1/admin/controls/fee', { fee: 0.5 })).status).toBe(400);
    expect((await call('PUT', '/v1/admin/controls/fee', { fee: 0.025 })).status).toBe(200);
    expect(market.feeValue).toBe(0.025);
    const log = await admin.audit();
    expect(log.map(e => e.action)).toEqual(['market.fee', 'market.pause', 'contributor.ban', 'job.cancel']);
    expect(JSON.parse(log[0]!.detail!)).toEqual({ from: 0.01, to: 0.025 });
    expect(log[2]!.target).toBe(`demo/${who}`);
  });

  it('serves the audit log newest first, in pages', async () => {
    const { call, admin } = fakeEnv();
    for (let i = 0; i < 5; i++) await admin.log('test', `t${i}`);
    const first = await (await call('GET', '/v1/admin/audit?limit=2')).json() as any;
    expect(first.entries.map((e: any) => e.target)).toEqual(['t4', 't3']);
    const next = await (await call('GET', `/v1/admin/audit?limit=2&before=${first.entries[1].id}`)).json() as any;
    expect(next.entries.map((e: any) => e.target)).toEqual(['t2', 't1']);
  });
});

describe('site queue: admin switches', () => {
  it('a stopped site leases nothing and lists no open work; restarting resumes', async () => {
    const q = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    await q.createJob({ spec: embed, inputs: inputs(5) });
    q.setStopped(true);
    expect(q.lease(laptop('alice-key-0000000001'))).toMatchObject({ lease: null, reason: expect.stringMatching(/stopped/) });
    expect(q.openWork(true)).toEqual([]);
    expect(q.adminStats().stopped).toBe(true);
    q.setStopped(false);
    expect(q.lease(laptop('alice-key-0000000001')).lease).not.toBeNull();
  });

  it('bans a contributor by the hash of its key only, and can lift the ban', async () => {
    const q = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    await q.createJob({ spec: embed, inputs: inputs(5) });
    const key = 'mallory-key-00000001';
    expect(q.lease(laptop(key)).lease).not.toBeNull();
    expect(await q.banByHash(await whoOf('someone-else-000001'), whoOf, true)).toBe(0);
    expect(await q.banByHash(await whoOf(key), whoOf, true)).toBe(1);
    expect(q.lease(laptop(key))).toMatchObject({ lease: null, reason: expect.stringMatching(/not accepted/) });
    expect(q.flaggedContributors()).toEqual([expect.objectContaining({ key, banned: 1 })]);
    expect(q.adminStats().contributors).toMatchObject({ total: 1, banned: 1 });
    expect(await q.banByHash(await whoOf(key), whoOf, false)).toBe(1);
    expect(q.lease(laptop(key)).lease).not.toBeNull();
  });

  it('reports queue health: tasks by state, known answers, open leases', async () => {
    const q = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    await q.createJob({ spec: embed, inputs: inputs(6) });
    q.lease(laptop('alice-key-0000000001'));
    const s = q.adminStats();
    expect(s.jobs).toEqual({ active: 1 });
    expect(s.tasks.queued + s.tasks.leased).toBe(6);
    expect(s.tasks.leased).toBeGreaterThan(0);
    expect(s.openLeases).toEqual({ own: 1 });
  });
});

describe('market: admin side', () => {
  it('pauses, and reports sales, per-seller gross/net and buyer spend that reconcile', () => {
    let t = Date.parse('2026-12-17T10:00:00Z');
    const sql = memorySql();
    const m = new Market(sql, () => t);
    expect(marketPaused(sql)).toBe(false);
    setMarketPaused(sql, true);
    expect(marketPaused(sql)).toBe(true);
    setMarketPaused(sql, false);
    expect(marketPaused(sql)).toBe(false);

    m.setSeller('tales', 40_000);
    const bid = m.placeBid({ owner: 'buyer:a', site: 'buyer--a', job: 'j1', market: 'mk', price: 100_000, budget: 1e9, info: { task: 'feature-extraction', model: { id: 'minilm' } } });
    m.observe('tales');
    t += AUCTION_SECONDS * 1000;
    m.auction(new Map([[bid, 10_000_000]]), 'tales');
    const c = m.claim('tales')!;
    m.confirm(c.id, 'lease-1', 4000);
    const paid = m.settle('lease-1', 4000)!;
    const v = marketAdmin(sql, t);
    expect(v.totals).toMatchObject({ work: 4000, amount: paid.amount, fee: paid.fee });
    expect(v.sellerTotals).toEqual([{ site: 'tales', work: 4000, gross: paid.amount, fee: paid.fee, net: paid.amount - paid.fee }]);
    expect(v.buyerTotals).toEqual([{ owner: 'buyer:a', bids: 1, open: 1, spent: paid.amount, openBudget: 1e9 - paid.amount }]);
    expect(v.bids[0]).toMatchObject({ id: bid, task: 'feature-extraction', model: 'minilm' });
    expect(v.hours).toHaveLength(1);
    expect(marketDay(sql, '2026-12-17')).toEqual({ work: 4000, amount: paid.amount, fee: paid.fee, trades: 1 });
    expect(marketDay(sql, '2026-12-16').trades).toBe(0);
  });
});

describe('admin views and daily rollups', () => {
  it('counts today by mode once per task, rolls up a day, and exports history as CSV', async () => {
    const db = d1(memoryD1());
    const ledger = new Ledger(db, () => NOW);
    await ledger.record('demo', 'own', 10_000, 4);
    await ledger.record('tales', 'earned', 3000, 2); // exchange: earned by tales, bought by demo (same tasks)
    await ledger.record('demo', 'bought', 3000, 2);
    await ledger.record('tales', 'donated', 5000, 1);
    await ledger.record('tales', 'sold', 4000, 1); // market: sold by tales, bought through the market by a buyer queue
    await ledger.record('buyer--a', 'market', 4000, 1);
    const a = new AdminDb(db, () => NOW);
    const today = await a.today();
    expect(today.tasks).toBe(8);
    expect(today.seconds).toBe(22);
    expect(today.byMode).toMatchObject({ own: { tasks: 4, seconds: 10 }, exchange: { tasks: 2, seconds: 3 }, cause: { tasks: 1, seconds: 5 }, market: { tasks: 1, seconds: 4 }, platform: { tasks: 0, seconds: 0 } });

    await db.run(`INSERT INTO contributions (who, day, site, mode, tasks, milli, busy_ms, visits) VALUES ('h1', '2026-12-17', 'demo', 'own', 4, 10000, 9000, 1), ('h2', '2026-12-17', 'demo', 'exchange', 2, 3000, 4000, 1), ('h1', '2026-12-17', 'tales', 'cause', 1, 5000, 2000, 0)`);
    expect(await a.contributorsOn('2026-12-17')).toEqual({ unique: 2, visits: 2, busySeconds: 15, tasks: 7 });

    const work = await a.work(7);
    // Own, exchange and market work count on the site whose job ran; cause work on the site whose visitors gave it.
    expect(work.bySite.map(s => s.site)).toEqual(['demo', 'tales', 'buyer--a']);
    const net = await a.network();
    expect(net.sites.active.d1).toBe(2); // demo and tales had visitors working

    const rows = await a.rollup('2026-12-17', { work: 4000, amount: 280_000, fee: 2800, trades: 1 });
    const get = (metric: string, dim = '') => rows.find(r => r.metric === metric && r.dim === dim)?.value;
    expect(get('tasks')).toBe(8);
    expect(get('tasks', 'exchange')).toBe(2);
    expect(get('contributors')).toBe(2);
    expect(get('market_gmv_usd')).toBe(0.00028);
    await a.rollup('2026-12-17', null); // idempotent: replaces the day's rows
    const h = await a.history(30);
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0]!.tasks).toBe(8);
    const csv = toCsv(h);
    expect(csv.split('\n')[0]).toMatch(/^day,/);
    expect(csv).toContain('2026-12-17');
    expect(await a.missingRollups(3)).toEqual(['2026-12-14', '2026-12-15', '2026-12-16']);
  });

  it('estimates free-plan usage from recorded work, projected to midnight', () => {
    const [requests, doRows, d1Rows] = estimateUsage(4000, 300, NOW);
    expect(requests!.estimate).toBe(1000 * 2 + 300);
    expect(requests!.projected).toBe(4600); // half the day gone
    expect(doRows!.estimate).toBe(24_000);
    expect(doRows!.projectedPercent).toBe(48);
    expect(d1Rows!.estimate).toBe(3000);
  });
});
