import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { JobSpec } from '@pagewatt/spec';
import { Queue, RESULT_DAYS, WARN_DAYS } from '../src/queue.ts';
import { retentionRun } from '../src/retention.ts';
import { memoryD1, memoryDb, sqlite } from './helpers.ts';

const DAY = 864e5;
const example = (name: string): JobSpec => JSON.parse(readFileSync(join(import.meta.dirname, '../../../packages/spec/examples', name + '.job.json'), 'utf8'));
const vec = (s: string) => Array.from({ length: 8 }, (_, k) => Math.sin(s.length * (k + 1) + s.charCodeAt(k % s.length)));

function world() {
  const db = new DatabaseSync(':memory:'); let t = Date.UTC(2027, 0, 1);
  const q = new Queue({ exec: (s, ...p) => { const st = db.prepare(s); return (/^\s*SELECT/i.test(s) ? st.all(...p) : (st.run(...p), [])) as any[]; } }, () => t, () => 0.99, 0);
  const finish = async (spec: JobSpec, n = 3) => {
    const { id } = await q.createJob({ spec, inputs: Array.from({ length: n }, (_, k) => ({ ref: `p${k}`, input: `Passage ${k} on harbors.` })) }) as { id: string };
    for (let r = 0; r < 20; r++) {
      const l = q.lease({ site: 's', contributor: 'ada', device: { backends: ['webgpu'], cap: 30, memoryGB: 8, shaderF16: true } });
      if (!l.lease) break;
      q.submit({ site: 's', lease: l.lease, contributor: 'ada', busySeconds: 1, results: l.tasks.map(x => ({ id: x.id, output: vec(x.input) })) });
    }
    return id;
  };
  return { q, finish, pass: (days: number) => { t += days * DAY; }, now: () => t, count: (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n };
}
const named = (name: string, base = 'embed-minilm') => ({ ...example(base), name });

describe('retention of results', () => {
  it('warns once before, then erases a finished job and everything it holds', async () => {
    const w = world();
    const old = await w.finish(named('first-index'));
    await w.finish(named('second-index')); // the newest finished search index stays: widgets read it
    expect(w.q.status(old)).toMatchObject({ state: 'done', erases: w.now() + RESULT_DAYS * DAY });
    w.pass(RESULT_DAYS - WARN_DAYS - 1);
    expect(w.q.retention()).toEqual({ warn: [], erased: [] });
    w.pass(1);
    expect(w.q.retention().warn.map(j => j.name)).toEqual(['first-index']);
    expect(w.q.retention().warn).toEqual([]); // once
    w.pass(WARN_DAYS);
    expect(w.q.retention().erased.map(j => j.name)).toEqual(['first-index']);
    expect(w.q.jobs().map(j => j.name)).toEqual(['second-index']);
    expect(w.q.status(old)).toBeNull();
    expect(w.q.results(old)).toEqual([]);
    while (w.q.eraseStep());
    expect(w.count('jobs')).toBe(1);
    expect(w.count('tasks')).toBeGreaterThan(0);
    w.pass(365);
    expect(w.q.retention().erased).toEqual([]);
    expect(w.q.status(w.q.latestSearch()!)).toMatchObject({ erases: null });
  });

  it('keeps watched jobs, and erases cancelled ones counting from the cancellation', async () => {
    const w = world();
    const { id } = await w.q.createJob({ spec: named('cancelled-one', 'sentiment-distilbert'), inputs: [{ ref: 'a', input: 'x' }] }) as { id: string };
    w.pass(30);
    w.q.setJobState(id, 'cancelled');
    w.pass(RESULT_DAYS - 1);
    expect(w.q.retention().erased).toEqual([]);
    w.pass(1);
    expect(w.q.retention().erased.map(j => j.id)).toEqual([id]);
  });

  it('deletes a finished job on request, never a running one', async () => {
    const w = world();
    const { id } = await w.q.createJob({ spec: named('running'), inputs: [{ ref: 'a', input: 'x' }] }) as { id: string };
    expect(w.q.deleteJob(id)).toMatchObject({ status: 409 });
    expect(w.q.deleteJob('nope')).toMatchObject({ status: 404 });
    const done = await w.finish(named('done', 'sentiment-distilbert'));
    expect(w.q.deleteJob(done)).toEqual({ ok: true });
    while (w.q.eraseStep());
    expect(w.q.jobs().map(j => j.name)).toEqual(['running']);
  });

  it('erases a large job over several steps', async () => {
    const w = world();
    const { id: big } = await w.q.createJob({ spec: named('big2', 'sentiment-distilbert'), inputs: Array.from({ length: 4500 }, (_, k) => ({ ref: `r${k}`, input: `t${k}` })) }) as { id: string };
    w.q.setJobState(big, 'cancelled');
    w.q.deleteJob(big);
    let steps = 1; while (w.q.eraseStep()) steps++;
    expect(steps).toBe(3);
    expect(w.count('tasks')).toBe(0);
  });
});

describe('the hourly run', () => {
  it('visits queues in turn, records their size, and warns owners but not the operator', async () => {
    const raw = sqlite(), db = memoryDb(raw), sent: string[] = [], visits: string[] = [];
    await db.run(`INSERT INTO owners (id, email, created) VALUES ('ada', 'ada@example.org', 0), ('me', 'me@example.org', 0)`);
    await db.run(`INSERT INTO members (org, owner, role, created) VALUES ('ada', 'ada', 'owner', 0), ('me', 'me', 'owner', 0)`);
    await db.run(`INSERT INTO sites (id, owner, org, domain, verify_token, verified, created) VALUES ('s-ada', 'ada', 'ada', 'ada.example', 't', 1, 0), ('s-me', 'me', 'me', 'me.example', 't', 1, 0)`);
    const env: any = {
      DB: memoryD1(raw), PROTECTED_ACCOUNTS: 'me', RESEND_API_KEY: 'k',
      SITES: { idFromName: (n: string) => n, get: (n: string) => ({ retention: async () => { visits.push(n); return { warn: n.startsWith('s-') ? [{ id: 'j', name: 'index', erases: Date.UTC(2027, 2, 1) }] : [], erased: [], bytes: n.length * 1000, jobs: 1 }; } }) }
    };
    const fetches: string[] = []; const f = globalThis.fetch;
    globalThis.fetch = (async (_u: string, o: any) => { fetches.push(...[JSON.parse(o.body).to].flat()); sent.push(JSON.parse(o.body).subject); return new Response('{}'); }) as any;
    try { expect(await retentionRun(env)).toMatchObject({ erased: 0, warned: 2 }); } finally { globalThis.fetch = f; }
    expect(fetches).toEqual(['ada@example.org']);
    expect(sent[0]).toContain('ada.example will be erased on 1 March 2027');
    expect(visits).toContain('demo-pagewatt-com');
  });
});
