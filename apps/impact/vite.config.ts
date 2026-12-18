import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import { wipePlugin } from '../../packages/design/wipe.ts';

// Favicons, app icons and the link-preview image come from brand/web (rendered by brand/render.ts).
// The theme script (packages/design/theme-head.js) goes inline at the top of <head>, so the saved
// light or dark theme applies before first paint. The impact Worker sends no CSP, so no hash is needed.
const themeHead = readFileSync(new URL('../../packages/design/theme-head.js', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').trim();

export default defineConfig({
  publicDir: '../../brand/web',
  build: { target: 'es2022', outDir: 'dist', emptyOutDir: true },
  plugins: [{ name: 'pagewatt-theme-head', transformIndexHtml: html => html.replace('<!--@theme-head-->', `<script>${themeHead}</script>`) }, wipePlugin('impact.pagewatt.com', 'Your saved impact keys are removed from this list (the stats stay on the server unless you delete them: see the docs).')]
});
