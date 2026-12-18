import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from 'vite';
import { wipePlugin } from '../../packages/design/wipe.ts';

// Icons and the link-preview image come from brand/web; the app's own manifest and service worker
// (static/) are added on top, at the root.
// The theme script (packages/design/theme-head.js) goes inline at the top of <head> (no flash;
// this static app sends no CSP).
const statics = join(import.meta.dirname, 'static');
const themeHead = readFileSync(join(import.meta.dirname, '../../packages/design/theme-head.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').trim();
export default defineConfig({
  publicDir: '../../brand/web',
  // Two pages: the overnight app (/) and the desktop worker (/desktop/, opened by apps/desktop's launcher).
  build: { target: 'es2022', outDir: 'dist', emptyOutDir: true, rolldownOptions: { input: { main: join(import.meta.dirname, 'index.html'), desktop: join(import.meta.dirname, 'desktop/index.html') } } },
  worker: { format: 'es' },
  plugins: [{ name: 'pagewatt-theme-head', transformIndexHtml: html => html.replace('<!--@theme-head-->', `<script>${themeHead}</script>`) }, {
    name: 'overnight-static',
    generateBundle() {
      for (const f of readdirSync(statics)) this.emitFile({ type: 'asset', fileName: f, source: readFileSync(join(statics, f)) });
    }
  }, wipePlugin('overnight.pagewatt.com', 'If this device is signed in to an organization\'s private fleet, its device key and pairing secret are removed too, so it can no longer get work: also remove it on the dashboard\'s Private fleet page, and sign in again to rejoin.')]
});
