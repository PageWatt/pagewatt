import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { Backend, JobSpec, LeaseRequest } from '@pagewatt/spec';
import { LEASE_TTL_SECONDS, Queue, type Sql } from '../src/queue.ts';

const example = (name: string): JobSpec =>
  JSON.parse(readFileSync(join(import.meta.dirname, '../../../packages/spec/examples', name + '.job.json'), 'utf8'));

function memorySql(): Sql {
  const db = new DatabaseSync(':memory:');
  return {
    exec(q, ...p) {
      const st = db.prepare(q);
      return (/^\s*SELECT/i.test(q) ? st.all(...p) : (st.run(...p), [])) as any[];
    }
  };
}

/** A queue with a controllable clock and a scripted random source (cycles through the given values). */
function setup(randoms: number[] = [0.5], trustAfter = 0) {
  let t = 1_000_000, i = 0;
  const clock = { advance: (s: number) => { t += s * 1000; } };
  const q = new Queue(memorySql(), () => t, () => randoms[i++ % randoms.length]!, trustAfter);
  return { q, clock };
}

/** An honest result: a fixed vector per input. A cheater: a vector unrelated to the input. */
const vec = (s: string) => Array.from({ length: 8 }, (_, k) => Math.sin((s.length + 1) * (k + 1) + s.charCodeAt(k % s.length)));
const junk = (s: string) => Array.from({ length: 8 }, (_, k) => Math.cos(s.length * 7 + k * 13) * (k % 2 ? 1 : -1));

const laptop = (contributor: string, backends: Backend[] = ['webgpu', 'wasm']): LeaseRequest => ({
  site: 'demo', contributor, device: { backends, cap: 30, memoryGB: 8, shaderF16: true }
});
const inputs = (n: number) => Array.from({ length: n }, (_, k) => ({ ref: `p${k}`, input: `Passage number ${k} about harbors and libraries.` }));

/** Leases one batch and answers it. Returns how many tasks were in the lease (0 when there was no work). */
function work(q: Queue, who: string, answer: (input: string) => unknown, backends?: Backend[]) {
  const l = q.lease(laptop(who, backends));
  if (!l.lease) return 0;
  q.submit({ site: 'demo', lease: l.lease, contributor: who, busySeconds: 1, results: l.tasks.map(t => ({ id: t.id, output: answer(t.input) })) });
  return l.tasks.length;
}
function drain(q: Queue, workers: Array<[string, (s: string) => unknown]>, rounds = 500) {
  for (let r = 0; r < rounds; r++) {
    let any = 0;
    for (const [who, fn] of workers) any += work(q, who, fn);
    if (!any) return;
  }
}

describe('jobs', () => {
  it('rejects invalid specs and tampered model hashes', async () => {
    const { q } = setup();
    const bad = example('embed-minilm'); (bad as any).runtime = 'evil@1';
    expect(await q.createJob({ spec: bad, inputs: inputs(1) })).toHaveProperty('errors');
    const tampered = example('embed-minilm'); tampered.model.files['onnx/model.onnx'] = 'f'.repeat(64);
    expect(await q.createJob({ spec: tampered, inputs: inputs(1) })).toEqual({ errors: ['model.sha256 does not match model.files'] });
    expect(await q.createJob({ spec: example('embed-minilm'), inputs: [] })).toHaveProperty('errors');
  });

  it('honest contributors finish a job; results come back in input order', async () => {
    const { q } = setup();
    const { id } = (await q.createJob({ spec: example('embed-minilm'), inputs: inputs(40) })) as { id: string };
    drain(q, [['alice', vec], ['bob', vec]]);
    const s = q.status(id)!;
    expect(s).toMatchObject({ state: 'done', tasks: 40, done: 40, queued: 0, leased: 0 });
    const res = q.results(id);
    expect(res.map(r => r.ref)).toEqual(inputs(40).map(x => x.ref));
    expect(res[3]!.output).toEqual(vec(inputs(40)[3]!.input));
  });

  it('"latest" finds the current search index: the newest finished one, else the newest being built', async () => {
    const { q, clock } = setup();
    expect(q.latestSearch()).toBeNull();
    const a = (await q.createJob({ spec: example('embed-minilm'), inputs: inputs(4) })) as { id: string };
    expect(q.latestSearch()).toBe(a.id); // being built
    drain(q, [['alice', vec], ['bob', vec]]);
    clock.advance(60);
    const b = (await q.createJob({ spec: example('embed-minilm'), inputs: inputs(4) })) as { id: string };
    clock.advance(60);
    await q.createJob({ spec: example('transcribe-moonshine-tiny'), inputs: [{ ref: 'https://x.example/a.mp3', input: 'https://x.example/a.mp3' }] });
    expect(q.latestSearch()).toBe(a.id); // the finished index serves until the new one is done
    drain(q, [['alice', vec], ['bob', vec]]);
    expect(q.latestSearch()).toBe(b.id); // and takes over once finished
  });

  it('market leases take only the claimed job, up to the claimed work, and are paid for at most that', async () => {
    const { q } = setup();
    const a = (await q.createJob({ spec: example('embed-minilm'), inputs: inputs(40) })) as { id: string };
    const b = (await q.createJob({ spec: example('embed-minilm'), inputs: inputs(40) })) as { id: string };
    const before = q.remainingMilli(b.id);
    expect(before).toBeGreaterThan(0);
    const per = Math.ceil(before / 40);
    const l = q.lease({ ...laptop('m1'), rates: {} }, { via: 'seller', mode: 'market', job: b.id, limit: per * 3 });
    expect(l.lease && l.job).toBeTruthy();
    if (l.lease === null) return;
    expect(l.mode).toBe('market');
    expect(l.tasks.filter(t => !t.input.includes('canary')).length).toBeLessThanOrEqual(3);
    expect(l.cost).toBeLessThanOrEqual(per * 3);
    expect(q.remainingMilli(b.id)).toBe(before); // leased work still counts as not finished
    const out = q.submit({ site: 'demo', lease: l.lease, contributor: 'm1', busySeconds: 1, results: l.tasks.map(t => ({ id: t.id, output: vec(t.input) })) });
    expect(out.settlement).toMatchObject({ mode: 'market', via: 'seller', job: b.id });
    expect(out.settlement!.milli).toBeLessThanOrEqual(l.cost!);
    expect(q.remainingMilli(a.id)).toBeGreaterThan(0);
    expect(q.lease(laptop('m2'), { via: 'seller', mode: 'market', job: 'no-such-job', limit: 1e6 }).lease).toBeNull();
  });

  it('a selling site cannot confirm its own answers: every opinion on a market task comes from another site', async () => {
    const { q } = setup([0.5], 20); // new keys: every result needs a second one
    const { id } = (await q.createJob({ spec: example('embed-minilm'), inputs: inputs(12) })) as { id: string };
    const sell = (who: string, via: string, answer: (s: string) => unknown) => {
      const l = q.lease(laptop(who), { via, mode: 'market', job: id, limit: 1e9 });
      if (!l.lease) return 0;
      return q.submit({ site: 'demo', lease: l.lease, contributor: who, busySeconds: 1, results: l.tasks.map(t => ({ id: t.id, output: answer(t.input) })) }).accepted;
    };
    // One seller with many keys, all giving the same false answer: it gets each task once, and nothing is accepted as done.
    for (let k = 0; k < 60; k++) sell(`fake-${k}`, 'bad-seller', junk);
    expect(q.status(id)!.done).toBe(0);
    expect(sell('fake-99', 'bad-seller', junk)).toBe(0);
    // Readers of two other sites settle every task, with the true answers.
    for (let k = 0; k < 80; k++) sell(`reader-${k}`, k % 2 ? 'site-a' : 'site-b', vec);
    expect(q.status(id)!.state).toBe('done');
    const truth = new Map(inputs(12).map(x => [x.ref, vec(x.input)]));
    for (const r of q.results(id)) expect(r.output).toEqual(truth.get(r.ref));
  });

  it('paused jobs hand out no work', async () => {
    const { q } = setup();
    const { id } = (await q.createJob({ spec: example('embed-minilm'), inputs: inputs(3) })) as { id: string };
    q.setJobState(id, 'paused');
    expect(q.lease(laptop('a')).lease).toBeNull();
    q.setJobState(id, 'active');
    expect(q.lease(laptop('a')).lease).not.toBeNull();
  });
});

describe('fractional leases', () => {
  it('first lease is one task; a measured fast device gets more', async () => {
    const { q } = setup();
    const spec = example('embed-minilm');
    await q.createJob({ spec, inputs: inputs(100) });
    const first = q.lease(laptop('a'));
    expect(first.lease && first.tasks).toHaveLength(1);
    const fast = q.lease({ ...laptop('b'), rates: { [`${spec.model.sha256}|webgpu`]: 11.3 } });
    expect(fast.lease && fast.tasks).toHaveLength(32);
  });

  it('phones and tablets get shorter leases, and no jobs limited to computers', async () => {
    const { q } = setup();
    const spec = example('embed-minilm');
    const rates = { [`${spec.model.sha256}|webgpu`]: 11.3 };
    const phone = (who: string): LeaseRequest => ({ ...laptop(who), device: { ...laptop(who).device, mobile: true, cap: 10 }, rates });
    await q.createJob({ spec, inputs: inputs(100) });
    const l = q.lease(phone('p1'));
    expect(l.lease && l.tasks).toHaveLength(22); // 2 s of work instead of 5 (32, the most per lease)
    const { q: q2 } = setup();
    await q2.createJob({ spec: { ...spec, devices: 'computers' }, inputs: inputs(10) });
    expect(q2.lease(phone('p2')).lease).toBeNull();
    expect(q2.lease(laptop('c1')).lease).not.toBeNull();
    expect(q2.info()[0]).toMatchObject({ devices: 'computers' });
  });

  it('never sends a model the device cannot hold (NLLB to the laptop)', async () => {
    const { q } = setup();
    await q.createJob({ spec: example('translate-nllb-en-fr'), inputs: inputs(5) });
    const l = q.lease(laptop('a'));
    expect(l.lease).toBeNull();
  });

  it('picks the GPU when it fits, the CPU when it does not', async () => {
    const { q } = setup();
    await q.createJob({ spec: example('alt-text-vit-gpt2'), inputs: [{ ref: 'i', input: 'https://example.org/a.jpg' }] });
    const l = q.lease(laptop('a'));
    expect(l.lease && l.backend).toBe('wasm'); // the 961 MB GPU build is over the 320 MB budget
  });

  it('expired leases go back to the queue, and late results are refused', async () => {
    const { q, clock } = setup();
    await q.createJob({ spec: example('embed-minilm'), inputs: inputs(1) });
    const l = q.lease(laptop('slow'));
    expect(q.lease(laptop('other')).lease).toBeNull(); // the only task is out
    clock.advance(LEASE_TTL_SECONDS + 1);
    const again = q.lease(laptop('other'));
    expect(again.lease).not.toBeNull();
    if (l.lease) expect(q.submit({ site: 'demo', lease: l.lease, contributor: 'slow', busySeconds: 1, results: l.tasks.map(t => ({ id: t.id, output: vec(t.input) })) }))
      .toEqual({ accepted: 0, rejected: 1 });
  });

  it('refuses results for tasks outside the lease or from another key, and requeues errors', async () => {
    const { q } = setup();
    const { id } = (await q.createJob({ spec: example('embed-minilm'), inputs: inputs(2) })) as { id: string };
    const l = q.lease({ ...laptop('a'), rates: { [`${example('embed-minilm').model.sha256}|webgpu`]: 1 } });
    if (!l.lease) throw new Error('no lease');
    expect(q.submit({ site: 'demo', lease: l.lease, contributor: 'mallory', busySeconds: 1, results: [] })).toEqual({ accepted: 0, rejected: 0 });
    const r = q.submit({ site: 'demo', lease: l.lease, contributor: 'a', busySeconds: 1, results: [
      { id: l.tasks[0]!.id, error: 'out of memory' }, { id: 'made-up', output: [1] }
    ] });
    expect(r).toMatchObject({ accepted: 0, rejected: 2 });
    expect(q.status(id)).toMatchObject({ queued: 2, done: 0 });
  });

  it('rejects malformed outputs without storing them', async () => {
    const { q } = setup();
    const { id } = (await q.createJob({ spec: example('embed-minilm'), inputs: inputs(1) })) as { id: string };
    const l = q.lease(laptop('a'));
    if (!l.lease) throw new Error('no lease');
    expect(q.submit({ site: 'demo', lease: l.lease, contributor: 'a', busySeconds: 1, results: [{ id: l.tasks[0]!.id, output: 'not a vector' }] }).rejected).toBe(1);
    expect(q.status(id)!.done).toBe(0);
  });
});

describe('verification catches injected bad results (M2 gate)', () => {
  it('known answers: a cheater is banned and every unchecked result it gave is redone', async () => {
    // random() alternates 0.9 / 0.01: some tasks duplicated, and known answers appear in about half the leases.
    const { q } = setup([0.9, 0.01]);
    const spec = example('embed-minilm');
    const ins = inputs(30);
    const known = [{ input: 'The lighthouse keeper logged every ship.', expected: { webgpu: vec('The lighthouse keeper logged every ship.'), wasm: vec('The lighthouse keeper logged every ship.') } }];
    const { id } = (await q.createJob({ spec, inputs: ins, knownAnswers: known })) as { id: string };

    // The cheater works first and alone for a while.
    for (let k = 0; k < 10; k++) work(q, 'cheater', junk);
    expect(q.contributorInfo('cheater').banned).toBe(1);
    expect(q.lease(laptop('cheater')).lease).toBeNull();

    drain(q, [['alice', vec], ['bob', vec]]);
    expect(q.status(id)!.state).toBe('done');
    for (const r of q.results(id)) expect(r.output).toEqual(vec(ins[Number(r.ref.slice(1))]!.input));
  });

  it('duplicates: two honest results verify; a disagreeing cheater loses the tie-break and is banned', async () => {
    const { q } = setup([0]); // random() = 0 → every task duplicated, canaries never drawn (none exist)
    const spec = example('embed-minilm');
    const ins = inputs(6);
    const { id } = (await q.createJob({ spec, inputs: ins })) as { id: string };
    drain(q, [['cheater', junk], ['alice', vec], ['bob', vec]]);
    expect(q.contributorInfo('cheater').banned).toBe(1);
    expect(q.status(id)).toMatchObject({ state: 'done', done: 6, verified: 6 });
    for (const r of q.results(id)) expect(r.output).toEqual(vec(ins[Number(r.ref.slice(1))]!.input));
  });

  it('honest GPU and CPU embeddings agree within tolerance', async () => {
    const { q } = setup([0]);
    const { id } = (await q.createJob({ spec: example('embed-minilm'), inputs: inputs(3) })) as { id: string };
    const cpuish = (s: string) => vec(s).map((x, k) => x + (k % 2 ? 0.02 : -0.02)); // small numeric drift
    for (let r = 0; r < 20; r++) { work(q, 'gpu', vec, ['webgpu']); work(q, 'cpu', cpuish, ['wasm']); }
    expect(q.status(id)).toMatchObject({ done: 3, verified: 3 });
    expect(q.contributorInfo('cpu').strikes).toBe(0);
  });

  it('text duplicates are only compared within one backend', async () => {
    const { q } = setup([0]);
    const { id } = (await q.createJob({ spec: example('translate-opus-en-fr'), inputs: [{ ref: 'a', input: 'Hello there.' }] })) as { id: string };
    const big = (who: string, backends: Backend[]): LeaseRequest => ({ ...laptop(who, backends), device: { ...laptop(who, backends).device, downloadBudgetMB: 1000 } });
    const answer = (req: LeaseRequest, text: string) => {
      const l = q.lease(req);
      if (!l.lease) return null;
      q.submit({ site: 'demo', lease: l.lease, contributor: req.contributor, busySeconds: 1, results: l.tasks.map(t => ({ id: t.id, output: text })) });
      return l.backend;
    };
    expect(answer(big('gpu1', ['webgpu']), 'Bonjour.')).toBe('webgpu');
    expect(answer(big('cpu1', ['wasm']), 'Salut.')).toBeNull(); // CPU text is not compared with GPU text
    expect(answer(big('gpu2', ['webgpu']), 'Bonjour.')).toBe('webgpu');
    expect(q.status(id)).toMatchObject({ done: 1, verified: 1 });
  });
});

describe('fresh keys buy a cheater nothing', () => {
  const known = (t: string) => ({ input: t, expected: { webgpu: vec(t), wasm: vec(t) } });

  it('a new key meets a known answer in its first lease', async () => {
    const { q } = setup([0.99], 20); // random never draws a known answer on its own
    await q.createJob({ spec: example('embed-minilm'), inputs: inputs(5), knownAnswers: [known('A heron waited by the reeds.')] });
    work(q, 'fresh', junk);
    expect(q.contributorInfo('fresh').banned).toBe(1);
  });

  it("a new key's results wait for an agreeing second result", async () => {
    const { q } = setup([0.99], 20); // no planned duplicates
    const { id } = (await q.createJob({ spec: example('embed-minilm'), inputs: inputs(3) })) as { id: string };
    for (let k = 0; k < 3; k++) work(q, 'fresh1', junk);
    for (let k = 0; k < 3; k++) work(q, 'fresh2', vec);
    expect(q.status(id)!.done).toBe(0); // they disagree: nothing published
    drain(q, [['alice', vec]]);
    expect(q.status(id)).toMatchObject({ done: 3, verified: 3 });
    for (const r of q.results(id)) expect(r.output).toEqual(vec(inputs(3)[Number(r.ref.slice(1))]!.input));
  });

  it('lists what runs on the site for the consent banner', async () => {
    const { q } = setup();
    await q.createJob({ spec: example('embed-minilm'), inputs: inputs(2) });
    expect(q.info()).toEqual([expect.objectContaining({ name: 'embed-minilm', task: 'feature-extraction', preset: 'embed',
      model: 'Xenova/all-MiniLM-L6-v2', tasks: 2, done: 0, dtype: { webgpu: 'fp32', wasm: 'q8' }, bytes: example('embed-minilm').model.bytes })]);
  });
});

describe('failing tasks', () => {
  it('rejects runaway transcripts and gives a task up after repeated failures, so the job can finish', async () => {
    const { MAX_FAILURES } = await import('../src/queue.ts');
    const spec = JSON.parse(readFileSync(join(import.meta.dirname, '../../../packages/spec/examples/transcribe-whisper-tiny-en.job.json'), 'utf8'));
    const q = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    const { id } = (await q.createJob({ spec, inputs: [{ ref: 'https://example.org/a.mp3', input: 'https://example.org/a.mp3' }] })) as { id: string };
    const dev = { backends: ['webgpu' as const], cap: 30, memoryGB: 8, shaderF16: true };
    for (let k = 0; k < MAX_FAILURES; k++) {
      const l = q.lease({ site: 's', contributor: `c${k}`.padEnd(16, '0'), device: dev });
      if (l.lease === null) throw new Error(`no lease at attempt ${k}`);
      const out = q.submit({ site: 's', lease: l.lease, contributor: `c${k}`.padEnd(16, '0'), busySeconds: 1, results: [{ id: l.tasks[0]!.id, output: 'the the the the the the the the' }] });
      expect(out.accepted).toBe(0);
    }
    expect(q.status(id)).toMatchObject({ state: 'done', failed: 1, done: 0 });
  });
});

describe('crowd-voted transcription', () => {
  const crowdJob = () => {
    const spec = example('transcribe-moonshine-tiny');
    const alt = example('transcribe-whisper-tiny-en');
    spec.alternates = [{ model: alt.model, params: alt.params, weight: 0.86 }];
    spec.verification = { ...spec.verification, crowd: 3 };
    return { spec, alt };
  };
  const dev = (cached?: string[]) => ({ backends: ['webgpu' as const], cap: 30, memoryGB: 8, shaderF16: true, ...(cached ? { cachedModels: cached } : {}) });
  const said = 'the old castle stood in a thick wood';

  it('gives each browser the best model that fits, a cached one first', async () => {
    const { spec, alt } = crowdJob();
    const q = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    await q.createJob({ spec, inputs: [{ ref: 'a', input: 'https://example.org/a.mp3#t=0,30' }, { ref: 'b', input: 'https://example.org/b.mp3#t=0,30' }] });
    expect((q.lease({ site: 's', contributor: 'a'.repeat(16), device: dev() }) as any).job?.model.id).toBe(spec.model.id);
    expect((q.lease({ site: 's', contributor: 'b'.repeat(16), device: dev([alt.model.id]) }) as any).job?.model.id).toBe(alt.model.id);
  });

  it('asks a different model for the next vote on the same window', async () => {
    const { spec, alt } = crowdJob();
    const q = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    await q.createJob({ spec, inputs: [{ ref: 'a', input: 'https://example.org/a.mp3#t=0,30' }] });
    const who = (k: string) => k.repeat(16);
    const l1 = q.lease({ site: 's', contributor: who('a'), device: dev() }) as any;
    expect(l1.job.model.id).toBe(spec.model.id);
    q.submit({ site: 's', lease: l1.lease, contributor: who('a'), busySeconds: 1, results: [{ id: l1.tasks[0].id, output: said }] });
    const l2 = q.lease({ site: 's', contributor: who('b'), device: dev() }) as any;
    expect(l2.job.model.id).toBe(alt.model.id);
  });

  it('waits for three votes, outvotes a cheater and asks for one more', async () => {
    const { spec } = crowdJob();
    const q = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    const { id } = (await q.createJob({ spec, inputs: [{ ref: 'ep1', input: 'https://example.org/a.mp3#t=0,30' }] })) as { id: string };
    const vote = (who: string, text: string) => {
      const l = q.lease({ site: 's', contributor: who.padEnd(16, '0'), device: dev() });
      if (!l.lease) throw new Error('no lease for ' + who);
      q.submit({ site: 's', lease: l.lease, contributor: who.padEnd(16, '0'), busySeconds: 1, results: [{ id: l.tasks[0]!.id, output: text }] });
    };
    vote('ann', said);
    vote('bob', 'the old castle stood in a thick would');
    expect(q.status(id)).toMatchObject({ done: 0 });
    vote('eve', 'buy cheap watches at our online shop today');
    expect(q.status(id)).toMatchObject({ done: 0 }); // eve was an outlier: one more vote
    vote('cat', said);
    expect(q.status(id)).toMatchObject({ state: 'done', done: 1 });
    expect(q.results(id)[0]!).toMatchObject({ output: said, verified: true });
  });
});

describe('crowd outliers over time', () => {
  it('bans a browser that keeps being outvoted, not one outvoted once', async () => {
    const spec = example('transcribe-moonshine-tiny');
    spec.verification = { ...spec.verification, crowd: 3 };
    const q = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    const n = 6;
    await q.createJob({ spec, inputs: Array.from({ length: n }, (_, k) => ({ ref: `e${k}`, input: `https://example.org/e${k}.mp3#t=0,30` })) });
    const dev = { backends: ['webgpu' as const], cap: 30, memoryGB: 8, shaderF16: true };
    const said = (k: number) => `episode ${k} the old castle stood in a thick wood near the river`;
    const answer = (who: string, cheat: boolean) => {
      const l = q.lease({ site: 's', contributor: who, device: dev }) as any;
      if (!l.lease) return false;
      q.submit({ site: 's', lease: l.lease, contributor: who, busySeconds: 1,
        results: l.tasks.map((t: any) => ({ id: t.id, output: cheat ? 'buy cheap watches online today and save money now' : said(Number(/e(\d)/.exec(t.input)![1])) })) });
      return true;
    };
    for (let r = 0; r < 20; r++) { answer('m'.repeat(16), true); for (const h of ['a', 'b', 'c', 'd']) answer(h.repeat(16), false); }
    expect(q.lease({ site: 's', contributor: 'm'.repeat(16), device: dev })).toMatchObject({ lease: null });
    expect((q as any).contributor('a'.repeat(16)).banned).toBeFalsy();
  });
});

describe('overview (dashboard)', () => {
  it('lists running jobs with progress and the last finished ones, through the jobs_state index', async () => {
    const { q } = setup();
    const a = await q.createJob({ spec: example('embed-minilm'), inputs: inputs(3) });
    const b = await q.createJob({ spec: example('embed-minilm'), inputs: inputs(2) });
    if (!('id' in a) || !('id' in b)) throw new Error('job');
    q.setJobState(b.id, 'paused');
    const o = q.overview();
    expect(o.running.map(j => [j.id, j.state, j.kind, j.tasks])).toEqual(expect.arrayContaining([[a.id, 'active', 'search', 3], [b.id, 'paused', 'search', 2]]));
    expect(o.finished).toEqual([]);
    q.setJobState(b.id, 'cancelled');
    expect(q.overview().running.map(j => j.id)).toEqual([a.id]);
  });
});

