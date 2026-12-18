import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { JobSpec } from '@pagewatt/spec';
import { MAX_FAILURES, Queue, type Sql } from '../src/queue.ts';
import { altTextExport } from '../src/images.ts';

const example = (name: string): JobSpec =>
  JSON.parse(readFileSync(join(import.meta.dirname, '../../../packages/spec/examples', name + '.job.json'), 'utf8'));
function memorySql(): Sql {
  const db = new DatabaseSync(':memory:');
  return { exec(q, ...p) { const st = db.prepare(q); return (/^\s*SELECT/i.test(q) ? st.all(...p) : (st.run(...p), [])) as any[]; } };
}
const dev = { backends: ['webgpu' as const], cap: 30, memoryGB: 8, shaderF16: true };
const key = (k: string) => k.padEnd(16, '0');

const SITE = {
  'https://example.org/sitemap.xml': '<urlset><url><loc>https://example.org/a</loc></url><url><loc>https://example.org/b</loc></url></urlset>',
  'https://example.org/a': '<html><title>Page A</title><body><main><h1>Harbor</h1><img src="/img/harbor.jpg"><img src="/img/logo.png" alt="Example logo"><img src="/img/rule.png" alt=""></main></body></html>',
  'https://example.org/b': '<html><title>Page B</title><body><main><img src="https://example.org/img/harbor.jpg"><img src="https://cdn.example.net/boat.webp"></main></body></html>'
} as Record<string, string>;
const fetchText = async (u: string) => SITE[u] ?? null;

function altSpec() {
  const spec = example('alt-text-florence2');
  spec.source = { type: 'sitemap', url: 'https://example.org/sitemap.xml', extract: 'images' };
  return spec;
}

describe('sitemap image jobs', () => {
  it('make one task per public image, once, and can keep only images with no alt attribute', async () => {
    const q = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    const all = (await q.createSitemapJob(altSpec(), 'https://example.org/sitemap.xml', 'example.org')) as { id: string };
    const missing = (await q.createSitemapJob(altSpec(), 'https://example.org/sitemap.xml', 'example.org', undefined, { onlyMissingAlt: true })) as { id: string };
    while (await q.crawlStep(fetchText)) { /* read */ }
    expect(q.status(all.id)).toMatchObject({ state: 'active', tasks: 4 });
    // harbor.jpg (no alt, on two pages) and boat.webp (no alt). alt="" is decorative on purpose: left alone.
    expect(q.status(missing.id)).toMatchObject({ state: 'active', tasks: 2 });
  });

  it('refuse a sitemap image job without extract "images"', async () => {
    const q = new Queue(memorySql());
    const spec = example('alt-text-florence2');
    expect(await q.createSitemapJob(spec, 'https://example.org/sitemap.xml', 'example.org')).toMatchObject({ errors: [expect.stringMatching(/extract/)] });
  });
});

describe('image results', () => {
  it('give up unreadable images with the reason, and export alt text', async () => {
    const q = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    const { id } = (await q.createSitemapJob(altSpec(), 'https://example.org/sitemap.xml', 'example.org', undefined, { onlyMissingAlt: true })) as { id: string };
    while (await q.crawlStep(fetchText)) { /* read */ }
    for (let k = 0; k < MAX_FAILURES + 1; k++) {
      const l = q.lease({ site: 's', contributor: key(`c${k}`), device: dev });
      if (l.lease === null) break;
      q.submit({ site: 's', lease: l.lease, contributor: key(`c${k}`), busySeconds: 1, results: l.tasks.map(t => t.input.includes('cdn.')
        ? { id: t.id, error: 'skipped: the image server does not allow cross-origin reads (CORS) or is unreachable' }
        : { id: t.id, output: 'A harbor with fishing boats at dusk.' }) });
    }
    expect(q.status(id)).toMatchObject({ state: 'done', done: 1, failed: 1 });
    expect(q.skipped(id)).toEqual([{ ref: 'https://cdn.example.net/boat.webp', input: 'https://cdn.example.net/boat.webp', reason: expect.stringMatching(/CORS/) }]);
    const out = altTextExport(id, altSpec(), q.results(id, -1, 1000), q.sources(id, -1, 1000), q.skipped(id), new Date(0));
    expect(out).toMatchObject({
      variant: 'short',
      images: { 'https://example.org/img/harbor.jpg': { alt: 'A harbor with fishing boats at dusk.', page: 'https://example.org/a', verified: false } },
      skipped: { 'https://cdn.example.net/boat.webp': expect.stringMatching(/CORS/) }
    });
  });

  it('compare OCR results by character error rate', async () => {
    const q = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    const spec = example('ocr-florence2');
    spec.verification = { ...spec.verification, duplicate_rate: 1 };
    const { id } = (await q.createJob({ spec, inputs: [{ ref: 'p1', input: 'https://example.org/scan/1.jpg' }] })) as { id: string };
    const answers = ['It was the best of times, it was the worst of times', 'It was the best of tirnes, it was the worst of times'];
    answers.forEach((a, k) => {
      const l = q.lease({ site: 's', contributor: key(`o${k}`), device: dev });
      if (l.lease === null) throw new Error('no lease');
      q.submit({ site: 's', lease: l.lease, contributor: key(`o${k}`), busySeconds: 1, results: [{ id: l.tasks[0]!.id, output: a }] });
    });
    // 2 characters in 51 differ (4%): agreement under the 15% tolerance, though 1 word in 12 differs.
    expect(q.status(id)).toMatchObject({ state: 'done', verified: 1 });
  });
});
