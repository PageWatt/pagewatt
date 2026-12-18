import { describe, expect, it } from 'vitest';
import { githubSlug, htmlToText, markdownPassages, MAX_WORDS, pagePassages, split, type Passage } from '../src/ask/chunk.ts';
import { collectPassages, SPEC_URL } from '../src/ask/build.ts';
import { Bm25, decodeVectors, quantize, rank, toBase64, tokens, unit, type AskIndex } from '../src/ask/retrieve.ts';

const page = (main: string, title = 'Glossary · PageWatt docs') =>
  `<html><head><title>${title}</title></head><body><nav class="docs-nav"><a href="/x/">Nav link text here</a></nav>
   <main id="main" data-doc><header><nav class="crumbs"><a href="/docs/">Docs</a></nav><h1>Glossary</h1><p class="lead">Words and units in plain language, for everyone.</p></header>${main}</main>
   <footer>Footer words that must not appear</footer></body></html>`;

describe('chunker', () => {
  it('cuts a page at h2/h3, with title, section and anchor; leaves nav, footer, svg and comments out', () => {
    const ps = pagePassages(page(`
      <h2 id="credit">Credit</h2><p>1 credit = 1 second of work on the reference device &amp; nothing else.</p>
      <svg><text>diagram label text</text></svg><!-- hidden comment words -->
      <h3>Reference hour</h3><p>One hour of work on PageWatt's reference device.</p>
      <nav class="pager"><a href="/n/">Next page title</a></nav>`), '/docs/glossary/');
    expect(ps.map(p => [p.section, p.url])).toEqual([
      ['', '/docs/glossary/'],
      ['Credit', '/docs/glossary/#credit'],
      ['Reference hour', '/docs/glossary/#reference-hour'] // no id: the same slug the site script gives it
    ]);
    expect(ps.every(p => p.title === 'Glossary')).toBe(true);
    expect(ps[1]!.text).toBe('1 credit = 1 second of work on the reference device & nothing else.');
    const all = ps.map(p => p.text).join(' ');
    for (const word of ['Nav link', 'Footer', 'diagram label', 'hidden comment', 'Next page title', 'Docs\n']) expect(all).not.toContain(word);
  });

  it('turns tables and lists into lines', () => {
    expect(htmlToText('<table><tr><th>Job</th><th>Unit</th></tr><tr><td>Embeddings</td><td>1M tokens</td></tr></table><ul><li>a b</li><li>c d</li></ul>'))
      .toBe('Job · Unit\nEmbeddings · 1M tokens\na b\nc d');
  });

  it(`keeps passages under ${MAX_WORDS} words, cutting between lines, then sentences`, () => {
    const sentence = 'This sentence has exactly eight words in it. ';
    const long = sentence.repeat(60); // 480 words on one line
    const parts = split(`Short intro line.\n${long}`);
    expect(parts.length).toBeGreaterThan(2);
    for (const p of parts) expect(p.split(/\s+/).length).toBeLessThanOrEqual(MAX_WORDS);
    expect(parts[0]!.startsWith('Short intro line.\nThis sentence')).toBe(true);
    expect(parts.join(' ').split(/\s+/).length).toBe(3 + 480);
    // A single sentence longer than the limit is cut by words.
    for (const p of split('word '.repeat(400))) expect(p.split(/\s+/).length).toBeLessThanOrEqual(MAX_WORDS);
  });

  it('cuts Markdown at headings, links each section to its GitHub anchor, skips the listed top-level sections', () => {
    const md = `# Title\n\nIntro paragraph that is long enough to keep.\n\n## 1. Why it exists\n\nCompetitor names and positioning go here.\n\n` +
      `## 6. Verification and integrity\n\nDuplicates and **known answers** catch [bad results](https://x).\n\n### 6.5 Privacy levels (decided 18 Dec 2026)\n\n| Level | Who |\n|---|---|\n| open | any browser at all |\n\n` +
      `## 9. Admin console\n\nInternal admin details here.\n\n### 9.1 Live\n\nMore internal admin details.\n\n## 10. Tasks and presets\n\nPresets are tested defaults, not limits.`;
    const ps = markdownPassages(md, 'Specification (SPEC.md)', SPEC_URL, ['1', '9']);
    expect(ps.map(p => p.section)).toEqual(['', '6. Verification and integrity', '6.5 Privacy levels (decided 18 Dec 2026)', '10. Tasks and presets']);
    expect(ps[1]!.url).toBe(`${SPEC_URL}#6-verification-and-integrity`);
    expect(ps[2]!.url).toBe(`${SPEC_URL}#65-privacy-levels-decided-18-dec-2026`);
    expect(ps[1]!.text).toBe('Duplicates and known answers catch bad results.');
    expect(ps[2]!.text).toBe('Level · Who\nopen · any browser at all');
    expect(ps.map(p => p.text).join(' ')).not.toMatch(/Competitor|admin/i);
    expect(githubSlug('M5 — Live market (weeks 9–13)')).toBe('m5--live-market-weeks-913');
  });

  it('collects built pages by URL, without the 404 page or the /ask/ page itself', () => {
    const ps = collectPassages({
      'index.html': page('<h2 id="a">Abstract</h2><p>A protocol for AI jobs on browsers that opt in.</p>', 'PageWatt: a protocol'),
      'docs/glossary/index.html': page('<h2 id="credit">Credit</h2><p>One second of reference work, never money.</p>'),
      '404.html': page('<p>Not found, this page does not exist.</p>'),
      'ask/index.html': page('<p>Ask the docs page text, should be skipped.</p>')
    }, '## 2. Actors\n\nContributors, site owners, buyers and causes.');
    const urls = [...new Set(ps.map(p => p.url.split('#')[0]))];
    expect(urls).toEqual(['/docs/glossary/', '/', SPEC_URL]);
  });
});

describe('retrieval', () => {
  const passages: Passage[] = [
    { title: 'Search widget', section: 'Install', url: '/docs/search-widget/#install', text: 'Add the script tag and the <pagewatt-search> element to your page. The index is built by your readers.' },
    { title: 'Transcription', section: 'Languages', url: '/docs/transcription/#languages', text: 'English uses Moonshine tiny; French uses Whisper small. Other languages can be prompted.' },
    { title: 'Receipts', section: 'Verify', url: '/docs/receipts/#verify', text: 'Each hourly receipt is signed with Ed25519; check it against the published key.' },
    { title: 'Receipts', section: 'Units', url: '/docs/receipts/#units', text: 'Work in thousandths of a reference second, amounts in nano-dollars.' },
    { title: 'Receipts', section: 'Fields', url: '/docs/receipts/#fields', text: 'A receipt lists the hour, work, amount and fee, all signed.' }
  ];

  it('tokenizes with stop words out and plurals folded', () => {
    expect(tokens('How do I verify the receipts?')).toEqual(['verify', 'receipt']);
    expect(tokens('Which languages are supported')).toEqual(['language', 'support']);
  });

  it('BM25 ranks the passage that shares the rare words first, and scores 0 without shared words', () => {
    const bm = new Bm25(passages);
    const s = bm.scores('which languages does transcription support');
    expect([...s].indexOf(Math.max(...s))).toBe(1);
    expect(bm.scores('zebra quantum')).toEqual(new Float32Array(passages.length));
  });

  it('rank: words only, at most N passages per page, nothing when nothing matches', () => {
    const bm = new Bm25(passages);
    const urls = passages.map(p => p.url);
    const hits = rank(bm.scores('signed receipt hour'), null, null, 5, 2, urls);
    expect(hits.length).toBe(2); // three Receipts passages match, two per page
    expect(hits.every(h => passages[h.index]!.title === 'Receipts')).toBe(true);
    expect(rank(bm.scores('zebra quantum'), null, null)).toEqual([]);
  });

  it('rank: the question vector finds a passage that shares no word, and the cosine floor drops unrelated ones', () => {
    const bm = new Bm25(passages);
    const v = (...xs: number[]) => unit(Float32Array.from(xs));
    const vectors = [v(1, 0, 0), v(0, 1, 0), v(0, 0, 1), v(0, 0.2, 1), null];
    const q = v(0.05, 1, 0); // close to passage 1 in meaning
    const hits = rank(bm.scores('speech to text'), vectors, q, 5);
    expect(hits[0]!.index).toBe(1);
    expect(hits.map(h => h.index)).not.toContain(0); // cosine ~0.05: below the floor, no shared word
    expect(hits.map(h => h.index)).not.toContain(4); // no vector, no shared word
  });

  it('vectors survive int8 quantization and base64 (cosine within 0.01)', () => {
    const raw = unit(Float32Array.from({ length: 384 }, (_, i) => Math.sin(i * 1.7) * (i % 7 === 0 ? 3 : 0.4)));
    const { q, scale } = quantize(raw);
    const index: AskIndex = { v: 1, model: 'x', dims: 384, passages: [passages[0]!, passages[1]!], vectors: [toBase64(new Uint8Array(q.buffer)), ''], scales: [scale, 0] };
    const [back, none] = decodeVectors(index);
    expect(none).toBeNull();
    let dot = 0;
    for (let i = 0; i < 384; i++) dot += raw[i]! * back![i]!;
    expect(dot).toBeGreaterThan(0.99);
  });
});

describe('conversations', () => {
  it('titles a conversation from its first question, cut at a word', async () => {
    const { titleFrom } = await import('../src/ask/store.ts');
    expect(titleFrom('  How do I   verify a receipt? ')).toBe('How do I verify a receipt?');
    const long = titleFrom('How do I add the search box to my WordPress site when the theme has no widget area at all?');
    expect(long.length).toBeLessThanOrEqual(61);
    expect(long.endsWith('…')).toBe(true);
    expect(long).toBe('How do I add the search box to my WordPress site when the…');
  });
});

describe('answers', () => {
  it('escapes model output and links [n] to the cited source only when it exists', async () => {
    const { formatAnswer } = await import('../src/ask/format.ts');
    const html = formatAnswer('Use <b>the</b> script [1] and [7].\n\nSecond.', [{ url: '/docs/x/#a', title: 'X' }]);
    expect(html).toBe('<p>Use &#60;b&#62;the&#60;/b&#62; script <a class="chat-cite" href="/docs/x/#a" title="X">[1]</a> and [7].</p><p>Second.</p>');
  });
});
