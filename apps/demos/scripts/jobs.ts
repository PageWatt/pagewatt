// Creates the demo sites' market jobs, PageWatt's standing bids on them, and the two sites' asks.
//   node scripts/jobs.ts            shows what it would place (changes nothing)
//   node scripts/jobs.ts place      places what is missing
// Reads ADMIN_TOKEN from apps/platform/.prod.vars without printing it. Standing bids cost no money: they are matched
// only with PageWatt's own sites and computers (apps/platform/src/house.ts).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JobSpec } from '@pagewatt/spec';
import { lectures, poems } from './texts.ts';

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

const P = 'https://poems.pagewatt.com', C = 'https://candle.pagewatt.com', T = 'https://tales.pagewatt.com';
const poemInputs = poems().map(p => ({ ref: p.slug, title: p.title, url: `${P}/p/${p.slug}`, input: p.lines.join('\n').slice(0, 1200) }));
const source = (url: string) => ({ type: 'sitemap', url: `${url}/sitemap.xml`, extract: 'main-text' }) as JobSpec['source'];
const audio = [['03', 'jorinda-and-jorindel'], ['05', 'old-sultan'], ['06', 'the-straw-the-coal-and-the-bean'], ['11', 'the-willow-wren-and-the-bear']]
  .map(([n, slug]) => ({ ref: `${T}/tales/${slug}`, url: `${T}/tales/${slug}`, title: slug!, input: `${T}/audio/fairytales_${n}_grimm_64kb.mp3` }));

const orders = [
  { site: 'poems-pagewatt-com', usdPerHour: 0.16, dailyUsd: 0.05, spec: example('generate-qwen2.5-0.5b', { name: 'poem-notes', source: source(P),
    params: { prompt: 'Say in one short, plain sentence what this poem is about.\n\nTitle: {title}\n\n{text}', output: 'text', max_new_tokens: 40 } }), inputs: poemInputs },
  { site: 'candle-pagewatt-com', usdPerHour: 0.18, dailyUsd: 0.07, spec: example('generate-qwen2.5-0.5b', { name: 'candle-summaries', source: source(C),
    params: { prompt: 'Summarize this passage of a science lecture in one plain sentence.\n\n{text}', output: 'text', max_new_tokens: 48 } }),
    inputs: lectures().flatMap(l => l.parts.map(p => ({ ref: p.ref, title: l.title, url: `${C}/${l.slug}`, input: p.paragraphs.join('\n').slice(0, 2000) }))) },
  { site: 'tales-pagewatt-com', usdPerHour: 0.14, dailyUsd: 0.04, spec: example('transcribe-moonshine-tiny', { name: 'tales-transcripts', source: { type: 'urls', urls: audio.map(a => a.input), extract: 'audio' } as JobSpec['source'] }), inputs: audio },
  { site: 'poems-pagewatt-com', usdPerHour: 0.13, dailyUsd: 0.003, spec: example('sentiment-distilbert', { name: 'poem-tone', source: source(P) }), inputs: poemInputs }
];
const asks: Record<string, number> = { 'poems-pagewatt-com': 0.08, 'candle-pagewatt-com': 0.12 };

const house = await call('GET', '/admin/house');
const org = house.bids[0]?.payer.org; // the organization that already holds PageWatt's standing bid
if (!org) throw new Error('no standing bid to copy the organization from: give one with apps/platform/scripts/house.ts first');
const place = process.argv[2] === 'place';
for (const o of orders) {
  const found = (await call('GET', `/sites/${o.site}/jobs`)).jobs.find((j: any) => j.name === o.spec.name);
  if (found && house.bids.some((b: any) => b.site === o.site && (b.job === found.id || b.model === o.spec.model.id))) { console.log(`${o.spec.name}: already on the market`); continue; }
  console.log(`${o.spec.name}: ${o.inputs.length} inputs, base $${o.usdPerHour}, $${o.dailyUsd} a day${place ? '' : ' (not placed)'}`);
  if (!place) continue;
  const job = found?.id ?? (await call('POST', `/sites/${o.site}/jobs`, { spec: o.spec, inputs: o.inputs })).id;
  await call('POST', '/admin/house/bids', { site: o.site, job, org, usdPerHour: o.usdPerHour, dailyUsd: o.dailyUsd });
}
for (const [site, usdPerHour] of Object.entries(asks)) if (place && !house.asks.some((a: any) => a.site === site)) { await call('PUT', `/admin/house/asks/${site}`, { usdPerHour }); console.log(`${site}: sells from $${usdPerHour}`); }
