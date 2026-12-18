// Builds tales.pagewatt.com from Grimms' Fairy Tales (public domain). Whatever is in head.html goes
// into every page's <head>, and search.html onto the home page: that is where an owner pastes PageWatt.

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { themeCss, themeHeadScript, themeSwitchHtml, themeSwitchScript } from '../../../packages/design/static.ts';
import { wipeFiles } from '../../../packages/design/wipe.ts';

const app = join(import.meta.dirname, '..'), dist = join(app, 'dist'), root = join(app, '..', '..');
// PageWatt brand: favicons and icons from brand/web (rendered by brand/render.ts), inline logo for the header.
const brand = join(root, 'brand');
const brandHead = readFileSync(join(brand, 'head.html'), 'utf8');
const logoPath = /d="([^"]+)"/.exec(readFileSync(join(brand, 'logo.svg'), 'utf8'))![1];
const logo = (size: number) => `<svg class="logo" viewBox="0 0 120 128" width="${size * 120 / 128}" height="${size}" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="${logoPath}"/></svg>`;
const copyBrand = (to: string) => { for (const f of readdirSync(join(brand, 'web'))) copyFileSync(join(brand, 'web', f), join(to, f)); };

const URL_BASE = 'https://tales.pagewatt.com';
const raw = readFileSync(join(app, 'source', 'grimms-fairy-tales.txt'), 'utf8').replace(/\r/g, '');
const lines = raw.split('\n');
const start = lines.findIndex((l, i) => i > 100 && l === 'THE GOLDEN BIRD');
const end = lines.findIndex(l => l.startsWith('*** END OF THE PROJECT'));
const body = lines.slice(start, end);

interface Tale { slug: string; title: string; paragraphs: string[] }
const tales: Tale[] = [];
const titleCase = (s: string) => s.toLowerCase().replace(/(^|[\s(-])([a-z])/g, (_, a, b) => a + b.toUpperCase()).replace(/\b(And|The|Of|In|A|To|Who|What|Was)\b/g, (w, _a, i) => (i === 0 ? w : w.toLowerCase()));
let cur: { title: string; text: string[] } | null = null;
const flush = () => {
  if (!cur) return;
  const paragraphs = cur.text.join('\n').split(/\n\s*\n/).map(p => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (paragraphs.length) tales.push({ slug: '', title: titleCase(cur.title), paragraphs });
};
body.forEach((l, i) => {
  if (/^[A-Z][A-Z ,'’\-]{3,}$/.test(l) && body[i + 1] === '' && (i === 0 || body[i - 1] === '')) { flush(); cur = { title: l, text: [] }; }
  else cur?.text.push(l);
});
flush();
const seen = new Set<string>();
for (const t of tales) {
  let s = t.title.toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  while (seen.has(s)) s += '-2';
  seen.add(s); t.slug = s;
}

// A few chapters of the LibriVox recording (public domain), for transcription jobs. Chapter n is tale n.
const LIBRIVOX = 'https://archive.org/download/grimmsfairytales_2104_librivox';
const AUDIO_CHAPTERS = [3, 5, 6, 11];
const cache = join(app, 'cache');
mkdirSync(cache, { recursive: true });
const audio = new Map<string, string>();
for (const n of AUDIO_CHAPTERS) {
  const file = `fairytales_${String(n).padStart(2, '0')}_grimm_64kb.mp3`;
  if (!existsSync(join(cache, file))) {
    const r = await fetch(`${LIBRIVOX}/${file}`);
    if (!r.ok) throw new Error(`${file}: ${r.status}`);
    writeFileSync(join(cache, file), Buffer.from(await r.arrayBuffer()));
  }
  audio.set(tales[n - 1]!.slug, file);
}

const head = readFileSync(join(app, 'head.html'), 'utf8');
const search = readFileSync(join(app, 'search.html'), 'utf8');
const esc = (s: string) => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
const page = (title: string, main: string) => `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">${themeHeadScript()}<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<link rel="stylesheet" href="/style.css"><script src="/theme.js" defer></script>
${brandHead}${head}
</head><body><nav><a href="/">Grimms' Fairy Tales</a>${themeSwitchHtml}</nav>
<main>${main}</main>
<footer>Grimms' Fairy Tales, English translation (19th century). Public domain. ${logo(12)} A PageWatt test site. <a href="/wipe">Remove all my data</a>.</footer></body></html>
`;

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, 'tales'), { recursive: true });
mkdirSync(join(dist, 'audio'), { recursive: true });
copyBrand(dist);
for (const [f, text] of Object.entries(wipeFiles('tales.pagewatt.com'))) writeFileSync(join(dist, f), text); // /wipe: remove all my data
// Styles: the PageWatt tokens and theme switch (packages/design), then this site's own few rules.
writeFileSync(join(dist, 'style.css'), themeCss() + `
body { margin: 0 auto; max-width: 720px; padding: 0 18px 40px; font: 18px/1.65 var(--pw-font-serif); color: var(--pw-text); background: var(--pw-bg); }
a { color: var(--pw-link); text-underline-offset: 2px; }
:focus-visible { outline: 2px solid var(--pw-focus); outline-offset: 2px; }
nav { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 0; border-bottom: 1px solid var(--pw-border); font: 600 15px var(--pw-font-sans); }
nav > a { color: var(--pw-text); text-decoration: none; }
h1 { font-size: clamp(26px, 5vw, 32px); line-height: 1.2; }
ul { columns: 2 240px; } li { font-size: 16px; } li a { display: inline-block; padding: 2px 0; }
audio { width: 100%; max-width: 480px; color-scheme: light dark; }
figure { margin: 16px 0; } figcaption { font: 13px var(--pw-font-sans); color: var(--pw-text-muted); }
footer { margin-top: 40px; padding-top: 12px; border-top: 1px solid var(--pw-border); font: 13px/1.5 var(--pw-font-sans); color: var(--pw-text-muted); }
.logo { vertical-align: -2px; }
:root { --pagewatt-text: var(--pw-text); --pagewatt-muted: var(--pw-text-muted); --pagewatt-border: var(--pw-border-strong); --pagewatt-bg: var(--pw-surface); --pagewatt-link: var(--pw-link); --pagewatt-focus: var(--pw-focus); }
@media (pointer: coarse) { li a { padding: 8px 0; } }
`);
writeFileSync(join(dist, 'theme.js'), themeSwitchScript());
for (const file of audio.values()) copyFileSync(join(cache, file), join(dist, 'audio', file));
writeFileSync(join(dist, 'index.html'), page("Grimms' Fairy Tales", `<h1>Grimms' Fairy Tales</h1>
<p>${tales.length} tales collected by the Brothers Grimm.</p>
${search}
<ul>${tales.map(t => `<li><a href="/tales/${t.slug}">${esc(t.title)}</a></li>`).join('')}</ul>`));
const player = (file: string) => `<figure><audio controls preload="none" src="/audio/${file}"></audio>
<figcaption>Read by a LibriVox volunteer (public domain).</figcaption></figure>`;
for (const t of tales) writeFileSync(join(dist, 'tales', `${t.slug}.html`), page(`${t.title} · Grimms' Fairy Tales`,
  `<article><h1>${esc(t.title)}</h1>${audio.has(t.slug) ? player(audio.get(t.slug)!) : ''}${t.paragraphs.map(p => `<p>${esc(p)}</p>`).join('\n')}</article>`));
writeFileSync(join(dist, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${tales.map(t => `<url><loc>${URL_BASE}/tales/${t.slug}</loc></url>`).join('\n')}\n</urlset>\n`);
writeFileSync(join(dist, 'robots.txt'), `User-agent: *\nAllow: /\nSitemap: ${URL_BASE}/sitemap.xml\n`);
console.log(`audio: ${[...audio.keys()].join(', ')}`);
console.log(`${tales.length} tales → dist/ ${head.includes('runner.js') ? '(with PageWatt snippet)' : '(no PageWatt snippet yet)'}`);
