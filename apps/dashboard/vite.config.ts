import { defineConfig } from 'vite';
// Favicons, app icons and the link-preview image come from brand/web (rendered by brand/render.ts).
export default defineConfig({ publicDir: '../../brand/web', build: { target: 'es2022', outDir: 'dist', emptyOutDir: true } });
