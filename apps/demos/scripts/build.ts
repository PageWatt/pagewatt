// Builds dist/poems, dist/candle, dist/audiobooks, dist/space-images, dist/artworks, dist/math and dist/shared. The AI notes are not in the pages:
// site/notes.js (audiobooks.js, pictures.js, math.js) reads /notes.json or runs on demand.
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { themeCss, themeHeadScript, themeSwitchHtml, themeSwitchScript } from '../../../packages/design/static.ts';
import { wipeFiles } from '../../../packages/design/wipe.ts';
import { lectures, poems } from './texts.ts';
import { buildArtworks, buildAudiobooks, buildSpaceImages } from './public-domain.ts';
import { buildMath } from './math.ts';

const app = join(import.meta.dirname, '..'), dist = join(app, 'dist'), brand = join(app, '../../brand');
const esc = (s: string) => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
const brandHead = readFileSync(join(brand, 'head.html'), 'utf8');
const MARKET = 'https://pagewatt.com/market/';

export type SiteBuilder = typeof site;
function site(dir: string, name: string, source: string, script = 'notes.js', about = '', opts: { runner?: boolean; footer?: string } = {}) {
  const out = join(dist, dir), host = `${dir}.pagewatt.com`, paths: string[] = [];
  mkdirSync(out, { recursive: true });
  for (const [f, text] of Object.entries(wipeFiles(host))) writeFileSync(join(out, f), text);
  return {
    page(path: string, title: string, description: string, main: string) {
      paths.push(path);
      const file = join(out, path === '/' ? 'index.html' : `${path.slice(1)}.html`);
      writeFileSync(file, `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">${themeHeadScript()}<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="${esc(description)}">
<link rel="stylesheet" href="/style.css"><script src="/theme.js" defer></script><script src="/${script}" defer></script>
${opts.runner === false ? '' : `<script src="https://cdn.pagewatt.com/runner.js" data-site="${dir}-pagewatt-com" data-name="${esc(name)}" defer></script>`}
${brandHead}</head><body><nav><a href="/">${esc(name)}</a>${themeSwitchHtml}</nav>
<main>${main}</main>
<footer><p>${source}</p>${opts.footer ?? `<p>This is a demonstration site of <a href="https://pagewatt.com/">PageWatt</a>. The notes marked AI are written by small AI models and can be wrong. They are produced by PageWatt's own standing orders on the <a href="${MARKET}">live market</a>, in the browsers and computers that lend it processing power. No money is paid for this work.${about} <a href="/wipe">Remove my data</a>.</p>`}</footer></body></html>
`);
    },
    finish() {
      writeFileSync(join(out, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${paths.map(p => `<url><loc>https://${host}${p}</loc></url>`).join('\n')}\n</urlset>\n`);
      writeFileSync(join(out, 'robots.txt'), `User-agent: *\nAllow: /\nSitemap: https://${host}/sitemap.xml\n`);
    }
  };
}

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, 'shared'), { recursive: true });
cpSync(join(brand, 'web'), join(dist, 'shared'), { recursive: true });
writeFileSync(join(dist, 'shared/style.css'), themeCss() + readFileSync(join(app, 'site/style.css'), 'utf8'));
writeFileSync(join(dist, 'shared/theme.js'), themeSwitchScript());
for (const f of ['notes.js', 'audiobooks.js', 'pictures.js', 'math.js']) copyFileSync(join(app, 'site', f), join(dist, 'shared', f));
// Static copies made by scripts/wordpress.ts and scripts/wiki.ts (not rebuilt here: they need WordPress Playground).
for (const d of ['wordpress', 'wiki']) if (existsSync(join(app, 'static', d))) cpSync(join(app, 'static', d), join(dist, d), { recursive: true });

const P = poems(), poemSite = site('poems', 'Poems by Emily Dickinson', 'Poems by Emily Dickinson, three series, 1890 to 1896. Public domain, from Project Gutenberg.');
mkdirSync(join(dist, 'poems/p'), { recursive: true });
poemSite.page('/', 'Poems by Emily Dickinson', 'Poems by Emily Dickinson, with notes written by a small language model.', `<h1>Poems by Emily Dickinson</h1>
<p>${P.length} poems. A small language model writes a note on each poem, and a second model estimates its tone.</p>
<h2>Search by meaning</h2>
<p>The search compares the meaning of a question with each poem, using an index built by readers' browsers.</p>
<pagewatt-search site="poems-pagewatt-com"></pagewatt-search><script src="https://cdn.pagewatt.com/search.js" defer></script>
<p class="filter" data-tones hidden></p>
<ul class="poems">${P.map(p => `<li data-ref="${p.slug}"><a href="/p/${p.slug}">${esc(p.title)}</a></li>`).join('')}</ul>`);
P.forEach((p, i) => {
  const next = P[(i + 1) % P.length]!;
  const stanzas = p.lines.join('\n').split(/\n\s*\n/).map(s => `<p>${s.split('\n').map(esc).join('<br>')}</p>`).join('');
  poemSite.page(`/p/${p.slug}`, `${p.title} · Emily Dickinson`, `“${p.title}”, a poem by Emily Dickinson.`,
    `<article class="poem"><h1>${esc(p.title)}</h1><p class="note" data-poem="${p.slug}"></p>${stanzas}</article><p><a href="/p/${next.slug}">Next poem: ${esc(next.title)}</a></p>`);
});
poemSite.finish();

const L = lectures(), candle = site('candle', 'The Chemical History of a Candle', 'Michael Faraday, The Chemical History of a Candle, lectures given in 1860 and 1861, edited by William Crookes. Public domain, from Project Gutenberg.');
candle.page('/', 'The Chemical History of a Candle', 'Six lectures by Michael Faraday, with short summaries written by a small language model.', `<h1>The Chemical History of a Candle</h1>
<p>Six lectures for young people by Michael Faraday. A small language model writes a summary for each part of the text.</p>
<h2>Search by meaning</h2>
<p>The search compares the meaning of a question with each part of the lectures, using an index built by readers' browsers.</p>
<pagewatt-search site="candle-pagewatt-com"></pagewatt-search><script src="https://cdn.pagewatt.com/search.js" defer></script>
<ul>${L.map(l => `<li><a href="/${l.slug}">${l.title}</a><br><small>${esc(l.about)}</small></li>`).join('')}</ul>`);
L.forEach((l, i) => candle.page(`/${l.slug}`, `${l.title} · The Chemical History of a Candle`, l.about.slice(0, 150),
  `<article><h1>${l.title}</h1><p><em>${esc(l.about)}</em></p>${l.parts.map(p => `<section><p class="note" data-part="${p.ref}"></p>${p.paragraphs.map(x => `<p>${esc(x)}</p>`).join('')}</section>`).join('')}</article>
${L[i + 1] ? `<p><a href="/${L[i + 1]!.slug}">Next: ${L[i + 1]!.title}</a></p>` : ''}`));
candle.finish();
buildAudiobooks(site);
buildSpaceImages(site);
buildArtworks(site);
buildMath(site);
console.log(`${P.length} poems; ${L.length} lectures in ${L.reduce((s, l) => s + l.parts.length, 0)} parts → dist/`);
