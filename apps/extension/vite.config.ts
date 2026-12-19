// Two pages (the popup, and the bridge that PageWatt sites embed) and the background script. No remote code.
import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  build: {
    target: 'es2022', outDir: 'dist', emptyOutDir: true, modulePreload: false,
    rollupOptions: {
      input: { popup: 'popup.html', bridge: 'bridge.html', background: 'src/background.ts' },
      output: { entryFileNames: '[name].js', chunkFileNames: '[name].js', assetFileNames: '[name][extname]' }
    }
  }
});
