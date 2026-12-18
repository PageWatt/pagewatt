// Durable Object row reads are billed (and capped on the free plan): the hot paths (lease, submit, the
// crawl alarm) must find their rows through an index, never by reading a whole table that grows with work.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { JobSpec, LeaseRequest } from '@pagewatt/spec';
import { Queue, type Sql } from '../src/queue.ts';

const example = (name: string): JobSpec =>
  JSON.parse(readFileSync(join(import.meta.dirname, '../../../packages/spec/examples', name + '.job.json'), 'utf8'));

/** Tables that grow with the work done: reading one whole is a bug on a hot path. */
const GROWING = ['tasks', 'results', 'leases', 'crawl'];

function recordingSql() {
  const db = new DatabaseSync(':memory:');
  const seen = new Set<string>();
  let on = false;
  const sql: Sql = {
    exec(q, ...p) {
      if (on && /^\s*(SELECT|UPDATE|DELETE)/i.test(q)) seen.add(q);
      const st = db.prepare(q);
      return (/^\s*SELECT/i.test(q) ? st.all(...p) : (st.run(...p), [])) as any[];
    }
  };
  /** Full-table reads of growing tables among the recorded queries, with their plan. */
  const scans = () => [...seen].flatMap(q => {
    const plan = (db.prepare('EXPLAIN QUERY PLAN ' + q).all(...Array(q.split('?').length - 1).fill(null)) as Array<{ detail: string }>).map(r => r.detail);
    const bad = plan.filter(d => GROWING.some(t => new RegExp(`^SCAN ${t}\\b(?!.*USING)|^SCAN \\w+ AS? ?\\w*$`).test(d) && new RegExp(`\\b${t}\\b`).test(d) && !/USING/.test(d)));
    return bad.length ? [`${q.replace(/\s+/g, ' ').slice(0, 160)}\n    → ${bad.join(' | ')}`] : [];
  });
  return { sql, scans, record: (v: boolean) => { on = v; } };
}

const laptop = (contributor: string): LeaseRequest => ({
  site: 'demo', contributor, device: { backends: ['webgpu', 'wasm'], cap: 30, memoryGB: 8, shaderF16: true }
});
const vec = (s: string) => Array.from({ length: 8 }, (_, k) => Math.sin((s.length + 1) * (k + 1) + s.charCodeAt(k % s.length)));

describe('row reads on hot paths', () => {
  it('lease and submit use indexes, not whole-table reads', async () => {
    let t = 1_000_000;
    const r = recordingSql();
    const q = new Queue(r.sql, () => t, () => 0.5, 0);
    await q.createJob({ spec: example('embed-minilm'), inputs: Array.from({ length: 300 }, (_, k) => ({ ref: `p${k}`, input: `Passage ${k} about harbors.` })) });
    r.record(true);
    for (let i = 0; i < 20; i++) {
      const who = `k${i % 4}`;
      const l = q.lease(laptop(who));
      if (!l.lease) continue;
      q.submit({ site: 'demo', lease: l.lease, contributor: who, busySeconds: 1, results: l.tasks.map(x => ({ id: x.id, output: vec(x.input) })) });
      t += 1000;
    }
    t += 3600_000; q.lease(laptop('late'));
    r.record(false);
    expect(r.scans()).toEqual([]);
  });

  it('the crawl alarm and exchange credits use indexes', () => {
    const r = recordingSql();
    new Queue(r.sql, () => 0, () => 0.5, 0);
    r.record(true);
    r.sql.exec(`SELECT 1 FROM crawl c JOIN jobs j ON j.id = c.job WHERE c.state = 'todo' AND j.state IN ('active', 'done', 'paused') LIMIT 1`);
    r.sql.exec(`SELECT id FROM jobs WHERE state = 'preparing' OR (state IN ('active', 'done', 'paused') AND meta LIKE '%"watch"%' AND id IN (SELECT job FROM crawl WHERE state = 'todo'))`);
    r.sql.exec(`SELECT SUM(cost) AS r FROM leases WHERE job = ? AND mode = 'exchange' AND closed = 0 AND expires >= ?`, 'j', 0);
    r.record(false);
    expect(r.scans()).toEqual([]);
  });
});
