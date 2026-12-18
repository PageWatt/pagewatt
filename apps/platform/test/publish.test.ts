import { describe, expect, it } from 'vitest';
import { gunzipSync } from 'node:zlib';
import { publishCauses, publications } from '../src/publish.ts';
import { memoryD1, sqlite } from './helpers.ts';

function env(keys = true, done = 2) {
  const stub = {
    jobs: async () => [{ id: 'j1', name: 'open-books-index', state: 'active', tasks: 3, done }],
    catalog: async () => [{ ref: 'b#0', title: 'Alice', url: 'https://www.gutenberg.org/ebooks/11', text: 'Down the rabbit hole.' }, { ref: 'b#1', title: 'Alice', url: 'https://www.gutenberg.org/ebooks/11', text: 'The pool of tears.' }],
    results: async (_: string, after: number) => after >= 0 ? [] : [{ seq: 0, ref: 'b#0', output: [0.1, 0.2], verified: true }, { seq: 1, ref: 'b#1', output: [0.3, 0.4], verified: false }]
  };
  return { DB: memoryD1(sqlite()), SITES: { idFromName: (n: string) => n, get: () => stub }, ...(keys ? { IA_ACCESS_KEY: 'ak', IA_SECRET_KEY: 'sk' } : {}) } as any;
}

describe('publishing causes to the Internet Archive', () => {
  it('does nothing without keys, and says so', async () => {
    const calls: string[] = [];
    const r = await publishCauses(env(false), 0, (async (u: string) => { calls.push(u); return new Response(''); }) as any);
    expect(r[0]!.result).toMatch(/not configured/);
    expect(calls).toEqual([]);
  });

  it('uploads one gzipped JSON Lines file per job, CC0, then skips it until more work is done', async () => {
    const e = env();
    const sent: Array<{ url: string; init: RequestInit }> = [];
    const fake = (async (url: string, init: RequestInit) => { sent.push({ url, init }); return new Response(''); }) as any;
    const r = await publishCauses(e, 1000, fake);
    expect(r).toEqual([{ job: 'j1', result: expect.stringMatching(/^published 2 passages/) }]);
    expect(sent[0]!.url).toBe('https://s3.us.archive.org/pagewatt-open-books-index/open-books-index.jsonl.gz');
    const h = sent[0]!.init.headers as Record<string, string>;
    expect(h.authorization).toBe('LOW ak:sk');
    expect(h['x-archive-meta-licenseurl']).toContain('publicdomain/zero');
    const lines = gunzipSync(sent[0]!.init.body as Uint8Array).toString().trim().split('\n').map(l => JSON.parse(l));
    expect(lines[0]).toEqual({ ref: 'b#0', title: 'Alice', source: 'https://www.gutenberg.org/ebooks/11', text: 'Down the rabbit hole.', vector: [0.1, 0.2], checkedTwice: true });
    expect(await publishCauses(e, 2000, fake)).toEqual([{ job: 'j1', result: 'unchanged' }]);
    const p = await publications(e, { 'cause-open-books': ['j1'] });
    expect(p['cause-open-books']).toMatchObject({ configured: true, itemUrl: 'https://archive.org/details/pagewatt-open-books-index', files: [{ name: 'open-books-index.jsonl.gz', done: 2, at: 1000 }] });
  });
});
