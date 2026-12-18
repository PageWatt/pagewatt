// AskBot: the language model, in a Web Worker on the visitor's device. Nothing typed here leaves it.
//
// Same rules as the PageWatt sandbox (packages/runner/src/worker.ts), in a smaller form:
//   - WebLLM is the reviewed build pinned in RUNTIMES (jsDelivr, @mlc-ai/web-llm@0.2.89), checked by sha256
//     before it runs;
//   - fetch is replaced before WebLLM loads: it gets only the pinned files of the chosen model (any revision
//     in the URL is replaced by the pinned one, each file checked by sha256) and that model's reviewed
//     library (WEBLLM_LIBS). Anything else is a 404.
// WebLLM keeps the verified files in IndexedDB, so the next visit loads from the device.

import { RUNTIMES, WEBLLM_LIBS, sha256Hex, type JobSpec } from '@pagewatt/spec';

export type ToLlm =
  | { type: 'load'; job: JobSpec }
  | { type: 'ask'; id: number; messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>; maxTokens: number }
  | { type: 'interrupt' };
export type FromLlm =
  | { type: 'progress'; loadedBytes: number; fraction: number; text: string }
  | { type: 'loaded' }
  | { type: 'token'; id: number; text: string }
  | { type: 'done'; id: number }
  | { type: 'error'; id?: number; message: string };

interface Engine {
  chat: { completions: { create(req: Record<string, unknown>): Promise<AsyncIterable<{ choices: Array<{ delta?: { content?: string | null } }> }>> } };
  interruptGenerate(): void;
}
interface WebLlm { CreateMLCEngine(id: string, config: Record<string, unknown>): Promise<Engine> }

const post = (m: FromLlm) => postMessage(m);
const netFetch = self.fetch.bind(self);
let job: JobSpec | null = null;
let loaded = 0;

self.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith('blob:') || url.startsWith('data:')) return netFetch(input, init);
  const pinned = await pinnedFile(url).catch(e => { post({ type: 'error', message: (e as Error).message }); return null; });
  return pinned ?? new Response('Blocked by the PageWatt assistant', { status: 404 });
}) as typeof fetch;
if (typeof Cache !== 'undefined') {
  // The Cache API's add() fetches on its own, outside the lock above: route it through the lock.
  Cache.prototype.add = async function (this: Cache, req: RequestInfo | URL) {
    const r = await self.fetch(req instanceof Request ? req.url : String(req));
    if (!r.ok) throw new TypeError('Blocked by the PageWatt assistant');
    await this.put(req, r);
  };
  Cache.prototype.addAll = async function (this: Cache, reqs: Iterable<RequestInfo | URL>) { for (const r of reqs) await this.add(r); };
}
// WebLLM stores each model file with IDBObjectStore.add(); when two loads of the same shard race (parallel
// fetches, a retry), the second add fails with ConstraintError and the whole load stops. The files are keyed by
// URL and hash-checked, so writing the same key again is harmless: make add() behave like put().
if (typeof IDBObjectStore !== 'undefined') {
  IDBObjectStore.prototype.add = IDBObjectStore.prototype.put;
}
for (const name of ['XMLHttpRequest', 'WebSocket', 'EventSource', 'WebTransport', 'importScripts']) {
  try { Object.defineProperty(self, name, { value: undefined, configurable: false, writable: false }); } catch { /* not present */ }
}

async function pinnedFile(url: string): Promise<Response | null> {
  if (!job) return null;
  const lib = WEBLLM_LIBS[job.model.id];
  if (lib && url === lib.url) return new Response(await download(url, lib.sha256), { headers: { 'content-type': 'application/wasm' } });
  const prefix = `https://huggingface.co/${job.model.id}/resolve/`;
  if (!url.startsWith(prefix)) return null;
  const rest = url.slice(prefix.length).split('?')[0]!;
  const path = rest.slice(rest.indexOf('/') + 1);
  const sha = job.model.files[path];
  if (!sha) return null;
  const buf = await download(`${prefix}${job.model.revision}/${path}`, sha);
  return new Response(buf, { headers: { 'content-length': String(buf.byteLength) } });
}

/** Downloads one file and checks its sha256; throws on a mismatch, so nothing unchecked runs. */
async function download(url: string, sha256: string): Promise<ArrayBuffer> {
  const r = await netFetch(url, { credentials: 'omit' });
  if (!r.ok || !r.body) throw new Error(`download failed (${r.status}) for ${url}`);
  const parts: Uint8Array[] = [];
  const reader = r.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    loaded += value.byteLength;
    tick();
  }
  const buf = await new Blob(parts as BlobPart[]).arrayBuffer();
  if ((await sha256Hex(buf)) !== sha256) throw new Error(`hash mismatch for ${url}: refusing to run it`);
  return buf;
}
let last = 0, lastFraction = 0, lastText = '';
function tick() {
  const now = performance.now();
  if (now - last < 200) return;
  last = now;
  post({ type: 'progress', loadedBytes: loaded, fraction: lastFraction, text: lastText });
}

/** The reviewed WebLLM module: from the Cache API if its copy still matches, else jsDelivr; checked either way. */
async function webllm(): Promise<WebLlm> {
  const info = RUNTIMES['webllm@0.2']!;
  const sha = info.files.sha256[info.files.module]!;
  const cache = await caches.open('pagewatt-files').catch(() => null);
  let buf = await (await cache?.match(info.url))?.arrayBuffer();
  if (!buf || (await sha256Hex(buf)) !== sha) {
    buf = await download(info.url, sha);
    await cache?.put(info.url, new Response(buf)).catch(() => { /* quota: fine, not cached */ });
  }
  return import(/* @vite-ignore */ URL.createObjectURL(new Blob([buf], { type: 'text/javascript' })));
}

let engine: Engine | null = null;

self.onmessage = async (e: MessageEvent<ToLlm>) => {
  const m = e.data;
  if (m.type === 'load') {
    try {
      job = m.job;
      const lib = WEBLLM_LIBS[job.model.id];
      if (!lib) throw new Error(`${job.model.id} has no reviewed model library`);
      const mod = await webllm();
      const modelId = job.model.id.split('/')[1]!;
      engine = await mod.CreateMLCEngine(modelId, {
        appConfig: {
          cacheBackend: 'indexeddb',
          model_list: [{ model: `https://huggingface.co/${job.model.id}`, model_id: modelId, model_lib: lib.url, vram_required_MB: lib.vramMB, overrides: { context_window_size: 4096 } }]
        },
        initProgressCallback: (p: { progress?: number; text?: string }) => {
          lastFraction = p.progress ?? 0;
          lastText = p.text ?? '';
          last = 0;
          tick();
        }
      });
      post({ type: 'loaded' });
    } catch (err) {
      post({ type: 'error', message: (err as Error).message });
    }
    return;
  }
  if (m.type === 'interrupt') { engine?.interruptGenerate(); return; }
  if (m.type === 'ask') {
    if (!engine) return post({ type: 'error', id: m.id, message: 'the model is not loaded' });
    try {
      // temperature 0: greedy, the same question gives the same answer.
      const stream = await engine.chat.completions.create({ messages: m.messages, stream: true, temperature: 0, max_tokens: m.maxTokens });
      for await (const chunk of stream) {
        const t = chunk.choices[0]?.delta?.content;
        if (t) post({ type: 'token', id: m.id, text: t });
      }
      post({ type: 'done', id: m.id });
    } catch (err) {
      post({ type: 'error', id: m.id, message: (err as Error).message });
    }
  }
};
