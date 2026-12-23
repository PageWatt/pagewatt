import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { checkTask, plan, runCpu } from '@pagewatt/factor';
import { checkModelHash, factorSpec, taskPrice, validateJob, type LeaseRequest } from '@pagewatt/spec';
import { Queue, type Sql } from '../src/queue.ts';

function memorySql(): Sql {
  const db = new DatabaseSync(':memory:');
  return { exec(q, ...p) { const st = db.prepare(q); return (/^\s*SELECT/i.test(q) ? st.all(...p) : (st.run(...p), [])) as any[]; } };
}
const device = (who: string): LeaseRequest => ({ site: 'reader-site', contributor: who.padEnd(16, '0'), device: { backends: ['webgpu'], cap: 30, memoryGB: 8, shaderF16: false } });
const tasks = [...plan(1_000_003, 40, 41)].slice(0, 6).map(({ cls, ...t }) => ({ ref: `M1000003/40-41/c${cls}/${t.q0}`, input: JSON.stringify(t) }));

describe('donated math work (trial factoring for GIMPS)', () => {
  it('accepts only the fixed trial-factoring spec, pinned to the reviewed runtime', async () => {
    const spec = factorSpec('gimps-tf');
    expect(validateJob(spec)).toEqual({ ok: true, errors: [] });
    expect(await checkModelHash(spec)).toBe(true);
    expect(validateJob({ ...spec, modes: ['own', 'math'] }).ok).toBe(false);
    expect(validateJob({ ...spec, model: { ...spec.model, sha256: 'f'.repeat(64) } }).ok).toBe(false);
    expect(taskPrice(spec, tasks[0]!.input)).toBeGreaterThan(0);
    expect(() => checkTask(JSON.parse(tasks[0]!.input))).not.toThrow();
  });

  it('runs only for math leases, twice per task, and keeps a result only when two browsers agree', async () => {
    const q = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    const { id } = (await q.createJob({ spec: factorSpec('gimps-tf'), inputs: tasks })) as { id: string };
    expect(q.lease(device('own-visitor')).lease).toBeNull(); // not the queue's own visitors
    expect(q.lease(device('other'), { via: 'reader-site', mode: 'exchange' }).lease).toBeNull(); // not exchange work

    const honest = (who: string) => {
      const l = q.lease(device(who), { via: 'reader-site', mode: 'math' });
      if (l.lease === null) return null;
      expect(l.mode).toBe('math');
      return q.submit({ site: 'math', lease: l.lease!, contributor: device(who).contributor, busySeconds: 1, results: l.tasks.map(t => ({ id: t.id, output: JSON.stringify(runCpu(JSON.parse(String(t.input)))) })) });
    };
    const first = honest('alice')!;
    expect(first.settlement?.mode).toBe('math');
    expect(first.settlement?.via).toBe('reader-site');
    for (let n = 0; n < 40; n++) if (!honest('alice') && !honest('bob')) break;
    const status = q.status(id)!;
    expect(status.done).toBe(status.tasks);
    expect(status.verified).toBe(status.tasks);
  });

  it('does not verify a task when a browser reports a different checksum', async () => {
    const q = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    const { id } = (await q.createJob({ spec: factorSpec('gimps-tf'), inputs: tasks.slice(0, 1) })) as { id: string };
    for (const [who, lie] of [['alice', false], ['mallory', true]] as const) {
      const l = q.lease(device(who), { via: 'reader-site', mode: 'math' });
      if (l.lease === null) throw new Error('no work');
      const results = l.tasks.map(t => { const r = runCpu(JSON.parse(String(t.input))); return { id: t.id, output: JSON.stringify(lie ? { ...r, check: (r.check + 1) >>> 0 } : r) }; });
      q.submit({ site: 'math', lease: l.lease, contributor: device(who).contributor, busySeconds: 1, results });
    }
    expect(q.status(id)!.verified).toBe(0);
  });
});
