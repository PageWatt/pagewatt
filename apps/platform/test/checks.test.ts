import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { JobSpec } from '@pagewatt/spec';
import { usefulVisit } from '../../../bench/src/value.ts';
import { addChecks, checksSince, checksTotal, KINDS, noChecks, type Checks } from '../src/checks.ts';
import { Queue, TRUST_AFTER } from '../src/queue.ts';
import { memoryDb } from './helpers.ts';

const spec = JSON.parse(readFileSync(join(import.meta.dirname, '../../../packages/spec/examples/embed-minilm.job.json'), 'utf8')) as JobSpec;
const vec = (s: string) => Array.from({ length: 8 }, (_, k) => Math.sin((s.length + 1) * (k + 1) + s.charCodeAt(k % s.length) + Number(/\d+/.exec(s)?.[0] ?? 0)));

function world() {
  const db = new DatabaseSync(':memory:'); let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const q = new Queue({ exec: (s, ...p) => { const st = db.prepare(s); return (/^\s*SELECT/i.test(s) ? st.all(...p) : (st.run(...p), [])) as any[]; } }, () => 1e9, random);
  const total: Checks = noChecks();
  /** One lease and its results, added up. */
  const work = (who: string, answer: (s: string) => unknown = vec, into = total) => {
    const l = q.lease({ site: 'demo', contributor: who, device: { backends: ['webgpu'], cap: 30, memoryGB: 8, shaderF16: true } });
    if (!l.lease) return 0;
    const { settlement: s } = q.submit({ site: 'demo', lease: l.lease, contributor: who, busySeconds: 1, results: l.tasks.map(t => ({ id: t.id, output: answer(t.input) as any })) });
    for (const k of KINDS) { into.count[k] += s!.checks.count[k]; into.milli[k] += s!.checks.milli[k]; }
    into.fresh += s!.checks.fresh;
    return l.tasks.length;
  };
  return { q, work, total };
}
const inputs = (n: number) => Array.from({ length: n }, (_, k) => ({ ref: `p${k}`, input: `Passage ${k} about harbors and libraries.` }));

describe('what verification costs', () => {
  it('counts each task once as useful, and everything else apart', async () => {
    const w = world();
    const { id } = await w.q.createJob({ spec, inputs: inputs(300) }) as { id: string };
    for (let r = 0; r < 500 && ['ada', 'bob', 'cleo'].map(x => w.work(x)).some(n => n > 0); r++);
    expect(w.q.status(id)).toMatchObject({ state: 'done', done: 300 });
    expect(w.total.count.useful).toBe(300);
    expect(w.total.count.copies).toBeGreaterThan(TRUST_AFTER); // three new browsers, then 5% of the rest
    expect(w.total.count.tests).toBeGreaterThan(0);
    expect(w.total.count.refused).toBe(0);
    expect(w.total.fresh).toBeGreaterThan(0);
    expect(w.total.milli.useful).toBeGreaterThan(w.total.milli.copies);
  });

  it('counts a malformed result as refused', async () => {
    const w = world(); await w.q.createJob({ spec, inputs: inputs(5) });
    const n = w.work('ada', () => 'not a vector');
    expect(w.total.count).toMatchObject({ refused: n, useful: 0 });
  });

  it('costs what the job bench predicts for trusted browsers', async () => {
    const w = world();
    await w.q.createJob({ spec, inputs: inputs(1500) });
    for (let r = 0; r < 25; r++) for (const x of ['ada', 'bob', 'cleo']) w.work(x, vec, noChecks()); // earns trust, not counted
    for (let r = 0; r < 3000 && ['ada', 'bob', 'cleo'].map(x => w.work(x)).some(n => n > 0); r++);
    expect(w.total.fresh).toBe(0);
    const predicted = usefulVisit({ minutesPerVisit: 1, inputsPerSecond: 1, loadSeconds: 0, trusted: true, duplicateRate: spec.verification.duplicate_rate, knownAnswerRate: spec.verification.known_answer_rate }).share;
    expect(Math.abs(w.total.count.useful / checksTotal(w.total) - predicted)).toBeLessThan(0.04);
  }, 30_000); // a long simulation: slower when other test files run at the same time

  it('adds up days, and gives shares of the reference work', async () => {
    const db = memoryDb(), c: Checks = { count: { useful: 8, copies: 1, tests: 1, refused: 0 }, milli: { useful: 6000, copies: 3000, tests: 1000, refused: 0 }, fresh: 5 };
    expect(await checksSince(db, '2026-12-01')).toBeNull();
    await addChecks(db, '2026-12-21', c); await addChecks(db, '2026-12-21', c); await addChecks(db, '2026-11-01', c);
    expect(await checksSince(db, '2026-12-01')).toEqual({
      since: '2026-12-21', results: 20, freshShare: 0.5,
      kinds: { useful: { results: 16, share: 0.6 }, copies: { results: 2, share: 0.3 }, tests: { results: 2, share: 0.1 }, refused: { results: 0, share: 0 } }
    });
  });
});
