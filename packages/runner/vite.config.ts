// runner.js, the file sites add with one <script>. Its sandboxed worker is dist/worker.js (vite.worker.config.ts,
// built first): runner.js pins that file's SHA-256 and fetches it only once work starts (src/worker-remote.ts).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const here = fileURLToPath(new URL('.', import.meta.url));
const workerSha = createHash('sha256').update(readFileSync(here + 'dist/worker.js')).digest('hex');

export default defineConfig({
  define: { __WORKER_SHA256__: JSON.stringify(workerSha) },
  resolve: { alias: [{ find: /^\.\/worker-source\.ts$/, replacement: here + 'src/worker-remote.ts' }] },
  build: {
    target: 'es2022',
    outDir: 'dist',
    emptyOutDir: false,
    lib: { entry: 'src/main.ts', name: 'PageWatt', formats: ['iife'], fileName: () => 'runner.js' }
  },
  worker: { format: 'es' }
});
