import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';

// Favicons come from brand/web. The theme script goes inline at the top of <head>, so the saved theme applies before first paint.
const themeHead = readFileSync(new URL('../../packages/design/theme-head.js', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').trim();

export default defineConfig({
  publicDir: '../../brand/web',
  build: { target: 'es2022', outDir: 'dist', emptyOutDir: true },
  worker: { format: 'es' },
  plugins: [{ name: 'pagewatt-theme-head', transformIndexHtml: html => html.replace('<!--@theme-head-->', `<script>${themeHead}</script>`) }]
});
