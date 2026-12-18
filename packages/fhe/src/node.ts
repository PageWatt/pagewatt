// Loading SEAL from the node-seal package (Node, tests, customer-side scripts). Browsers' sandboxed
// workers load the pinned, hash-checked copy instead (browser.ts), so this import stays out of runner.js.

import type { Seal } from './ckks.ts';

let sealPromise: Promise<Seal> | null = null;
/** Lazy-loads the SEAL WebAssembly module (1.4 MB wasm). Loaded once per process. */
export function loadSeal(options?: { locateFile?: (path: string) => string }): Promise<Seal> {
  sealPromise ??= import('node-seal').then((m) => m.default(options ?? {}));
  return sealPromise;
}
