// Takes a snapshot of public-domain (CC0) artworks from the Cleveland Museum of Art's Open Access API for
// artworks.pagewatt.com:  node scripts/fetch-artworks.ts  → source/artworks.json. Builds read the file and never
// call the API (one request per topic). The museum's records give a title, an artist, a date and a technique, and
// often a curator's description; the site's AI descriptions say what each image shows, so the collection can be
// searched by subject.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const API = 'https://openaccess-api.clevelandart.org/api/artworks/';
export const ART_TOPICS: Array<[string, string, string]> = [
  ['landscapes', 'Landscapes', 'landscape'], ['portraits', 'Portraits', 'portrait'], ['flowers', 'Flowers and gardens', 'flowers'],
  ['animals', 'Animals', 'animals'], ['the-sea', 'Ships and the sea', 'ship'], ['japanese-prints', 'Japanese prints', 'woodblock print'],
  ['ancient-egypt', 'Ancient Egypt', 'Egypt'], ['arms-and-armor', 'Arms and armor', 'armor'], ['musical-instruments', 'Music and musicians', 'music'],
  ['ceramics', 'Ceramics', 'vase'], ['textiles', 'Textiles', 'textile'], ['photographs', 'Early photographs', 'albumen print']
];
const PER_TOPIC = 80;
const FIELDS = 'id,title,creators,creation_date,technique,department,images,url,share_license_status,description';

interface Artwork { id: number; topic: string; title: string; artist: string; date: string; medium: string; department: string; image: string; url: string; description: string }
const artworks: Artwork[] = [], seen = new Set<number>();
for (const [topic, , q] of ART_TOPICS) {
  const r = await fetch(`${API}?q=${encodeURIComponent(q)}&cc0=1&has_image=1&limit=${PER_TOPIC * 2}&fields=${FIELDS}`, { headers: { 'user-agent': 'PageWatt demo builder (https://pagewatt.com)' } });
  if (!r.ok) throw new Error(`${topic}: HTTP ${r.status}`);
  let kept = 0;
  for (const o of ((await r.json()) as { data: any[] }).data) {
    const image = o.images?.web?.url as string | undefined;
    if (kept >= PER_TOPIC || seen.has(o.id) || o.share_license_status !== 'CC0' || !image || !/^https:\/\/openaccess-cdn\.clevelandart\.org\/[\w.-]+\/[\w.-]+_web\.jpg$/.test(image)) continue;
    seen.add(o.id); kept++;
    artworks.push({
      id: o.id, topic, title: String(o.title || 'Untitled').trim().slice(0, 160),
      artist: String(o.creators?.[0]?.description ?? '').trim().slice(0, 160), date: String(o.creation_date ?? '').trim(),
      medium: String(o.technique ?? '').trim().slice(0, 200), department: String(o.department ?? ''), image, url: String(o.url ?? ''),
      description: String(o.description ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 700)
    });
  }
  console.log(`${topic}: ${kept} artworks`);
}
writeFileSync(join(import.meta.dirname, '..', 'source', 'artworks.json'), JSON.stringify({ topics: ART_TOPICS.map(([slug, name]) => ({ slug, name })), artworks }) + '\n');
console.log(`${artworks.length} artworks`);
