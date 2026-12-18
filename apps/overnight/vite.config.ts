import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from 'vite';

// Icons and the link-preview image come from brand/web; the app's own manifest and service worker
// (static/) are added on top, at the root.
const statics = join(import.meta.dirname, 'static');
export default defineConfig({
  publicDir: '../../brand/web',
  build: { target: 'es2022', outDir: 'dist', emptyOutDir: true },
  worker: { format: 'es' },
  plugins: [{
    name: 'overnight-static',
    generateBundle() {
      for (const f of readdirSync(statics)) this.emitFile({ type: 'asset', fileName: f, source: readFileSync(join(statics, f)) });
    }
  }]
});
