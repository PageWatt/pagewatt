// Contributor side, in the runner's sandboxed worker: lazy-load the approved FHE program only when an
// encrypted task arrives. Nothing here is in runner.js; the worker imports this module on demand,
// so the runner stays under its 30 KB budget. Both files are checked against the registry's sha256
// before they run (principle 3: hashed programs only after review).

import { FHE_RUNTIME } from './job.ts';
import type { Seal } from './ckks.ts';

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const h = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

type Get = (url: string) => Promise<Response>;

async function fetchChecked(name: string, base: string, get: Get): Promise<ArrayBuffer> {
  const res = await get(base + name);
  if (!res.ok) throw new Error(`fhe runtime: ${name} HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  const want = FHE_RUNTIME.files.sha256[name];
  if ((await sha256Hex(buf)) !== want) throw new Error(`fhe runtime: ${name} does not match its registry hash`);
  return buf;
}

let loaded: Promise<Seal> | null = null;

/** Loads node-seal's module + wasm from the pinned URL, verified. ~1.5 MB, cached by the browser. */
/** `get`: the fetch to use (the runner's sandboxed worker passes its own, since its global fetch is locked). */
export function loadFheRuntime(base: string = FHE_RUNTIME.url, get: Get = url => fetch(url)): Promise<Seal> {
  loaded ??= (async () => {
    const [js, wasm] = await Promise.all([fetchChecked(FHE_RUNTIME.files.module, base, get), fetchChecked(FHE_RUNTIME.files.wasm, base, get)]);
    // Run the verified bytes, not a second download. Emscripten resolves paths from import.meta.url,
    // which a blob: URL breaks, so the verified text gets the pinned base URL in its place.
    const src = new TextDecoder().decode(js).replaceAll('import.meta.url', JSON.stringify(new URL(FHE_RUNTIME.files.module, base).href));
    const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    try {
      const factory = (await import(/* @vite-ignore */ url)).default as (o: object) => Promise<Seal>;
      return await factory({ wasmBinary: wasm });
    } finally {
      URL.revokeObjectURL(url);
    }
  })();
  return loaded;
}
