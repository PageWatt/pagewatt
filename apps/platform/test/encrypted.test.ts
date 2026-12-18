// Encrypted jobs on the queue (SPEC §6.6): validation through @pagewatt/fhe, evaluation key upload,
// lease filter on the browser's FHE support, deterministic duplicates, and nothing readable stored.
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { LeaseRequest } from '@pagewatt/spec';
import { canLease, validateJob } from '@pagewatt/spec';
import { blockFor, decryptScores, encryptRows, evaluateLinear, generateKeys, loadSeal, prepareEvaluation, sha256B64 } from '@pagewatt/fhe';
import { Queue, type Sql } from '../src/queue.ts';

function memory() {
  const db = new DatabaseSync(':memory:');
  const sql: Sql = { exec(q, ...p) { const st = db.prepare(q); return (/^\s*SELECT/i.test(q) ? st.all(...p) : (st.run(...p), [])) as any[]; } };
  return sql;
}
const device = (contributor: string, fhe: boolean): LeaseRequest =>
  ({ site: 'bank', contributor, device: { backends: ['wasm'], cap: 30, memoryGB: 8, fhe } });
const model = { weights: [0.5, -1, 2, 0.25], bias: 0.1 };
const rows = [[1, 2, 3, 4], [0, 0, 1, 0], [-1, 0.5, 0, 2]];
const job = (sha: string) => ({
  spec: 'pagewatt/job@0.2', name: 'risk-scores', privacy: 'encrypted', runtime: 'fhe', task: 'linear-score',
  fhe: { params: 'n4096', block: blockFor(4), eval_key_sha256: sha, model }, verification: { duplicate_rate: 1 }
});

describe('encrypted level', () => {
  it('validateJob delegates to @pagewatt/fhe', () => {
    expect(validateJob(job('a'.repeat(64))).ok).toBe(true);
    const bad = validateJob({ ...job('nope'), task: 'feature-extraction' });
    expect(bad.ok).toBe(false);
    expect(bad.errors.join(' ')).toMatch(/linear-score/);
    expect(bad.errors.join(' ')).toMatch(/eval_key_sha256/);
    expect(validateJob({ ...job('a'.repeat(64)), modes: ['market'] }).ok).toBe(false);
  });

  it('leases only to browsers that can run the FHE runtime', () => {
    expect(canLease('encrypted', { queueOrg: null, fleetOrg: null, encrypted: true })).toBe(true);
    expect(canLease('encrypted', { queueOrg: null, fleetOrg: null, encrypted: false })).toBe(false);
    expect(canLease('encrypted', { queueOrg: null, fleetOrg: null })).toBe(false);
  });

  it('runs end to end: key upload, job, lease, evaluate, verify by duplicates, decrypt on the customer side', async () => {
    const seal = await loadSeal();
    const keys = generateKeys(seal, { params: 'n4096', block: blockFor(4) });
    const cts = encryptRows(seal, keys, rows);
    const sql = memory();
    const q = new Queue(sql, () => 1e6, () => 0.5, 0);

    // The job needs its evaluation key on the platform first.
    expect(await q.createJob({ spec: job(await sha256B64(keys.evalKey)) as never, inputs: cts.map((c, i) => ({ ref: `b${i}`, input: c })) })).toHaveProperty('errors');
    const up = await q.putFheKey(keys.evalKey);
    expect(up).toEqual({ sha256: await sha256B64(keys.evalKey), bytes: expect.any(Number) });
    expect(q.fheKey((up as { sha256: string }).sha256)).toBe(keys.evalKey);
    const created = await q.createJob({ spec: job((up as { sha256: string }).sha256) as never, inputs: cts.map((c, i) => ({ ref: `b${i}`, input: c })) });
    expect(created).toHaveProperty('id');
    const id = (created as { id: string }).id;

    // A browser without WASM exception handling gets nothing.
    expect(q.lease(device('old-browser-contributor', false)).lease).toBeNull();

    // Two honest contributors (duplicate_rate 1: every task twice), evaluating as the runner's worker does.
    const ev = prepareEvaluation(seal, keys.setup, q.fheKey((up as { sha256: string }).sha256)!, model);
    for (const who of ['contributor-one-key-xx', 'contributor-two-key-xx']) {
      for (let i = 0; i < 10; i++) {
        const l = q.lease(device(who, true));
        if (l.lease === null) break;
        expect(l.tasks.every(t => !t.input.includes(keys.secretKey.slice(0, 64)))).toBe(true);
        q.submit({ site: 'bank', lease: l.lease, contributor: who, busySeconds: 1, results: l.tasks.map(t => ({ id: t.id, output: evaluateLinear(seal, ev, t.input) })) });
      }
    }
    const st = q.status(id)!;
    expect(st.done).toBe(st.tasks);
    const results = q.results(id, -1, 100) as Array<{ output: string; verified: boolean }>;
    expect(results.every(r => r.verified)).toBe(true);
    const scores = decryptScores(seal, keys, results.map(r => r.output), rows.length);
    rows.forEach((r, i) => expect(Math.abs(scores[i]! - (r.reduce((s, x, k) => s + x * model.weights[k]!, 0) + model.bias))).toBeLessThan(0.1));
  }, 60_000);

  it('a wrong result fails the byte-for-byte duplicate check', async () => {
    const seal = await loadSeal();
    const keys = generateKeys(seal, { params: 'n4096', block: blockFor(4) });
    const [ct] = encryptRows(seal, keys, rows);
    const q = new Queue(memory(), () => 1e6, () => 0.5, 0);
    const { sha256 } = (await q.putFheKey(keys.evalKey)) as { sha256: string };
    const { id } = (await q.createJob({ spec: job(sha256) as never, inputs: [{ ref: 'b0', input: ct! }] })) as { id: string };
    const honest = evaluateLinear(seal, prepareEvaluation(seal, keys.setup, keys.evalKey, model), ct!);
    const cheat = evaluateLinear(seal, prepareEvaluation(seal, keys.setup, keys.evalKey, { ...model, bias: 5 }), ct!);
    for (const [who, out] of [['contributor-one-key-xx', honest], ['contributor-two-key-xx', cheat]] as const) {
      const l = q.lease(device(who, true));
      if (l.lease === null) throw new Error('no lease');
      q.submit({ site: 'bank', lease: l.lease, contributor: who, busySeconds: 1, results: l.tasks.map(t => ({ id: t.id, output: out })) });
    }
    expect((q.results(id, -1, 10) as unknown[]).length).toBe(0); // disagreement: not accepted as a result
  }, 60_000);
});
