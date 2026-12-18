import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { ESTIMATE_MIN_TASKS, REFERENCE_SPEEDS, referenceSpeed, setEstimatedSpeeds, type HfPathInfo, type JobSpec } from '@pagewatt/spec';
import { modelProblems, modelRoutes, recordSpeedSample, refreshSpeeds, resolvePick } from '../src/models.ts';
import { promptSpecAsync, readDraft } from '../src/prompts.ts';
import { Queue, type Sql } from '../src/queue.ts';
import { memoryD1 } from './helpers.ts';

const REV = 'b'.repeat(40);
const example = (name: string): JobSpec =>
  JSON.parse(readFileSync(join(import.meta.dirname, '../../../packages/spec/examples', name + '.job.json'), 'utf8'));

/** Fake Hugging Face: one GGUF repo per id, with the given tags. */
function hf(tags: Record<string, string[]>) {
  const tree: HfPathInfo[] = [{ type: 'file', path: 'chat-Q4_K_M.gguf', size: 250e6, lfs: { oid: 'c'.repeat(64), size: 250e6 } }];
  let calls = 0;
  const f = async (url: string) => {
    calls++;
    const id = Object.keys(tags).find(i => url.includes(`/api/models/${i}/`));
    if (!id) return new Response('no', { status: 404 });
    if (url.includes('/revision/')) return Response.json({ id, sha: REV, tags: tags[id] });
    return Response.json(tree);
  };
  return { f, calls: () => calls };
}

describe('model picks on the platform', () => {
  it('resolves a GGUF pick into a pinned wllama model', async () => {
    const { f } = hf({ 'acme/chat-GGUF': ['gguf', 'license:apache-2.0'] });
    const res = await modelRoutes(new Request('https://x/v1/models/resolve', { method: 'POST', body: JSON.stringify({ id: 'acme/chat-GGUF' }) }), {} as any, ['v1', 'models', 'resolve'], f);
    expect(res.status).toBe(200);
    const r = await res.json() as any;
    expect(r.runtime).toBe('wllama@4');
    expect(r.model.revision).toBe(REV);
    expect(r.variant.reach).toBe('any');
  });

  it('refuses repos with custom code', async () => {
    const { f } = hf({ 'acme/odd-GGUF': ['gguf', 'custom_code'] });
    await expect(resolvePick({ id: 'acme/odd-GGUF' }, f)).rejects.toThrow(/trust_remote_code/);
  });

  it('builds a prompt job from a draft with a model pick (resolved server-side)', async () => {
    const { f } = hf({ 'acme/chat2-GGUF': ['gguf', 'license:mit'] });
    const draft = readDraft({ prompt: 'Summarize {text}', output: 'text', hfModel: { id: 'acme/chat2-GGUF', variant: 'chat-Q4_K_M.gguf' } })!;
    const { spec, errors } = await promptSpecAsync(draft, { type: 'urls', urls: ['https://a.example/'] }, f);
    expect(errors).toEqual([]);
    expect(spec.runtime).toBe('wllama@4');
    expect(spec.preset).toBe('generate');
  });

  it('checks foreign model blocks against Hugging Face; non-commercial licenses cannot do market work', async () => {
    const { f } = hf({ 'acme/nc-GGUF': ['gguf', 'license:cc-by-nc-4.0'] });
    const r = await resolveModelFresh('acme/nc-GGUF', f);
    const job: JobSpec = { ...example('generate-qwen2.5-0.5b'), runtime: 'wllama@4', model: r.model, modes: ['market'] };
    // resolvePick trusted it; a different sha256 (someone else's block) is verified and refused for the market
    const foreign = { ...job, model: { ...job.model, sha256: 'd'.repeat(64) } };
    expect((await modelProblems(foreign, f)).join()).toMatch(/non-commercial/);
    expect(await modelProblems({ ...foreign, modes: ['own'], model: { ...foreign.model, sha256: 'e'.repeat(64) } }, f)).toEqual([]);
    expect(await modelProblems(example('embed-minilm'), async () => { throw new Error('no network for known models'); })).toEqual([]);
  });
});

async function resolveModelFresh(id: string, f: (u: string) => Promise<Response>) { return resolvePick({ id }, f); }

describe('estimated speeds', () => {
  function memorySql(): Sql {
    const db = new DatabaseSync(':memory:');
    return { exec(q, ...p) { const st = db.prepare(q); return (/^\s*SELECT/i.test(q) ? st.all(...p) : (st.run(...p), [])) as any[]; } };
  }
  it('samples unmeasured models on submit, and prices them once enough tasks are in', async () => {
    // A real pinned model, its bench speed removed for the test.
    const spec: JobSpec = { ...example('sentiment-distilbert'), source: { type: 'urls', urls: ['https://a.example/x'] } };
    const saved = REFERENCE_SPEEDS[spec.model.sha256]!;
    delete REFERENCE_SPEEDS[spec.model.sha256];
    try {
    expect(referenceSpeed(spec)).toBeUndefined();
    const q = new Queue(memorySql(), () => 1e6, () => 0.99, 0);
    await q.createJob({ spec, inputs: [{ ref: 'https://a.example/x', input: 'About stars.', title: 'Stars', url: 'https://a.example/x' }] });
    const l = q.lease({ site: 't', contributor: 'a'.padEnd(16, '0'), device: { backends: ['webgpu'], cap: 30, memoryGB: 8, shaderF16: true, cachedModels: [spec.model.id] } });
    if (!l.lease) throw new Error('no lease ' + JSON.stringify(l));
    const out = q.submit({ site: 't', lease: l.lease, contributor: 'a'.padEnd(16, '0'), busySeconds: 2, results: l.tasks.map(t => ({ id: t.id, output: [{ label: 'POSITIVE', score: 0.9 }] })) });
    expect(out.settlement?.sample?.units).toBeGreaterThan(0);

    const db = memoryD1();
    await recordSpeedSample(db, { ...out.settlement!.sample!, seconds: 2, tasks: ESTIMATE_MIN_TASKS });
    await refreshSpeeds(db, 1e12);
    expect(referenceSpeed(spec)?.estimated).toBe(true);
    } finally { REFERENCE_SPEEDS[spec.model.sha256] = saved; setEstimatedSpeeds({}); }
  });
});
