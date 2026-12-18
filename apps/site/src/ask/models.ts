// AskBot: the models it can download, and where they are kept in this browser. Exported for the
// downloads manager (list, check, delete), and used by the assistant itself.
//
// Where the files go:
//   - MiniLM (search) and the WebLLM module: the Cache API, cache "pagewatt-files", keyed by URL (shared
//     with the PageWatt sandbox, which checks every file's sha256 on each load);
//   - Qwen2.5 weights and their model library: WebLLM's IndexedDB caches ("webllm/model", "webllm/wasm",
//     "webllm/config"), keyed by URL.

import { RUNTIMES, WEBLLM_LIBS, type JobSpec } from '@pagewatt/spec';
import embedJobJson from '@pagewatt/spec/examples/embed-minilm.job.json';
import small from '@pagewatt/spec/examples/generate-qwen2.5-0.5b.job.json';
import large from '@pagewatt/spec/examples/generate-qwen2.5-1.5b.job.json';

export const EMBED_JOB = embedJobJson as unknown as JobSpec;
/** The language models, largest first. */
export const LLMS = [
  { job: large as unknown as JobSpec, name: 'Qwen2.5 1.5B' },
  { job: small as unknown as JobSpec, name: 'Qwen2.5 0.5B' }
];
export type Llm = (typeof LLMS)[number];
/** WebLLM's reviewed module (lib/index.js), about 6.8 MB. */
export const RUNTIME_BYTES = 6_800_000;
/** The search model's runtime: transformers.js 3.8.1 and ONNX Runtime's WebAssembly engine (measured 18 Dec 2026). */
export const SEARCH_RUNTIME_BYTES = 22_530_000;

export interface AskModel {
  /** Hugging Face repo, or "webllm" for the runtime module. */
  id: string;
  name: string;
  /** What it is for, in plain words. */
  purpose: string;
  bytes: number;
  store: 'cache' | 'indexeddb';
}

/** Everything AskBot may have downloaded into this browser. */
export function askModels(): AskModel[] {
  return [
    { id: EMBED_JOB.model.id, name: 'MiniLM (all-MiniLM-L6-v2, 8-bit)', purpose: 'AskBot: finds passages by meaning', bytes: EMBED_JOB.model.bytes!.wasm!, store: 'cache' },
    { id: 'transformers.js', name: `transformers.js ${RUNTIMES['transformers.js@3']?.version ?? '3'} runtime`, purpose: 'AskBot: runs the search model', bytes: SEARCH_RUNTIME_BYTES, store: 'cache' },
    { id: 'webllm', name: `WebLLM ${RUNTIMES['webllm@0.2']!.version} runtime`, purpose: 'AskBot: runs the language model', bytes: RUNTIME_BYTES, store: 'cache' },
    ...LLMS.map(m => ({ id: m.job.model.id, name: m.name, purpose: 'AskBot: writes the answers', bytes: m.job.model.bytes!.webgpu!, store: 'indexeddb' as const }))
  ];
}

/** URL prefixes under which a model's files are stored. */
function prefixes(id: string): string[] {
  if (id === 'webllm') return [RUNTIMES['webllm@0.2']!.url];
  if (id === 'transformers.js') { const u = RUNTIMES['transformers.js@3']!.url; return [u.slice(0, u.lastIndexOf('/') + 1)]; }
  const lib = WEBLLM_LIBS[id];
  return [`https://huggingface.co/${id}/`, ...(lib ? [lib.url] : [])];
}

const WEBLLM_DBS = ['webllm/model', 'webllm/wasm', 'webllm/config'];

/** Visits the keys of WebLLM's IndexedDB caches that start with one of the prefixes; deletes them if asked. */
async function webllmKeys(starts: string[], remove: boolean): Promise<number> {
  const known = typeof indexedDB.databases === 'function' ? new Set((await indexedDB.databases()).map(d => d.name)) : new Set(WEBLLM_DBS);
  let n = 0;
  for (const name of WEBLLM_DBS.filter(d => known.has(d))) {
    n += await new Promise<number>(resolve => {
      const req = indexedDB.open(name);
      req.onerror = () => resolve(0);
      req.onupgradeneeded = () => req.transaction?.abort(); // the database does not exist: don't create it
      req.onsuccess = () => {
        const db = req.result;
        const stores = [...db.objectStoreNames];
        if (!stores.length) { db.close(); return resolve(0); }
        const t = db.transaction(stores, remove ? 'readwrite' : 'readonly');
        let count = 0;
        for (const s of stores) {
          t.objectStore(s).openKeyCursor().onsuccess = e => {
            const c = (e.target as IDBRequest<IDBCursor | null>).result;
            if (!c) return;
            if (starts.some(p => String(c.key).startsWith(p))) { count++; if (remove) t.objectStore(s).delete(c.primaryKey); }
            c.continue();
          };
        }
        t.oncomplete = () => { db.close(); resolve(count); };
        t.onerror = t.onabort = () => { db.close(); resolve(count); };
      };
    });
  }
  return n;
}

async function cacheKeys(starts: string[], remove: boolean): Promise<number> {
  if (typeof caches === 'undefined') return 0;
  const cache = await caches.open('pagewatt-files');
  let n = 0;
  for (const req of await cache.keys()) {
    if (!starts.some(p => req.url.startsWith(p))) continue;
    n++;
    if (remove) await cache.delete(req);
  }
  return n;
}

/** The models of askModels() that have at least one file stored in this browser. */
export async function storedAskModels(): Promise<AskModel[]> {
  const out: AskModel[] = [];
  for (const m of askModels()) {
    const n = m.store === 'cache' ? await cacheKeys(prefixes(m.id), false) : await webllmKeys(prefixes(m.id), false);
    if (n > 0) out.push(m);
  }
  return out;
}

/** Deletes a model's files from this browser (an unloaded model; a loaded one keeps running until unloaded). */
export async function deleteAskModel(id: string): Promise<void> {
  const m = askModels().find(x => x.id === id);
  if (!m) return;
  if (m.store === 'cache') await cacheKeys(prefixes(id), true);
  else await webllmKeys(prefixes(id), true);
}
