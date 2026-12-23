import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import { wipePlugin } from '../../packages/design/wipe.ts';
import { FEATURES, type Feature } from './src/features.ts';
import { externalLinks } from './src/links.ts';
import { buildAskIndex, collectPassages } from './src/ask/build.ts';

// pagewatt.com: a static multi-page site. Every page is a plain HTML file (index.html in a folder per
// URL). Shared parts live in partials/ and are put in at build time by the markers below, so pages
// stay readable without JavaScript and nothing is assembled in the browser:
//   <!--@head-->      favicons, styles, theme, link-preview tags, the site script
//   <!--@header-->    top navigation          <!--@footer-->  footer
//   <!--@docs-nav-->  the docs' left navigation
// Feature flags (src/features.ts) decide what is presented: a page with
// <meta name="pagewatt-feature" content="flag"> is only built when the flag is on, and
// <!--@if flag-->…<!--@else-->…<!--@endif--> keeps one side of a passage (also in partials).
// Icons and the link-preview image come from brand/web.
// Files in public/ are copied to the site root as they are (e.g. public/pagewatt-whitepaper.pdf, written
// by whitepaper/build.mjs). The flag "whitepaper" is on only when that PDF exists, so links to it are
// wrapped in <!--@if whitepaper--> and never point at a missing file.

const root = import.meta.dirname;
const ORIGIN = 'https://pagewatt.com';
const SKIP = new Set(['node_modules', 'dist', 'partials', 'src', 'public']);

/** Every .html file outside the folders above. */
function allPages(dir = root): string[] {
  return readdirSync(dir).flatMap(f => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return SKIP.has(f) ? [] : allPages(p);
    return f.endsWith('.html') ? [p] : [];
  });
}

/** Files copied as they are to the site root (outside Vite's publicDir, which is brand/web). */
const PUBLIC = join(root, 'public');
/** Every file under public/, subfolders included (e.g. downloads/pagewatt-worker.exe), as site paths with '/'. */
const publicFiles = (dir = PUBLIC): string[] => !existsSync(dir) ? [] : readdirSync(dir).flatMap(f =>
  statSync(join(dir, f)).isDirectory() ? publicFiles(join(dir, f)) : [relative(PUBLIC, join(dir, f)).split(sep).join('/')]);
/** Flags computed from files at build time rather than set in src/features.ts. */
const fileFlags = (): Record<string, boolean> => ({ whitepaper: existsSync(join(PUBLIC, 'pagewatt-whitepaper.pdf')) });

/** "a,!b": true when every flag named is on (and every "!flag" is off). Unknown names stop the build. */
function flagsOn(expr: string, where: string): boolean {
  const files = fileFlags();
  return expr.split(',').map(t => t.trim()).filter(Boolean).every(t => {
    const name = t.replace(/^!/, '');
    if (name in files) return files[name] !== t.startsWith('!');
    if (!(name in FEATURES)) throw new Error(`${where}: unknown feature flag "${name}" (see src/features.ts)`);
    return FEATURES[name as Feature] !== t.startsWith('!');
  });
}

/** The flags a page needs, from its <meta name="pagewatt-feature">; "" when it has none. */
const pageFlags = (path: string) => readFileSync(path, 'utf8').match(/<meta name="pagewatt-feature" content="([^"]*)">/)?.[1] ?? '';

/** "/docs/api/index.html" → "/docs/api/". */
const urlOf = (path: string) => path.replace(/index\.html$/, '').replace(/\.html$/, '');
const siteUrl = (path: string) => urlOf('/' + relative(root, path).split(sep).join('/'));

/** Pages built (their flags are on) and the URLs of pages left out. */
const pages = () => allPages().filter(p => flagsOn(pageFlags(p), relative(root, p)));
const hiddenUrls = () => new Set(allPages().filter(p => !flagsOn(pageFlags(p), relative(root, p))).map(siteUrl));

/** Resolves <!--@if …-->…<!--@else-->…<!--@endif--> blocks, innermost first. */
function applyFlags(html: string, where: string): string {
  const block = /<!--@if ([^>]*?)-->((?:(?!<!--@if )[\s\S])*?)<!--@endif-->/;
  for (let m = block.exec(html); m; m = block.exec(html)) {
    const [yes, no = '', extra] = m[2]!.split('<!--@else-->');
    if (extra !== undefined) throw new Error(`${where}: two @else in one @if ${m[1]}`);
    html = html.slice(0, m.index) + (flagsOn(m[1]!, where) ? yes : no) + html.slice(m.index + m[0].length);
  }
  if (/<!--@(if|else|endif)\b/.test(html)) throw new Error(`${where}: unbalanced @if/@else/@endif`);
  return html;
}

/** Docs pages get previous/next from the docs navigation, so pages left out are skipped. */
function docsPager(html: string, url: string): string {
  if (!url.startsWith('/docs/') || url.startsWith('/docs/step-by-step/')) return html;
  const order = [...applyFlags(partial('docs-nav'), 'partials/docs-nav.html').matchAll(/<a href="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map(m => ({ href: m[1]!, title: m[2]! }));
  const i = order.findIndex(o => o.href === url);
  if (i < 0) return html;
  const prev = order[i - 1], next = order[i + 1];
  const pager = `<nav class="pager" aria-label="Previous and next">${prev ? `<a class="prev" href="${prev.href}"><small>Previous</small>${prev.title}</a>` : ''}${next ? `<a class="next" href="${next.href}"><small>Next</small>${next.title}</a>` : ''}</nav>`;
  return html.replace(/<nav class="pager"[\s\S]*?<\/nav>/, pager);
}

/** Links to pages that are left out; the build stops on them, all listed at once. */
function badLinks(html: string, where: string, hidden: Set<string>): string[] {
  return [...html.matchAll(/href="(?:https:\/\/pagewatt\.com)?(\/[^"#?]*)/g)]
    .map(([, path]) => (/\/$|\.[a-z]+$/.test(path!) ? path! : path + '/'))
    .filter(url => hidden.has(url))
    .map(url => `${where} links to ${url}, a page whose feature flag is off`);
}

const themeHead = readFileSync(join(root, '../../packages/design/theme-head.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').trim();
const partial = (name: string) => readFileSync(join(root, 'partials', `${name}.html`), 'utf8');
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

function layout(): Plugin {
  const problems: string[] = [];
  return {
    name: 'pagewatt-site-layout',
    transformIndexHtml: {
      order: 'pre',
      handler(html, ctx) {
        const url = urlOf(ctx.path);
        const title = html.match(/<title>([^<]*)<\/title>/)?.[1] ?? 'PageWatt';
        const description = html.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? '';
        // Current page in navigation: exact match for links, section prefix for data-nav.
        const mark = (s: string) => s
          .replace(new RegExp(`<a href="${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`, 'g'), `<a aria-current="page" href="${url}"`)
          .replace(/data-nav="([^"]+)"/g, (m, prefix: string) => (url.startsWith(prefix) ? `${m} data-active` : m));
        const where = ctx.path;
        const out = html
          .replace('<!--@head-->', partial('head')
            .replaceAll('{{url}}', ORIGIN + url)
            .replaceAll('{{title}}', esc(title.replace(/&amp;/g, '&')))
            .replaceAll('{{description}}', description)
            .replace('{{themeHead}}', themeHead))
          .replace('<!--@header-->', mark(partial('header')))
          .replace('<!--@footer-->', mark(partial('footer')))
          .replace('<!--@docs-nav-->', mark(partial('docs-nav')));
        const flagged = externalLinks(docsPager(applyFlags(out, where), url));
        if (ctx.server === undefined) problems.push(...badLinks(flagged, where, hiddenUrls()));
        return flagged;
      }
    },
    // public/ in development: serve its files at the root, like the build does.
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const name = decodeURIComponent((req.url ?? '').split('?')[0]!.slice(1));
        if (!publicFiles().includes(name)) return next();
        if (name.endsWith('.pdf')) res.setHeader('content-type', 'application/pdf');
        res.end(readFileSync(join(PUBLIC, name)));
      });
    },
    // robots.txt and a sitemap of every page (404 excluded); public/ copied to the root.
    generateBundle() {
      for (const f of publicFiles()) this.emitFile({ type: 'asset', fileName: f, source: readFileSync(join(PUBLIC, f)) });
      if (problems.length) this.error(`Links to pages left out by src/features.ts (wrap them in <!--@if flag-->):\n  ${[...new Set(problems)].join('\n  ')}`);
      const urls = pages().map(siteUrl).filter(u => u !== '/404').sort();
      this.emitFile({ type: 'asset', fileName: 'sitemap.xml', source:
        `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map(u => `  <url><loc>${ORIGIN}${u}</loc></url>`).join('\n')}\n</urlset>\n` });
      this.emitFile({ type: 'asset', fileName: 'robots.txt', source: `User-agent: *\nAllow: /\nSitemap: ${ORIGIN}/sitemap.xml\n` });
    }
  };
}

/**
 * AskBot (/ask/): after the pages are written, their passages (and SPEC.md's) with MiniLM vectors
 * go to dist/ask/index.json. The browser fetches it only when the assistant is opened.
 */
function askIndex(): Plugin {
  return {
    name: 'pagewatt-ask-index',
    apply: 'build',
    async writeBundle(options, bundle) {
      const pages: Record<string, string> = {};
      for (const [name, out] of Object.entries(bundle)) if (name.endsWith('.html') && out.type === 'asset') pages[name] = String(out.source);
      const spec = join(root, '../../SPEC.md');
      const passages = collectPassages(pages, existsSync(spec) ? readFileSync(spec, 'utf8') : null);
      const job = JSON.parse(readFileSync(join(root, '../../packages/spec/examples/embed-minilm.job.json'), 'utf8'));
      const index = await buildAskIndex(passages, job, join(root, 'node_modules/.cache/pagewatt-ask'), s => this.info(s));
      const dir = join(options.dir ?? join(root, 'dist'), 'ask');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'index.json'), JSON.stringify(index));
      this.info(`ask index: ${passages.length} passages, ${index.vectors.filter(Boolean).length} with vectors`);
    }
  };
}

export default defineConfig({
  publicDir: '../../brand/web',
  plugins: [layout(), wipePlugin('pagewatt.com'), askIndex()],
  build: {
    target: 'es2022', outDir: 'dist', emptyOutDir: false, // keep the previous hashed assets: pages cached at the edge during a deploy still find their CSS
    rolldownOptions: { input: Object.fromEntries(pages().map(p => [relative(root, p).split(sep).join('/').replace(/\.html$/, ''), p])) }
  }
});
