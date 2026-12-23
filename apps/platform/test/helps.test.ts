import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { JobSpec, LeaseRequest } from '@pagewatt/spec';
import { HELPS } from '../src/own-pages.ts';
import { Queue, type Sql } from '../src/queue.ts';

const example = (name: string): JobSpec =>
  JSON.parse(readFileSync(join(import.meta.dirname, '../../../packages/spec/examples', name + '.job.json'), 'utf8'));
function memorySql(): Sql {
  const db = new DatabaseSync(':memory:');
  return { exec(q, ...p) { const st = db.prepare(q); return (/^\s*SELECT/i.test(q) ? st.all(...p) : (st.run(...p), [])) as any[]; } };
}
const reader: LeaseRequest = { site: 'pagewatt-com', contributor: 'reader-of-pagewatt-com', device: { backends: ['webgpu'], cap: 20, memoryGB: 8, shaderF16: true } };
const inputs = [{ ref: 'https://example.org/a', input: 'A short public text about lighthouses and harbors.' }];

describe("PageWatt's own website helps its demo sites", () => {
  it('takes only the jobs the demo site lists for its own readers (what the banner named)', async () => {
    expect(HELPS['pagewatt-com']).toEqual(['artworks-pagewatt-com', 'space-images-pagewatt-com']);
    const q = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    await q.createJob({ spec: { ...example('embed-minilm'), name: 'market-only', modes: ['market'] }, inputs });
    expect(q.lease(reader, { via: 'pagewatt-com', mode: 'platform', ownOnly: true }).lease).toBeNull();
    await q.createJob({ spec: { ...example('embed-minilm'), name: 'own-work', modes: ['own'] }, inputs });
    const l = q.lease(reader, { via: 'pagewatt-com', mode: 'platform', ownOnly: true });
    if (l.lease === null) throw new Error('no lease');
    expect(l.mode).toBe('platform');
    expect(q.info().map(j => j.name)).toEqual(['own-work']);
  });
});
