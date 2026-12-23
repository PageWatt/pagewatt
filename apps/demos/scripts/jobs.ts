// Creates the demo sites' market jobs, PageWatt's standing bids on them, and the two sites' asks.
//   node scripts/jobs.ts            shows what it would place (changes nothing)
//   node scripts/jobs.ts place      places what is missing
// Reads ADMIN_TOKEN from apps/platform/.prod.vars without printing it. Standing bids cost no money: they are matched
// only with PageWatt's own sites and computers (apps/platform/src/house.ts).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JobSpec } from '@pagewatt/spec';
import { lectures, poems, walden } from './texts.ts';
import { readFables } from '../../demo/scripts/fables.ts';
import { ART, AUDIOBOOKS, SPACE, artImage, artworks, audiobooks, spaceImages } from './public-domain.ts';

const root = join(import.meta.dirname, '../../..'), API = 'https://api.pagewatt.com/v1';
const token = readFileSync(join(root, 'apps/platform/.prod.vars'), 'utf8').match(/ADMIN_TOKEN=(.+)/)![1]!.trim();
const call = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(API + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const out = await r.json() as any;
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(out).slice(0, 400)}`);
  return out;
};
const example = (name: string, change: Partial<JobSpec>): JobSpec => {
  const { alternates: _, ...spec } = JSON.parse(readFileSync(join(root, 'packages/spec/examples', `${name}.job.json`), 'utf8')) as JobSpec;
  const { main_weight: __, ...verification } = spec.verification as JobSpec['verification'] & { main_weight?: number };
  return { ...spec, verification, modes: ['market'], ...change } as JobSpec;
};

const P = 'https://poems.pagewatt.com', C = 'https://candle.pagewatt.com', T = 'https://tales.pagewatt.com', A = 'https://demo.pagewatt.com';
const fables = readFables().map(f => ({ ref: f.slug, title: f.title, url: `${A}/fables/${f.slug}`, input: f.paragraphs.join('\n').slice(0, 1800) }));
const passages = lectures().flatMap(l => l.parts.map(p => ({ ref: p.ref, title: l.title, url: `${C}/${l.slug}`, input: p.paragraphs.join('\n').slice(0, 2000) })));
const poemInputs = poems().map(p => ({ ref: p.slug, title: p.title, url: `${P}/p/${p.slug}`, input: p.lines.join('\n').slice(0, 1200) }));
const source = (url: string) => ({ type: 'sitemap', url: `${url}/sitemap.xml`, extract: 'main-text' }) as JobSpec['source'];
const audio = [['03', 'jorinda-and-jorindel'], ['05', 'old-sultan'], ['06', 'the-straw-the-coal-and-the-bean'], ['11', 'the-willow-wren-and-the-bear']]
  .map(([n, slug]) => ({ ref: `${T}/tales/${slug}`, url: `${T}/tales/${slug}`, title: slug!, input: `${T}/audio/fairytales_${n}_grimm_64kb.mp3` }));

// Every chapter of the audiobooks (cut into 30-second windows by the platform), and every space image through the site's
// /img/ route (NASA's server sends no CORS header, so readers' browsers could not read the pixels directly).
const chapters = audiobooks().flatMap(b => b.chapters.map(c => ({ ref: `${AUDIOBOOKS}/b/${b.slug}?c=${c.n}`, url: `${AUDIOBOOKS}/b/${b.slug}`, title: `${b.title}, ${c.title}`, input: c.url })));
const pictures = spaceImages().pictures.map(p => ({ ref: `${SPACE}/i/${encodeURIComponent(p.id)}`, url: `${SPACE}/i/${encodeURIComponent(p.id)}`, title: p.title, input: `${SPACE}/img/${encodeURIComponent(p.id)}` }));

// Walden on wordpress.pagewatt.com: each chapter in passages of at most about 1,500 characters, for the search page.
const W = 'https://wordpress.pagewatt.com';
const waldenPassages = walden().flatMap(c => {
  const parts: string[][] = [[]];
  for (const p of c.paragraphs) { if (parts.at(-1)!.length && [...parts.at(-1)!, p].join(' ').length > 1500) parts.push([]); parts.at(-1)!.push(p); }
  return parts.map((ps, k) => ({ ref: `${W}/${c.slug}/#${k + 1}`, title: c.title, url: `${W}/${c.slug}/`, input: ps.join('\n').slice(0, 2000) }));
});

// The 1911 Britannica entries on wiki.pagewatt.com, cut the same way.
const K = 'https://wiki.pagewatt.com';
const seaArticles = (JSON.parse(readFileSync(join(import.meta.dirname, '../source/britannica-sea.json'), 'utf8')) as { articles: { title: string; paragraphs: string[] }[] }).articles;
const seaPassages = seaArticles.flatMap(a => {
  const parts: string[][] = [[]], url = `${K}/wiki/${encodeURIComponent(a.title.replace(/ /g, '_')).replace(/%2C/g, ',')}`;
  for (const p of a.paragraphs) { if (parts.at(-1)!.length && [...parts.at(-1)!, p].join(' ').length > 1500) parts.push([]); parts.at(-1)!.push(p); }
  return parts.map((ps, k) => ({ ref: `${url}#${k + 1}`, title: a.title, url, input: ps.join('\n').slice(0, 2000) }));
});

const arts = artworks().artworks.map(a => ({ ref: `${ART}/i/${a.id}`, url: `${ART}/i/${a.id}`, title: a.title, input: artImage(a) }));

// The mix follows what a browser does well for a buyer: mostly transcription and embeddings (search indexes the sites
// use), little text generation, which a browser decodes far more slowly than a server does.
const orders = [
  { site: 'poems-pagewatt-com', usdPerHour: 0.14, dailyUsd: 0.08, spec: example('embed-minilm', { name: 'poem-search', source: source(P) }), inputs: poemInputs },
  { site: 'candle-pagewatt-com', usdPerHour: 0.15, dailyUsd: 0.08, spec: example('embed-minilm', { name: 'candle-search', source: source(C) }), inputs: passages },
  { site: 'wordpress-pagewatt-com', usdPerHour: 0.15, dailyUsd: 0.08, spec: example('embed-minilm', { name: 'walden-search', source: { type: 'sitemap', url: `${W}/wp-sitemap.xml`, extract: 'main-text' } as JobSpec['source'] }), inputs: waldenPassages },
  { site: 'wiki-pagewatt-com', usdPerHour: 0.15, dailyUsd: 0.08, spec: example('embed-minilm', { name: 'sea-search', source: { type: 'sitemap', url: `${K}/wiki/Special:PageWattSitemap`, extract: 'main-text' } as JobSpec['source'] }), inputs: seaPassages },
  { site: 'poems-pagewatt-com', usdPerHour: 0.16, dailyUsd: 0.02, spec: example('generate-qwen2.5-0.5b', { name: 'poem-notes', source: source(P),
    params: { prompt: 'Say in one short, plain sentence what this poem is about.\n\nTitle: {title}\n\n{text}', output: 'text', max_new_tokens: 40 } }), inputs: poemInputs },
  { site: 'candle-pagewatt-com', usdPerHour: 0.18, dailyUsd: 0.02, spec: example('generate-qwen2.5-0.5b', { name: 'candle-summaries', source: source(C),
    params: { prompt: 'Summarize this passage of a science lecture in one plain sentence.\n\n{text}', output: 'text', max_new_tokens: 48 } }),
    inputs: passages },
  { site: 'candle-pagewatt-com', usdPerHour: 0.15, dailyUsd: 0.01, spec: example('generate-qwen2.5-0.5b', { name: 'candle-questions', source: source(C),
    params: { prompt: 'Write one short question that this passage of a science lecture answers.\n\n{text}', output: 'text', max_new_tokens: 32 } }), inputs: passages },
  { site: 'demo-pagewatt-com', usdPerHour: 0.17, dailyUsd: 0.02, spec: example('generate-qwen2.5-0.5b', { name: 'fable-notes', source: source(A),
    params: { prompt: 'Say in one short, plain sentence what happens in this fable.\n\nTitle: {title}\n\n{text}', output: 'text', max_new_tokens: 48 } }), inputs: fables },
  { site: 'demo-pagewatt-com', usdPerHour: 0.12, dailyUsd: 0.003, spec: example('sentiment-distilbert', { name: 'fable-tone', source: source(A) }), inputs: fables },
  { site: 'tales-pagewatt-com', usdPerHour: 0.14, dailyUsd: 0.04, spec: example('transcribe-moonshine-tiny', { name: 'tales-transcripts', source: { type: 'urls', urls: audio.map(a => a.input), extract: 'audio' } as JobSpec['source'] }), inputs: audio },
  { site: 'poems-pagewatt-com', usdPerHour: 0.13, dailyUsd: 0.003, spec: example('sentiment-distilbert', { name: 'poem-tone', source: source(P) }), inputs: poemInputs },
  { site: 'audiobooks-pagewatt-com', usdPerHour: 0.14, dailyUsd: 0.25, spec: example('transcribe-moonshine-tiny', { name: 'audiobook-transcripts', source: { type: 'urls', urls: chapters.map(c => c.input), extract: 'audio' } as JobSpec['source'] }), inputs: chapters },
  // Florence-2 has no measured reference speed yet, so it can't be traded: the site's own readers do this job (own mode)
  // until the platform has estimated its speed from 20 tasks; then it can go on the market like the others.
  { site: 'space-images-pagewatt-com', usdPerHour: 0.15, dailyUsd: 0.08, own: true, spec: example('alt-text-florence2-detailed', { name: 'space-image-descriptions', source: { type: 'urls', urls: pictures.map(p => p.input), extract: 'image' } as JobSpec['source'] }), inputs: pictures },
  { site: 'artworks-pagewatt-com', usdPerHour: 0.15, dailyUsd: 0.08, own: true, spec: example('alt-text-florence2-detailed', { name: 'artwork-descriptions', source: { type: 'urls', urls: arts.map(a => a.input), extract: 'image' } as JobSpec['source'] }), inputs: arts }
];
// Below what most orders offer when little work waits, so that a reader of any of the sites finds some.
const asks: Record<string, number> = { 'pagewatt-com': 0.06, 'wordpress-pagewatt-com': 0.08, 'wiki-pagewatt-com': 0.08, 'demo-pagewatt-com': 0.05, 'poems-pagewatt-com': 0.08, 'tales-pagewatt-com': 0.09, 'candle-pagewatt-com': 0.1, 'audiobooks-pagewatt-com': 0.06, 'space-images-pagewatt-com': 0.06, 'artworks-pagewatt-com': 0.06 };

const house = await call('GET', '/admin/house');
const org = house.bids[0]?.payer.org; // the organization that already holds PageWatt's standing bid
if (!org) throw new Error('no standing bid to copy the organization from: give one with apps/platform/scripts/house.ts first');
const place = process.argv[2] === 'place';
for (const o of orders as Array<(typeof orders)[number] & { own?: boolean }>) {
  const rounds = (await call('GET', `/sites/${o.site}/jobs`)).jobs.filter((j: any) => j.name === o.spec.name && j.state !== 'cancelled');
  const found = rounds.find((j: any) => house.bids.some((b: any) => b.job === j.id)) ?? rounds[0];
  if (o.own) {
    if (found) { console.log(`${o.spec.name}: already running for the site's own readers`); continue; }
    console.log(`${o.spec.name}: ${o.inputs.length} inputs, for the site's own readers${place ? '' : ' (not placed)'}`);
    if (place) await call('POST', `/sites/${o.site}/jobs`, { spec: { ...o.spec, modes: ['own'] }, inputs: o.inputs });
    continue;
  }
  const bid = found && house.bids.find((b: any) => b.site === o.site && (b.job === found.id || b.template === found.id));
  if (bid && bid.dailyUsd === o.dailyUsd && bid.usdPerHour === o.usdPerHour) { console.log(`${o.spec.name}: already on the market`); continue; }
  if (bid) { // same job, new price or budget: the standing bid is replaced
    console.log(`${o.spec.name}: base $${bid.usdPerHour} → $${o.usdPerHour}, $${bid.dailyUsd} → $${o.dailyUsd} a day${place ? '' : ' (not placed)'}`);
    if (place) { await call('DELETE', `/admin/house/bids/${bid.id}`); await call('POST', '/admin/house/bids', { site: o.site, job: bid.job, org, usdPerHour: o.usdPerHour, dailyUsd: o.dailyUsd }); }
    continue;
  }
  console.log(`${o.spec.name}: ${o.inputs.length} inputs, base $${o.usdPerHour}, $${o.dailyUsd} a day${place ? '' : ' (not placed)'}`);
  if (!place) continue;
  const job = found?.id ?? (await call('POST', `/sites/${o.site}/jobs`, { spec: o.spec, inputs: o.inputs })).id;
  await call('POST', '/admin/house/bids', { site: o.site, job, org, usdPerHour: o.usdPerHour, dailyUsd: o.dailyUsd });
}
for (const [site, usdPerHour] of Object.entries(asks)) if (place && !house.asks.some((a: any) => a.site === site && a.usdPerHour === usdPerHour)) { await call('PUT', `/admin/house/asks/${site}`, { usdPerHour }); console.log(`${site}: sells from $${usdPerHour}`); }
