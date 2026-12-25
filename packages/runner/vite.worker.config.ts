// The sandboxed worker on its own (served as cdn.pagewatt.com/worker-<hash>.js), built first. runner.js (vite.config.ts) pins its
// SHA-256 and loads it only once work starts (src/worker-remote.ts).
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    target: 'es2022',
    outDir: 'dist',
    emptyOutDir: true,
    lib: { entry: 'src/worker.ts', formats: ['es'], fileName: () => 'worker.js' },
    rollupOptions: { output: { inlineDynamicImports: true } }
  }
});
