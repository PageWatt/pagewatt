// Creates the open books index job: public-domain books from Project Gutenberg, cut into passages,
// embedded by readers whose sites donate idle capacity. Results are published under CC0.
// Usage: node scripts/open-books.ts <local|prod> [batch]   (batch 1 by default; each batch is one job)

import { mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chunkParagraphs } from '../../../packages/spec/src/text.ts';

const BATCHES: Record<string, number[]> = {
  // Alice; Frankenstein; Pride and Prejudice; Sherlock Holmes; Grimms' Fairy Tales
  1: [11, 84, 1342, 1661, 2591],
  // Tale of Two Cities; Dorian Gray; Dracula; Tom Sawyer; Huckleberry Finn; Jane Eyre; Wuthering Heights;
  // Treasure Island; The Time Machine; The War of the Worlds; Jekyll and Hyde; Heart of Darkness
  2: [98, 174, 345, 74, 76, 1260, 768, 120, 35, 36, 43, 219],
  // Great Expectations; A Christmas Carol; Emma; Sense and Sensibility; Moby Dick; Metamorphosis; Dubliners;
  // The Scarlet Letter; The Great Gatsby; The Prince; The Odyssey. Keeps work open for sites that donate (the demo).
  3: [1400, 46, 158, 161, 2701, 5200, 2814, 25344, 64317, 1232, 1727]
};
const batch = process.argv[3] ?? '1';
const BOOKS = BATCHES[batch];
if (!BOOKS) throw new Error(`batch: one of ${Object.keys(BATCHES).join(', ')}`);
const SITE = 'cause-open-books';
const here = import.meta.dirname, root = join(here, '..', '..', '..');
const env = process.argv[2] ?? 'local';
const api = env === 'prod' ? 'https://api.pagewatt.com' : 'http://localhost:8787';
const token = readFileSync(join(root, 'apps', 'platform', env === 'prod' ? '.prod.vars' : '.dev.vars'), 'utf8').match(/ADMIN_TOKEN=(.+)/)![1]!.trim();

const cache = join(here, '..', 'cache');
mkdirSync(cache, { recursive: true });
const inputs: Array<{ ref: string; input: string; title: string; url: string }> = [];
for (const id of BOOKS) {
  const file = join(cache, `pg${id}.txt`);
  if (!existsSync(file)) {
    const r = await fetch(`https://www.gutenberg.org/cache/epub/${id}/pg${id}.txt`);
    if (!r.ok) throw new Error(`book ${id}: ${r.status}`);
    writeFileSync(file, await r.text());
  }
  const raw = readFileSync(file, 'utf8').replace(/\r/g, '');
  const title = raw.match(/^Title: (.+)$/m)?.[1]?.trim() ?? `Book ${id}`;
  const start = raw.indexOf('\n', raw.indexOf('*** START OF')), end = raw.indexOf('*** END OF');
  const body = raw.slice(start, end);
  // Paragraphs of real prose: drop headings, contents lines and illustration notes.
  const paragraphs = body.split(/\n\s*\n/).map(p => p.replace(/\s+/g, ' ').trim())
    .filter(p => p.split(' ').length >= 8 && !/^\[Illustration/.test(p));
  const url = `https://www.gutenberg.org/ebooks/${id}`;
  chunkParagraphs(paragraphs).forEach((text, k) => inputs.push({ ref: `${url}#${k}`, input: k === 0 ? `${title}. ${text}` : text, title, url }));
  console.log(`${title}: ${inputs.filter(x => x.url === url).length} passages`);
}

const spec = JSON.parse(readFileSync(join(root, 'packages', 'spec', 'examples', 'embed-minilm.job.json'), 'utf8'));
spec.name = batch === '1' ? 'open-books-index' : `open-books-index-${batch}`;
spec.source = { type: 'urls', urls: BOOKS.map(id => `https://www.gutenberg.org/cache/epub/${id}/pg${id}.txt`), extract: 'main-text' };
spec.modes = ['cause'];
spec.priority = 'low';

const r = await fetch(`${api}/v1/sites/${SITE}/jobs`, {
  method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
  body: JSON.stringify({ spec, inputs })
});
console.log(r.status, await r.json(), `${inputs.length} passages`);
