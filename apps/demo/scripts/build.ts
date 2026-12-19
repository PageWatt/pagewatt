// Builds the demo site into dist/ and the job request into job-request.json.
// Usage: node scripts/build.ts <env>   (env/<env>.json: { url, api, cdn, site, runnerSite?, job? })
// runnerSite: the site id visitors lend under (the verified site, which can sell on the market); site: the search index.
//
// Local: cdn is the site itself (runner.js and search.js are copied in). Production: cdn.pagewatt.com.

import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { passages, readFables, type Fable } from './fables.ts';
import { themeCss, themeHeadScript, themeSwitchHtml, themeSwitchScript } from '../../../packages/design/static.ts';
import { wipeFiles } from '../../../packages/design/wipe.ts';

const here = import.meta.dirname, app = join(here, '..'), root = join(app, '..', '..');
const envName = process.argv[2] ?? 'local';
const env = JSON.parse(readFileSync(join(app, 'env', `${envName}.json`), 'utf8')) as { url: string; api: string; cdn: string; site: string; runnerSite?: string; job?: string };

const fables = readFables();
const all = fables.flatMap(passages);
const dist = join(app, 'dist');
// PageWatt brand: favicons and icons from brand/web (rendered by brand/render.ts), inline logo for the header.
const brand = join(root, 'brand');
const brandHead = readFileSync(join(brand, 'head.html'), 'utf8');
const logoPath = /d="([^"]+)"/.exec(readFileSync(join(brand, 'logo.svg'), 'utf8'))![1];
const logo = (size: number) => `<svg class="logo" viewBox="0 0 120 128" width="${size * 120 / 128}" height="${size}" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="${logoPath}"/></svg>`;
const copyBrand = (to: string) => { for (const f of readdirSync(join(brand, 'web'))) copyFileSync(join(brand, 'web', f), join(to, f)); };

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, 'fables'), { recursive: true });

// Live panel: filled by /demo.js from PageWatt.state() (what the visitor's browser is doing right now).
const live = '<div class="live" id="pw-live" aria-live="polite"></div>';
const esc = (s: string) => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
const cdn = env.cdn.replace(/\/$/, '');
if (cdn === '') {
  copyFileSync(join(root, 'packages', 'runner', 'dist', 'runner.js'), join(dist, 'runner.js'));
  copyFileSync(join(root, 'packages', 'widgets', 'dist', 'search.js'), join(dist, 'search.js'));
}

const page = (title: string, body: string, description: string, liveInFooter = true) => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
${themeHeadScript()}
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
${brandHead}<meta property="og:image" content="https://demo.pagewatt.com/og-image.png">
<meta name="theme-color" content="#fbfbfa" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0c0c0b" media="(prefers-color-scheme: dark)">
<link rel="stylesheet" href="/style.css">
<script src="/theme.js" defer></script>
<script src="/demo.js" data-site="${env.runnerSite ?? env.site}" data-api="${env.api}" defer></script>
<script src="${cdn}/runner.js" data-site="${env.runnerSite ?? env.site}" data-api="${env.api}" data-name="Aesop's Fables" data-position="center" defer></script>
<script src="${cdn}/search.js" defer></script>
</head>
<body>
<header><a class="home" href="/">Aesop's Fables</a><span class="tag">${logo(14)} a PageWatt demo</span>${themeSwitchHtml}</header>
<main>
${body}
</main>
<footer>
<p>This site shows no ads. Its readers can choose to lend part of their computer's processing power instead.</p>
${liveInFooter ? live : ''}
<p><a href="/wipe">Remove all my data</a> · <a href="https://pagewatt.com">About PageWatt</a></p>
<p>Text: <i>Aesop's Fables</i>, a new translation by V. S. Vernon Jones (1912). Public domain.</p>
</footer>
</body>
</html>
`;

const search = `<pagewatt-search site="${env.site}" job="${env.job ?? ''}" api="${env.api}" catalog="/catalog.json"></pagewatt-search>`;

// Home
const letters = new Map<string, Fable[]>();
for (const f of [...fables].sort((a, b) => sortKey(a).localeCompare(sortKey(b)))) {
  const l = sortKey(f)[0]!.toUpperCase();
  letters.set(l, [...(letters.get(l) ?? []), f]);
}
writeFileSync(join(dist, 'index.html'), page("Aesop's Fables, searchable by meaning", `
<section class="hero">
<h1>This site has no ads. Its search index was built by the browsers of its readers.</h1>
<p class="lede">Search ${fables.length} of Aesop's fables by meaning. The index was computed
in the browsers of visitors who agreed to lend part of their computer's processing power.</p>
${env.job ? search : '<p><i>Search index job not created yet.</i></p>'}
${live}
</section>
<h2>All fables</h2>
<div class="index">${[...letters].map(([l, fs]) => `<section><h3>${l}</h3><ul>${fs.map(f => `<li><a href="/fables/${f.slug}">${esc(f.title)}</a></li>`).join('')}</ul></section>`).join('')}</div>
`, "Aesop's Fables, searchable by meaning. The search index is built by readers' browsers instead of ads.", false));

// Fables
fables.forEach((f, i) => {
  const prev = fables[i - 1], next = fables[i + 1];
  writeFileSync(join(dist, 'fables', `${f.slug}.html`), page(`${f.title} · Aesop's Fables`, `
<article>
<h1>${esc(f.title)}</h1>
<p class="note" data-fable="${f.slug}" hidden></p>
${f.paragraphs.map(p => `<p>${esc(p)}</p>`).join('\n')}
${f.moral ? `<p class="moral">${esc(f.moral)}</p>` : ''}
</article>
<nav class="pager">${prev ? `<a href="/fables/${prev.slug}">← ${esc(prev.title)}</a>` : '<span></span>'}${next ? `<a href="/fables/${next.slug}">${esc(next.title)} →</a>` : ''}</nav>
${env.job ? `<h2 class="more">Search the fables</h2>${search}` : ''}
`, `${f.title}, from Aesop's Fables (1912 translation).`));
});

// Catalog for the widget, sitemap, styles
writeFileSync(join(dist, 'catalog.json'), JSON.stringify(all.map(p => ({ ref: p.ref, title: p.title, url: `/fables/${p.slug}`, text: p.text.replace(`${p.title}. `, '') }))));
writeFileSync(join(dist, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
<url><loc>${env.url}/</loc></url>
${fables.map(f => `<url><loc>${env.url}/fables/${f.slug}</loc></url>`).join('\n')}
</urlset>
`);
// Styles: the PageWatt tokens and theme switch (packages/design), then the site's own.
writeFileSync(join(dist, 'style.css'), themeCss() + readFileSync(join(app, 'site', 'style.css'), 'utf8'));
writeFileSync(join(dist, 'theme.js'), themeSwitchScript());
copyFileSync(join(app, 'site', 'demo.js'), join(dist, 'demo.js'));
copyBrand(dist);
for (const [f, text] of Object.entries(wipeFiles('demo.pagewatt.com'))) writeFileSync(join(dist, f), text); // /wipe: remove all my data
writeFileSync(join(dist, 'robots.txt'), `User-agent: *\nAllow: /\nSitemap: ${env.url}/sitemap.xml\n`);

// Job request: one task per passage, with the planted known answers.
const spec = JSON.parse(readFileSync(join(root, 'packages', 'spec', 'examples', 'embed-minilm.job.json'), 'utf8'));
const known = JSON.parse(readFileSync(join(app, 'source', 'known-answers.json'), 'utf8'));
if (known.model !== spec.model.sha256) throw new Error('known answers were computed with another model: run pnpm known-answers');
spec.name = 'demo-aesop-search';
// The job always names the public site, also when testing locally (jobs only process public content).
spec.source = { type: 'sitemap', url: 'https://demo.pagewatt.com/sitemap.xml', extract: 'main-text' };
spec.modes = ['own'];
writeFileSync(join(app, 'job-request.json'), JSON.stringify({ spec, inputs: all.map(p => ({ ref: p.ref, input: p.text })), knownAnswers: known.answers }));

console.log(`${envName}: ${fables.length} fables, ${all.length} passages → dist/ ; job ${env.job ?? '(not created yet)'}`);

function sortKey(f: Fable) { return f.title.replace(/^(The|A|An) /, ''); }
