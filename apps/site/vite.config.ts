import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import { wipePlugin } from '../../packages/design/wipe.ts';

// pagewatt.com: a static multi-page site. Every page is a plain HTML file (index.html in a folder per
// URL). Shared parts live in partials/ and are put in at build time by the markers below, so pages
// stay readable without JavaScript and nothing is assembled in the browser:
//   <!--@head-->      favicons, styles, theme, link-preview tags, the site script
//   <!--@header-->    top navigation          <!--@footer-->  footer
//   <!--@docs-nav-->  the docs' left navigation
// Icons and the link-preview image come from brand/web.

const root = import.meta.dirname;
const ORIGIN = 'https://pagewatt.com';
const SKIP = new Set(['node_modules', 'dist', 'partials', 'src', 'public']);

/** Every page: all .html files outside the folders above. */
function pages(dir = root): string[] {
  return readdirSync(dir).flatMap(f => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return SKIP.has(f) ? [] : pages(p);
    return f.endsWith('.html') ? [p] : [];
  });
}

/** "/docs/api/index.html" → "/docs/api/". */
const urlOf = (path: string) => path.replace(/index\.html$/, '').replace(/\.html$/, '');

const themeHead = readFileSync(join(root, '../../packages/design/theme-head.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').trim();
const partial = (name: string) => readFileSync(join(root, 'partials', `${name}.html`), 'utf8');
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

function layout(): Plugin {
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
        return html
          .replace('<!--@head-->', partial('head')
            .replaceAll('{{url}}', ORIGIN + url)
            .replaceAll('{{title}}', esc(title.replace(/&amp;/g, '&')))
            .replaceAll('{{description}}', description)
            .replace('{{themeHead}}', themeHead))
          .replace('<!--@header-->', mark(partial('header')))
          .replace('<!--@footer-->', mark(partial('footer')))
          .replace('<!--@docs-nav-->', mark(partial('docs-nav')));
      }
    },
    // robots.txt and a sitemap of every page (404 excluded).
    generateBundle() {
      const urls = pages().map(p => urlOf('/' + relative(root, p).split(sep).join('/'))).filter(u => u !== '/404').sort();
      this.emitFile({ type: 'asset', fileName: 'sitemap.xml', source:
        `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map(u => `  <url><loc>${ORIGIN}${u}</loc></url>`).join('\n')}\n</urlset>\n` });
      this.emitFile({ type: 'asset', fileName: 'robots.txt', source: `User-agent: *\nAllow: /\nSitemap: ${ORIGIN}/sitemap.xml\n` });
    }
  };
}

export default defineConfig({
  publicDir: '../../brand/web',
  plugins: [layout(), wipePlugin('pagewatt.com')],
  build: {
    target: 'es2022', outDir: 'dist', emptyOutDir: true,
    rolldownOptions: { input: Object.fromEntries(pages().map(p => [relative(root, p).split(sep).join('/').replace(/\.html$/, ''), p])) }
  }
});
