import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { decodeGenerateInput, PROMPT_TEMPLATES, type JobSpec } from '@pagewatt/spec';
import { Queue, type Sql } from '../src/queue.ts';
import { promptSpec, readDraft } from '../src/prompts.ts';

const example = (name: string): JobSpec =>
  JSON.parse(readFileSync(join(import.meta.dirname, '../../../packages/spec/examples', name + '.job.json'), 'utf8'));
function memorySql(): Sql {
  const db = new DatabaseSync(':memory:');
  return { exec(q, ...p) { const st = db.prepare(q); return (/^\s*SELECT/i.test(q) ? st.all(...p) : (st.run(...p), [])) as any[]; } };
}
// A GPU with 16-bit math and the default download budget: the 0.5B model (290 MB) fits, the 1.5B rung (880 MB) does not.
const device = (more: Record<string, unknown> = {}) => ({ backends: ['webgpu' as const], cap: 30, memoryGB: 8, shaderF16: true, ...more });
const BIG = { downloadBudgetMB: 1000 };
const lease = (q: Queue, who: string, more: Record<string, unknown> = {}) => q.lease({ site: 't', contributor: who.padEnd(16, '0'), device: device(more) });

describe('prompt jobs in the queue', () => {
  it('runs on WebLLM: the 0.5B model for any GPU with 16-bit math, the 1.5B rung for devices that fit it', async () => {
    const q = new Queue(memorySql(), () => 1e6, () => 0.99, 0);
    await q.createJob({ spec: example('classify-qwen2.5-0.5b'), inputs: [
      { ref: 'https://a.example/x', input: 'About stars.', title: 'Stars', url: 'https://a.example/x' },
      { ref: 'https://a.example/y', input: 'About kings.', title: 'Kings', url: 'https://a.example/y' }] });
    expect(lease(q, 'a', { shaderF16: false }).lease).toBeNull();
    const l = lease(q, 'a');
    expect(l.lease).not.toBeNull();
    if (!l.lease) return;
    expect(l.job.runtime).toBe('webllm@0.2');
    expect(l.job.model.id).toBe('mlc-ai/Qwen2.5-0.5B-Instruct-q4f16_1-MLC');
    expect(decodeGenerateInput(l.tasks[0]!.input)).toEqual({ text: 'About stars.', title: 'Stars', url: 'https://a.example/x' });
    const b = lease(q, 'b', BIG);
    expect(b.lease && b.job.model.id).toBe('mlc-ai/Qwen2.5-1.5B-Instruct-q4f16_1-MLC');
  });

  it('checks a duplicate against a second result of the same model', async () => {
    const q = new Queue(memorySql(), () => 1e6, () => 0, 0); // every task duplicated
    const { id } = await q.createJob({ spec: example('classify-qwen2.5-0.5b'), inputs: [{ ref: 'r0', input: 'About stars.' }] }) as { id: string };
    const answer = (who: string, output: unknown, more: Record<string, unknown> = {}) => {
      const l = lease(q, who, more);
      if (!l.lease) return null;
      return q.submit({ site: 't', lease: l.lease, contributor: who.padEnd(16, '0'), busySeconds: 1, results: l.tasks.filter(t => t.input === 'About stars.').map(t => ({ id: t.id, output })) });
    };
    expect(answer('a', 'science', BIG)).toMatchObject({ accepted: 1 }); // 1.5B
    expect(answer('b', 'history')).toBeNull(); // a 0.5B device is not asked to check a 1.5B answer
    expect(answer('c', 'science', BIG)).toMatchObject({ accepted: 1 });
    expect(q.results(id)).toEqual([expect.objectContaining({ output: 'science', verified: true })]);
  });

  it('refuses labels outside the set and JSON that breaks the schema; duplicates compare per mode', async () => {
    let i = 0;
    const q = new Queue(memorySql(), () => 1e6, () => [0, 0.99][i++ % 2]!, 0); // first task duplicated
    const { id } = await q.createJob({ spec: example('classify-qwen2.5-0.5b'), inputs: [{ ref: 'r0', input: 'About stars.' }] }) as { id: string };
    const answer = (who: string, output: unknown) => {
      const l = lease(q, who);
      if (!l.lease) return null;
      return q.submit({ site: 't', lease: l.lease, contributor: who.padEnd(16, '0'), busySeconds: 1, results: l.tasks.map(t => ({ id: t.id, output })) });
    };
    expect(answer('a', 'Science')).toMatchObject({ accepted: 0, rejected: 1 }); // not the exact label
    expect(answer('b', 'science')).toMatchObject({ accepted: 1 });
    expect(answer('c', 'science')).toMatchObject({ accepted: 1 });
    expect(q.results(id)).toEqual([expect.objectContaining({ output: 'science', verified: true })]);

    const j = await q.createJob({ spec: example('extract-qwen2.5-0.5b'), inputs: [{ ref: 'r1', input: 'Text.' }] }) as { id: string };
    const bad = answer('d', { meta_description: 'x', language: 'xx', topics: [] });
    expect(bad).toMatchObject({ rejected: 1 });
    expect(j.id).toBeTruthy();
  });
});

describe('templates and drafts', () => {
  it('every built-in template makes a valid spec for both models', () => {
    for (const t of PROMPT_TEMPLATES) for (const model of ['qwen2.5-0.5b', 'qwen2.5-1.5b'] as const)
      expect(promptSpec({ ...t.draft, model }, { type: 'sitemap', url: 'https://a.example/sitemap.xml', extract: 'main-text' }).errors).toEqual([]);
  });
  it('reads drafts from untrusted JSON', () => {
    expect(readDraft({ prompt: 'x', output: 'code' })).toBeNull();
    expect(readDraft({ prompt: 'Sum up {text}', output: 'json', schema: { type: 'object', properties: { a: { type: 'string' } } }, model: 'evil' }))
      .toMatchObject({ model: 'qwen2.5-0.5b', schema: '{"type":"object","properties":{"a":{"type":"string"}}}' });
  });
});

describe('perpetual (watched) sitemap jobs', () => {
  it('re-reads the sitemap after the interval and adds tasks only for new or changed pages', async () => {
    let now = 1e9;
    const site: Record<string, string> = {
      'https://tales.example/sitemap.xml': '<urlset><url><loc>https://tales.example/a</loc><lastmod>2026-01-01</lastmod></url><url><loc>https://tales.example/b</loc></url></urlset>',
      'https://tales.example/a': '<html><title>A</title><body><p>A fox saw some grapes hanging high on a vine and wanted them badly.</p></body></html>',
      'https://tales.example/b': '<html><title>B</title><body><p>A crow found a piece of cheese and sat in a tree to eat it slowly.</p></body></html>'
    };
    const fetchText = async (u: string) => site[u] ?? null;
    const q = new Queue(memorySql(), () => now, () => 0.99, 0);
    expect(await q.createSitemapJob(example('embed-minilm'), 'https://tales.example/sitemap.xml', 'tales.example', 1)).toHaveProperty('errors');
    const { id } = await q.createSitemapJob(example('embed-minilm'), 'https://tales.example/sitemap.xml', 'tales.example', 24) as { id: string };
    while (await q.crawlStep(fetchText)) { /* read */ }
    expect(q.status(id)).toMatchObject({ state: 'active', tasks: 2, watch: { everyHours: 24 } });

    expect(q.dueWatches()).toBe(false); // not yet
    now += 25 * 3600_000;
    // b changes; a keeps its lastmod (not even fetched); c is new.
    site['https://tales.example/b'] = site['https://tales.example/b']!.replace('cheese', 'bread');
    site['https://tales.example/c'] = '<html><title>C</title><body><p>A tortoise challenged a hare to a race along the dusty country road.</p></body></html>';
    site['https://tales.example/sitemap.xml'] = site['https://tales.example/sitemap.xml']!.replace('</urlset>', '<url><loc>https://tales.example/c</loc></url></urlset>');
    expect(q.dueWatches()).toBe(true);
    while (await q.crawlStep(fetchText)) { /* read */ }
    expect(q.status(id)!.tasks).toBe(4);

    // Nothing changed: no new tasks.
    now += 25 * 3600_000;
    expect(q.dueWatches()).toBe(true);
    while (await q.crawlStep(fetchText)) { /* read */ }
    expect(q.status(id)!.tasks).toBe(4);
  });
});
