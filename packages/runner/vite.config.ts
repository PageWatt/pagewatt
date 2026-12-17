// One self-contained file per entry: the worker is inlined, so a site adds a single <script>.
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    target: 'es2022',
    outDir: 'dist',
    emptyOutDir: true,
    lib: { entry: 'src/main.ts', name: 'PageWatt', formats: ['iife'], fileName: () => 'runner.js' }
  },
  worker: { format: 'es' }
});
