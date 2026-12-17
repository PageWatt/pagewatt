import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    target: 'es2022',
    outDir: 'dist',
    emptyOutDir: true,
    lib: { entry: 'src/search.ts', name: 'PageWattSearch', formats: ['iife'], fileName: () => 'search.js' }
  },
  worker: { format: 'es' }
});
