// Takes a snapshot of the public-domain sources of audiobooks.pagewatt.com and space-images.pagewatt.com:
//   node scripts/fetch-sources.ts
// writes source/audiobooks.json (LibriVox recordings, played from the Internet Archive) and source/space-images.json
// (NASA Image and Video Library). Builds read these files and never call the two services.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const out = (f: string) => join(import.meta.dirname, '..', 'source', f);
const UA = { 'user-agent': 'PageWatt demo builder (https://pagewatt.com)' };
const get = async (url: string) => {
  for (let k = 0; k < 4; k++) {
    const r = await fetch(url, { headers: UA });
    if (r.ok) return r.json() as Promise<any>;
    await new Promise(res => setTimeout(res, 2000 * (k + 1)));
  }
  throw new Error(`${url}: no answer`);
};
const slugOf = (s: string) => s.toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60).replace(/-$/, '');

// ---- LibriVox: short, well-known books, one complete English recording each ----
const BOOKS: Array<[string, string]> = [
  ['The Time Machine', 'Wells'], ['A Christmas Carol', 'Dickens'], ["Alice's Adventures in Wonderland", 'Carroll'],
  ['The Strange Case of Dr. Jekyll and Mr. Hyde', 'Stevenson'], ['Metamorphosis', 'Kafka'], ['The Call of the Wild', 'London'],
  ['The Wonderful Wizard of Oz', 'Baum'], ['A Study in Scarlet', 'Doyle'], ['The Art of War', 'Sun'], ['Flatland', 'Abbott'],
  ['Heart of Darkness', 'Conrad'], ['The Prince', 'Machiavelli'], ['The Sign of the Four', 'Doyle'], ['The Happy Prince and Other Tales', 'Wilde']
];
const MAX_SECONDS = 5 * 3600;

interface Chapter { n: number; title: string; url: string; seconds: number }
interface Book { slug: string; title: string; author: string; year: string; seconds: number; librivox: string; archive: string; gutenberg: string; chapters: Chapter[] }
const books: Book[] = [];
for (const [title, author] of BOOKS) {
  const found = await get(`https://librivox.org/api/feed/audiobooks?format=json&extended=1&limit=50&title=${encodeURIComponent(title.replace(/^(the|a|an) /i, ''))}`).catch(() => ({ books: [] }));
  const candidates = (found.books ?? []).filter((b: any) => b.language === 'English' && Number(b.totaltimesecs) > 600 && Number(b.totaltimesecs) <= MAX_SECONDS
    && (b.authors ?? []).some((a: any) => String(a.last_name).toLowerCase().includes(author.toLowerCase()))
    && /archive\.org\/compress\/([^/]+)/.test(b.url_zip_file ?? ''));
  // The first complete recording (lowest project id: the oldest, most listened).
  const b = candidates.sort((x: any, y: any) => Number(x.id) - Number(y.id))[0];
  if (!b) { console.log(`${title}: no short English recording found`); continue; }
  const id = String(b.url_zip_file).match(/archive\.org\/compress\/([^/]+)/)![1]!;
  const meta = await get(`https://archive.org/metadata/${id}`);
  const files = (meta.files ?? []).filter((f: any) => /_64kb\.mp3$/.test(f.name)).sort((x: any, y: any) => x.name.localeCompare(y.name, 'en', { numeric: true }));
  if (!files.length) { console.log(`${title}: no 64 kb/s files`); continue; }
  const chapters = files.map((f: any, i: number) => ({
    n: i + 1, title: String(f.title ?? `Chapter ${i + 1}`).trim(), url: `https://archive.org/download/${id}/${encodeURIComponent(f.name)}`,
    seconds: Math.round(Number(f.length?.includes?.(':') ? f.length.split(':').reduce((s: number, x: string) => s * 60 + Number(x), 0) : f.length) || 0)
  }));
  const a = b.authors[0];
  books.push({ slug: slugOf(title), title, author: `${a.first_name} ${a.last_name}`.trim(), year: b.copyright_year ?? '', seconds: Number(b.totaltimesecs),
    librivox: b.url_librivox, archive: `https://archive.org/details/${id}`, gutenberg: b.url_text_source ?? '', chapters });
  console.log(`${b.title}: ${chapters.length} chapters, ${(Number(b.totaltimesecs) / 3600).toFixed(1)} h`);
}
writeFileSync(out('audiobooks.json'), JSON.stringify(books, null, 1) + '\n');

// ---- NASA Image and Video Library: astronomy and spaceflight images with a description ----
const TOPICS: Array<[string, string]> = [
  ['galaxies', 'galaxy'], ['nebulae', 'nebula'], ['star-clusters', 'star cluster'], ['supernovae', 'supernova remnant'],
  ['the-sun', 'solar flare'], ['the-moon', 'lunar surface'], ['mars', 'mars surface'], ['jupiter', 'jupiter'], ['saturn', 'saturn rings'],
  ['comets-and-asteroids', 'comet asteroid'], ['earth-from-space', 'earth from space'], ['astronauts', 'spacewalk']
];
const PER_TOPIC = 150;
interface Picture { id: string; topic: string; title: string; date: string; center: string; description: string; preview: string }
const pictures: Picture[] = [], seen = new Set<string>();
for (const [topic, q] of TOPICS) {
  let kept = 0;
  for (let page = 1; page <= 4 && kept < PER_TOPIC; page++) {
    const r = await get(`https://images-api.nasa.gov/search?q=${encodeURIComponent(q)}&media_type=image&page=${page}&page_size=100`);
    for (const it of r.collection?.items ?? []) {
      const d = it.data?.[0], preview = it.links?.find((l: any) => l.rel === 'preview')?.href ?? it.links?.[0]?.href;
      if (!d || !preview || seen.has(d.nasa_id) || !/^[\w.-]+$/.test(d.nasa_id) || !/^https:\/\/images-assets\.nasa\.gov\/image\//.test(preview)) continue;
      const description = String(d.description ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
      if (description.length < 40) continue;
      seen.add(d.nasa_id); kept++;
      pictures.push({ id: d.nasa_id, topic, title: String(d.title ?? d.nasa_id).trim().slice(0, 160), date: String(d.date_created ?? '').slice(0, 10),
        center: String(d.center ?? ''), description: description.slice(0, 700), preview });
      if (kept >= PER_TOPIC) break;
    }
  }
  console.log(`${topic}: ${kept} images`);
}
writeFileSync(out('space-images.json'), JSON.stringify({ topics: TOPICS.map(([slug, q]) => ({ slug, query: q })), pictures }) + '\n');
console.log(`${books.length} audiobooks, ${pictures.length} images`);
