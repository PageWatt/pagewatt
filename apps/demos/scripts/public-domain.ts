// audiobooks.pagewatt.com and space-images.pagewatt.com: public-domain material from LibriVox (played from the
// Internet Archive) and from the NASA Image and Video Library, with what readers' browsers produce for it (transcripts,
// image descriptions). Sources: source/audiobooks.json and source/space-images.json (scripts/fetch-sources.ts).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { SiteBuilder } from './build.ts';

const source = (f: string) => JSON.parse(readFileSync(join(import.meta.dirname, '..', 'source', f), 'utf8'));
const esc = (s: string) => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
const dist = join(import.meta.dirname, '..', 'dist');
const hours = (s: number) => s >= 3600 ? `${Math.floor(s / 3600)} h ${String(Math.round(s % 3600 / 60)).padStart(2, '0')} min` : `${Math.round(s / 60)} min`;

export interface Chapter { n: number; title: string; url: string; seconds: number }
export interface Book { slug: string; title: string; author: string; year: string; seconds: number; librivox: string; archive: string; gutenberg: string; chapters: Chapter[] }
export interface Picture { id: string; topic: string; title: string; date: string; center: string; description: string; preview: string }
export const AUDIOBOOKS = 'https://audiobooks.pagewatt.com', SPACE = 'https://space-images.pagewatt.com';
export const audiobooks = (): Book[] => (source('audiobooks.json') as Book[]).map(b => {
  // A project may hold two readings of a chapter (The Time Machine): the second says so.
  const seen = new Set<string>();
  return { ...b, chapters: b.chapters.map(c => { const again = seen.has(c.title); seen.add(c.title); return again ? { ...c, title: `${c.title} (another reading)` } : c; }) };
});
export const spaceImages = (): { topics: Array<{ slug: string; query: string }>; pictures: Picture[] } => source('space-images.json');
export const TOPIC_NAMES: Record<string, string> = {
  galaxies: 'Galaxies', nebulae: 'Nebulae', 'star-clusters': 'Star clusters', supernovae: 'Supernova remnants', 'the-sun': 'The Sun',
  'the-moon': 'The Moon', mars: 'Mars', jupiter: 'Jupiter', saturn: 'Saturn', 'comets-and-asteroids': 'Comets and asteroids',
  'earth-from-space': 'Earth from space', astronauts: 'Astronauts and spacewalks'
};

export function buildAudiobooks(site: SiteBuilder) {
  const books = audiobooks();
  const s = site('audiobooks', 'Audiobooks with transcripts', 'Recordings by LibriVox volunteers, in the public domain, played from the Internet Archive.', 'audiobooks.js',
    ' This site is not affiliated with LibriVox or the Internet Archive.');
  const total = books.reduce((n, b) => n + b.seconds, 0);
  s.page('/', 'Audiobooks with transcripts', 'Public-domain audiobooks recorded by LibriVox volunteers, with transcripts that can be searched.', `<h1>Audiobooks with transcripts</h1>
<p>${books.length} public-domain books read by LibriVox volunteers, ${hours(total)} in all. A small speech recognition model transcribes the recordings in 30-second pieces, so that a phrase can be searched and heard at the moment it is read.</p>
<form class="search" action="/search" role="search"><input type="search" name="q" placeholder="Search the transcripts, for example: down the rabbit hole" aria-label="Search the transcripts"><button>Search</button></form>
<ul class="books">${books.map(b => `<li><a href="/b/${b.slug}">${esc(b.title)}</a> <small>${esc(b.author)} · ${hours(b.seconds)} · <span data-progress="${b.slug}"></span></small></li>`).join('')}</ul>`);
  s.page('/search', 'Search · Audiobooks with transcripts', 'Search the transcripts of public-domain audiobooks.', `<h1>Search the transcripts</h1>
<form class="search" action="/search" role="search"><input type="search" name="q" aria-label="Search the transcripts"><button>Search</button></form>
<p data-results-status></p><ol class="hits" data-results></ol>`);
  mkdirSync(join(dist, 'audiobooks/b'), { recursive: true });
  for (const b of books) {
    s.page(`/b/${b.slug}`, `${b.title} · ${b.author} · Audiobook with transcript`, `${b.title} by ${b.author}, a LibriVox recording in the public domain, with a transcript.`,
      `<article class="book" data-book="${b.slug}"><h1>${esc(b.title)}</h1><p><small>${esc(b.author)} · ${hours(b.seconds)} · <a href="${esc(b.librivox)}" rel="noopener">LibriVox page</a> · <a href="${esc(b.archive)}" rel="noopener">Internet Archive</a>${b.gutenberg ? ` · <a href="${esc(b.gutenberg)}" rel="noopener">Text</a>` : ''}</small></p>
<p class="note" data-progress="${b.slug}"></p>
${b.chapters.map(c => `<section class="chapter" id="c${c.n}"><h2>${esc(c.title)}</h2><audio controls preload="none" src="${esc(c.url)}" data-chapter="${c.n}"></audio>
<div class="transcript" data-transcript="${c.n}" data-seconds="${c.seconds}"></div></section>`).join('')}</article>`);
  }
  s.finish();
  // For the scripts: book titles and chapter lengths (progress and search results).
  writeFileSync(join(dist, 'audiobooks/books.json'), JSON.stringify(books.map(b => ({ slug: b.slug, title: b.title, author: b.author, chapters: b.chapters.map(c => ({ n: c.n, title: c.title, seconds: c.seconds })) }))));
}

export function buildSpaceImages(site: SiteBuilder) {
  const { topics, pictures } = spaceImages();
  const s = site('space-images', 'Space images, described', 'Images from the NASA Image and Video Library. NASA does not endorse this site, which is not affiliated with NASA.', 'space-images.js');
  const card = (p: Picture) => `<li data-id="${esc(p.id)}"><a href="/i/${encodeURIComponent(p.id)}"><img src="${esc(p.preview)}" alt="" loading="lazy" decoding="async" width="160" height="160"><span>${esc(p.title)}</span></a></li>`;
  s.page('/', 'Space images, described', 'Images of space from NASA, with descriptions written by a small vision model, searchable by what they show.', `<h1>Space images, described</h1>
<p>${pictures.length} public-domain images from the NASA Image and Video Library. A small vision model writes a description of each image, so that the collection can be searched by what the pictures show, beyond their titles.</p>
<form class="search" action="/search" role="search"><input type="search" name="q" placeholder="Search, for example: rings seen edge-on" aria-label="Search the images"><button>Search</button></form>
<ul class="topics">${topics.map(t => `<li><a href="/t/${t.slug}">${TOPIC_NAMES[t.slug] ?? t.slug}</a> <small>${pictures.filter(p => p.topic === t.slug).length}</small></li>`).join('')}</ul>`);
  s.page('/search', 'Search · Space images, described', 'Search space images from NASA by what they show.', `<h1>Search the images</h1>
<form class="search" action="/search" role="search"><input type="search" name="q" aria-label="Search the images"><button>Search</button></form>
<p data-results-status></p><ul class="grid" data-results></ul>`);
  mkdirSync(join(dist, 'space-images/t'), { recursive: true });
  mkdirSync(join(dist, 'space-images/i'), { recursive: true });
  for (const t of topics) {
    const list = pictures.filter(p => p.topic === t.slug), name = TOPIC_NAMES[t.slug] ?? t.slug;
    s.page(`/t/${t.slug}`, `${name} · Space images, described`, `${list.length} NASA images of ${name.toLowerCase()}, with descriptions.`,
      `<h1>${name}</h1><ul class="grid">${list.map(card).join('')}</ul>`);
  }
  for (const p of pictures) {
    s.page(`/i/${encodeURIComponent(p.id)}`, `${p.title} · Space images, described`, p.description.slice(0, 150),
      `<article class="picture"><h1>${esc(p.title)}</h1><img src="https://images-assets.nasa.gov/image/${encodeURIComponent(p.id)}/${encodeURIComponent(p.id)}~medium.jpg" alt="" data-fallback="${esc(p.preview)}">
<p class="note" data-picture="${esc(p.id)}"></p>
<h2>Description by NASA</h2><p>${esc(p.description)}</p>
<p><small>${esc([p.center, p.date].filter(Boolean).join(' · '))} · <a href="https://images.nasa.gov/details/${encodeURIComponent(p.id)}" rel="noopener">NASA Image and Video Library</a> · <a href="/t/${p.topic}">${TOPIC_NAMES[p.topic] ?? p.topic}</a></small></p></article>`);
  }
  s.finish();
  writeFileSync(join(dist, 'space-images/pictures.json'), JSON.stringify(pictures.map(p => ({ id: p.id, title: p.title, topic: p.topic, preview: p.preview, description: p.description }))));
}
