// cdn.pagewatt.com/manage.js: the "Manage downloads" panel, an ES module that runner.js imports only when
// the visitor opens it (runner.js stays under 30 KB gzipped). Built after runner.js, into the same dist/.
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    target: 'es2022',
    outDir: 'dist',
    emptyOutDir: false,
    lib: { entry: 'src/manage-ui.ts', formats: ['es'], fileName: () => 'manage.js' }
  }
});
