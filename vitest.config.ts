import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts', 'bench/test/**/*.test.ts', 'sdk/js/test/**/*.test.ts'],
    // node-seal 7 (packages/fhe) uses WebAssembly exnref: on by default in browsers, behind a flag in Node 24.
    execArgv: ['--experimental-wasm-exnref']
  }
});
