import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { MILLI, taskPrice, type JobSpec, type LeaseRequest } from '@pagewatt/spec';
import { escrowAccount, ISSUANCE, Ledger, siteAccount } from '../src/ledger.ts';
import { Queue, type Settlement, type Sql } from '../src/queue.ts';
import { memoryDb } from './helpers.ts';

const example = (name: string): JobSpec =>
  JSON.parse(readFileSync(join(import.meta.dirname, '../../../packages/spec/examples', name + '.job.json'), 'utf8'));
function memorySql(): Sql {
  const db = new DatabaseSync(':memory:');
  return { exec(q, ...p) { const st = db.prepare(q); return (/^\s*SELECT/i.test(q) ? st.all(...p) : (st.run(...p), [])) as any[]; } };
}
const vec = (s: string) => Array.from({ length: 8 }, (_, k) => Math.sin(s.length * (k + 1)));
const device = (who: string): LeaseRequest => ({ site: 'a', contributor: who.padEnd(16, '0'), device: { backends: ['webgpu'], cap: 30, memoryGB: 8, shaderF16: true } });
const passage = (k: number) => `Passage ${k}: ${'the harbor library keeps old maps of the coast and its lighthouses. '.repeat(10)}`;

describe('prices', () => {
  it('1 credit = 1 second of reference work', () => {
    const job = example('embed-minilm');
    expect(taskPrice(job, 'x'.repeat(50_400))).toBe(1000); // 50,400 characters/s on the reference GPU
    expect(taskPrice(job, 'short')).toBe(1); // never free
    expect(taskPrice({ ...job, model: { ...job.model, sha256: 'f'.repeat(64) } }, 'x')).toBeNull();
  });
});

describe('ledger', () => {
  it('transfers sum to zero, refuse overdrafts, and audit clean', async () => {
    const l = new Ledger(memoryDb());
    expect(await l.transfer(ISSUANCE, siteAccount('b'), 3600 * MILLI, 'welcome', null, false)).toBe(true);
    expect(await l.transfer(siteAccount('b'), escrowAccount('b', 'j'), 4000 * MILLI, 'set-aside')).toBe(false);
    expect(await l.transfer(siteAccount('b'), escrowAccount('b', 'j'), 1000 * MILLI, 'set-aside')).toBe(true);
    expect(await l.balance(siteAccount('b'))).toBe(2600 * MILLI);
    expect(await l.audit()).toEqual({ total: 0, unbalancedTxns: 0 });
  });
});

describe('exchange: site A idle capacity completes site B job, paid in credits (M4 gate, logic)', () => {
  it('pays A from B escrow for every accepted task, never beyond the budget, and returns the rest', async () => {
    const ledger = new Ledger(memoryDb());
    const b = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    const job = example('embed-minilm');
    const inputs = Array.from({ length: 30 }, (_, k) => ({ ref: `https://b.example/p${k}`, input: passage(k) }));
    const { id } = (await b.createJob({ spec: job, inputs })) as { id: string };
    const price = taskPrice(job, inputs[0]!.input)!;

    // B gets welcome credits and sets aside enough for 20 tasks.
    await ledger.transfer(ISSUANCE, siteAccount('b'), 3600 * MILLI, 'welcome', null, false);
    const budget = price * 20;
    expect(await ledger.transfer(siteAccount('b'), escrowAccount('b', id), budget, 'set-aside')).toBe(true);
    expect(b.addBudget(id, budget)).toBe(true);
    expect(b.openWork(false)).toEqual([expect.objectContaining({ job: id, kind: 'exchange', available: budget })]);

    // A's visitors (A has no work) take exchange leases; each settlement moves credits escrow → A.
    const settle = async (s: Settlement) => {
      if (s.milli > 0) expect(await ledger.transfer(escrowAccount('b', s.job), siteAccount(s.via!), s.milli, 'exchange')).toBe(true);
    };
    let paidTasks = 0;
    for (let r = 0; r < 50; r++) {
      const who = `visitor${r % 3}`;
      const l = b.lease({ ...device(who), rates: { [`${job.model.sha256}|webgpu`]: 2 } }, { via: 'a', mode: 'exchange' });
      if (l.lease === null) break;
      expect(l.mode).toBe('exchange');
      const out = b.submit({ site: 'b', lease: l.lease, contributor: device(who).contributor, busySeconds: 1, results: l.tasks.map(t => ({ id: t.id, output: vec(t.input) })) });
      paidTasks += out.settlement!.tasks;
      await settle(out.settlement!);
    }
    // The budget ran out at 20 tasks' worth; B's own visitors can still finish the rest for free.
    expect(b.available(id)).toBe(0);
    expect(paidTasks).toBe(20);
    expect(await ledger.balance(siteAccount('a'))).toBe(budget);
    expect(await ledger.balance(escrowAccount('b', id))).toBe(0);
    const own = b.lease(device('reader1'));
    expect(own.lease !== null && own.mode).toBe('own');

    // Cancelling returns nothing more (all spent); the ledger stays balanced.
    b.setJobState(id, 'cancelled');
    expect(b.takeRefund(id)).toBe(0);
    expect(await ledger.balance(siteAccount('b'))).toBe(3600 * MILLI - budget);
    expect(await ledger.audit()).toEqual({ total: 0, unbalancedTxns: 0 });
  });

  it('returns unspent credits when a job ends early, keeping what open leases reserved', async () => {
    let t = 1e9;
    const b = new Queue(memorySql(), () => t, () => 0.5, 0);
    const job = example('embed-minilm');
    const { id } = (await b.createJob({ spec: job, inputs: Array.from({ length: 5 }, (_, k) => ({ ref: `r${k}`, input: passage(k) })) })) as { id: string };
    b.addBudget(id, 10 * MILLI);
    const l = b.lease(device('v'), { via: 'a', mode: 'exchange' });
    if (l.lease === null) throw new Error('no lease');
    const reserved = taskPrice(job, passage(0))!;
    b.setJobState(id, 'cancelled');
    expect(b.takeRefund(id)).toBe(10 * MILLI - reserved); // the open lease keeps its reservation
    t += 200_000; // the lease expires unused
    expect(b.takeRefund(id)).toBe(reserved);
  });

  it('cause leases only reach cause jobs, and outside visitors never see jobs without credits', async () => {
    const q = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    await q.createJob({ spec: example('embed-minilm'), inputs: [{ ref: 'r', input: passage(1) }] });
    expect(q.lease(device('v'), { via: 'a', mode: 'exchange' }).lease).toBeNull();
    expect(q.lease(device('v'), { via: 'a', mode: 'cause' }).lease).toBeNull();
    const cause = { ...example('embed-minilm'), modes: ['cause' as const] };
    await q.createJob({ spec: cause, inputs: [{ ref: 'c', input: passage(2) }] });
    expect(q.openWork(true).map(w => w.kind)).toEqual(['cause']);
    expect(q.openWork(false)).toEqual([]); // only cause sites advertise cause jobs
    const l = q.lease(device('v'), { via: 'a', mode: 'cause' });
    expect(l.lease !== null && l.mode).toBe('cause');
    expect(q.openWork(true)).toEqual([]); // its only task is out: nothing left to advertise
  });
});
