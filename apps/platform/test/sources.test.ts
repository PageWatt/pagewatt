// Buyer orders reading their inputs from a source (OrderSource): sitemap, URLs or a list file, any public
// https URL, held until the order's bid is placed.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { orderProblems, sourceProblems, type JobSpec } from '@pagewatt/spec';
import { Queue, type Sql } from '../src/queue.ts';

const example = (name: string): JobSpec =>
  JSON.parse(readFileSync(join(import.meta.dirname, '../../../packages/spec/examples', name + '.job.json'), 'utf8'));
function memorySql(): Sql {
  const db = new DatabaseSync(':memory:');
  return { exec(q, ...p) { const st = db.prepare(q); return (/^\s*SELECT/i.test(q) ? st.all(...p) : (st.run(...p), [])) as any[]; } };
}
const page = (title: string, text: string) => `<html><title>${title}</title><body><main><p>${text}</p></main></body></html>`;
const WEB: Record<string, string> = {
  'https://news.example.com/sitemap.xml': '<urlset><url><loc>https://news.example.com/a</loc></url><url><loc>https://other.example.net/b</loc></url><url><loc>http://news.example.com/plain</loc></url><url><loc>https://10.0.0.1/inside</loc></url></urlset>',
  'https://news.example.com/a': page('A', 'The harbor reopened on Monday after the storm passed through the bay.'),
  'https://other.example.net/b': page('B', 'Ferries resumed their normal schedule across the strait this week.'),
  'https://data.example.org/pages.txt': '# pages to embed\nhttps://news.example.com/a\n\nhttps://other.example.net/b\nnot a url\n',
  'https://data.example.org/items.jsonl': '{"ref":"https://news.example.com/a","input":"Text the buyer extracted from page A."}\n{"url":"https://other.example.net/b"}\n{"ref":"http://insecure.example/x","input":"refused: not https"}\nnot json\n'
};
const fetchText = async (u: string) => WEB[u.split('#')[0]!] ?? null;
const read = async (q: Queue) => { while (await q.crawlStep(fetchText)) { /* read */ } };
const inputs = (q: Queue, id: string) => (q as unknown as { sql: Sql }).sql.exec<{ ref: string; input: string }>(`SELECT ref, input FROM tasks WHERE job = ? AND kind = 'work' ORDER BY seq`, id);

describe('order sources', () => {
  it('checks their shape: public https URLs only', () => {
    expect(sourceProblems({ type: 'sitemap', url: 'https://news.example.com/sitemap.xml' })).toEqual([]);
    expect(sourceProblems({ type: 'sitemap', url: 'http://news.example.com/sitemap.xml' })).toHaveLength(1);
    expect(sourceProblems({ type: 'urls', urls: ['https://a.example/x', 'https://localhost/y'] })).toEqual(['from.urls[1]: a public https URL']);
    expect(sourceProblems({ type: 'list', url: 'https://data.example.org/x', format: 'csv' })).toHaveLength(1);
    const order = { v: 1, kid: 'k', created: new Date().toISOString(), job: {}, bid: { usdPerHour: 0.1, budgetUsd: 5 } };
    expect(orderProblems({ ...order, inputs: [], from: { type: 'urls', urls: ['https://a.example/x'] } })).toEqual([]);
    expect(orderProblems({ ...order, inputs: [{ ref: 'https://a.example/x', input: 'x' }], from: { type: 'urls', urls: ['https://a.example/x'] } })).toHaveLength(1);
    expect(orderProblems({ ...order, inputs: [] })[0]).toMatch(/from/);
  });

  it('reads a sitemap on any public host, skipping non-https and private addresses, then waits for its bid', async () => {
    const q = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    const out = q.createSourceJob(example('embed-minilm'), { type: 'sitemap', url: 'https://news.example.com/sitemap.xml' }) as { id: string };
    expect(q.status(out.id)!.state).toBe('preparing');
    expect(q.setJobState(out.id, 'paused')).toBe(true); // the order went to review: stays held
    await read(q);
    expect(inputs(q, out.id).map(t => t.ref.split('#')[0])).toEqual(['https://news.example.com/a', 'https://other.example.net/b']);
    expect(q.status(out.id)!.state).toBe('paused'); // held until the bid is placed
    expect(q.setJobState(out.id, 'active')).toBe(true);
    expect(q.status(out.id)!.state).toBe('active');
  });

  it('starts as soon as the crawl ends when the bid was placed during it', async () => {
    const q = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    const { id } = q.createSourceJob(example('embed-minilm'), { type: 'urls', urls: ['https://news.example.com/a'] }) as { id: string };
    expect(q.setJobState(id, 'active')).toBe(true); // live order: bid placed while the page is still unread
    expect(q.status(id)!.state).toBe('preparing');
    await read(q);
    expect(q.status(id)!.state).toBe('active');
  });

  it('reads list files: one URL per line, or JSON Lines of {url} and {ref, input}', async () => {
    const q = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    const lines = q.createSourceJob(example('embed-minilm'), { type: 'list', url: 'https://data.example.org/pages.txt' }) as { id: string };
    const jsonl = q.createSourceJob(example('embed-minilm'), { type: 'list', url: 'https://data.example.org/items.jsonl', format: 'jsonl' }) as { id: string };
    await read(q);
    expect(inputs(q, lines.id).map(t => t.ref.split('#')[0])).toEqual(['https://news.example.com/a', 'https://other.example.net/b']);
    const j = inputs(q, jsonl.id);
    expect(j[0]).toEqual({ ref: 'https://news.example.com/a', input: 'Text the buyer extracted from page A.' });
    expect(j.slice(1).map(t => t.ref.split('#')[0])).toEqual(['https://other.example.net/b']); // the {url} line, read as a page
  });

  it('gives media tasks the listed files directly, with nothing to fetch', () => {
    const q = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    const { id } = q.createSourceJob(example('alt-text-florence2'), { type: 'urls', urls: ['https://img.example.com/1.jpg', 'https://img.example.com/2.png'] }) as { id: string };
    expect(inputs(q, id)).toEqual([
      { ref: 'https://img.example.com/1.jpg', input: 'https://img.example.com/1.jpg' },
      { ref: 'https://img.example.com/2.png', input: 'https://img.example.com/2.png' }]);
    expect(q.status(id)!.state).toBe('paused'); // ready, held for its bid
  });

  it('fails a source with nothing readable, and refuses non-open jobs', async () => {
    const q = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    const { id } = q.createSourceJob(example('embed-minilm'), { type: 'urls', urls: ['https://gone.example.com/404'] }) as { id: string };
    await read(q);
    expect(q.status(id)!.state).toBe('failed');
    const priv = { ...example('embed-minilm'), privacy: 'private-fleet' } as JobSpec;
    expect(q.createSourceJob(priv, { type: 'urls', urls: ['https://a.example/x'] })).toHaveProperty('errors');
  });
});
