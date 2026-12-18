import { defineConfig } from 'vite';
// Favicons and icons come from brand/web (rendered by brand/render.ts).
export default defineConfig({ publicDir: '../../brand/web', build: { target: 'es2022', outDir: 'dist', emptyOutDir: true } });
