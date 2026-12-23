// The sandbox: a Web Worker that runs leased tasks with an approved runtime and a hash-pinned model.
//
// It has no network of its own. The first lines below replace fetch, XMLHttpRequest, WebSocket,
// EventSource and importScripts before any other code runs. After that, the only things it loads are:
//   - the runtime files listed in RUNTIMES, each checked against its sha256 before it runs;
//   - the model files listed in job.model.files, each checked against its sha256 (cached or not);
//   - public image URLs that are inputs of the batch being run.
// It never talks to the job queue: the page leases and submits; the worker only computes.

import { RUNTIMES, WEBLLM_LIBS, checkModelHash, isFactorJob, isPublicUrl, sha256Hex, validateJob, type Backend, type JobSpec } from '@pagewatt/spec';
import {
  chatTaskFrom, generateTaskFrom, loadTask, loadWebLlmGenerator, loadWllamaGenerator,
  type LoadedTask, type TransformersModule, type WebLlmModule, type WllamaModule
} from '@pagewatt/recipes';
import type { FromSandbox, Mirror, RunOutcome, ToSandbox } from './protocol.ts';
// The FHE glue is ~4 KB (the inline worker can't load chunks); SEAL itself (1.5 MB) loads only for encrypted jobs.
import { loadFheRuntime } from '@pagewatt/fhe/browser';
import { bytes as fheBytes, evaluateLinear, prepareEvaluation } from '@pagewatt/fhe/ckks';

// ---- Network lock ----
const netFetch = self.fetch.bind(self);
const allowedInputs = new Set<string>();
self.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith('blob:') || url.startsWith('data:') || allowedInputs.has(url)) return netFetch(input, init);
  // Runtimes that download models themselves (WebLLM) get only the job's pinned files, checked.
  const pinned = await pinnedFile(url).catch(() => null);
  if (pinned) return pinned;
  // A 404, not an exception: the runtime treats optional files it may not fetch as missing.
  return new Response('Blocked by the PageWatt sandbox', { status: 404 });
}) as typeof fetch;
// The Cache API's add()/addAll() fetch on their own, outside the lock above: route them through it.
if (typeof Cache !== 'undefined') {
  Cache.prototype.add = async function (this: Cache, req: RequestInfo | URL) {
    const r = await self.fetch(req instanceof Request ? req.url : String(req));
    if (!r.ok) throw new TypeError('Blocked by the PageWatt sandbox');
    await this.put(req, r);
  };
  Cache.prototype.addAll = async function (this: Cache, reqs: Iterable<RequestInfo | URL>) { for (const r of reqs) await this.add(r); };
}

/**
 * A file of the current job's model (any revision in the URL is replaced by the pinned one), or the
 * reviewed WebLLM model library of that model, downloaded and checked. Null for anything else.
 */
async function pinnedFile(url: string): Promise<Response | null> {
  const job = currentJob;
  if (!job) return null;
  const lib = WEBLLM_LIBS[job.model.id];
  if (lib && url === lib.url) return new Response(await verified(url, lib.sha256, false), { headers: { 'content-type': 'application/wasm' } });
  const prefix = `https://huggingface.co/${job.model.id}/resolve/`;
  if (!url.startsWith(prefix)) return null;
  const rest = url.slice(prefix.length).split('?')[0]!;
  const path = rest.slice(rest.indexOf('/') + 1);
  const sha = job.model.files[path];
  if (!sha) return null;
  const buf = await verified(`${prefix}${job.model.revision}/${path}`, sha, true);
  return new Response(buf, { headers: { 'content-length': String(buf.byteLength) } });
}
for (const name of ['XMLHttpRequest', 'WebSocket', 'EventSource', 'WebTransport', 'importScripts']) {
  try { Object.defineProperty(self, name, { value: undefined, configurable: false, writable: false }); } catch { /* not present */ }
}

const post = (m: FromSandbox) => postMessage(m);

// ONNX Runtime can abort (usually out of memory) without rejecting the pending promise.
// It logs "Aborted(...)": report that as fatal so the page replaces this worker.
for (const level of ['error', 'warn', 'log'] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    original(...args);
    const text = args.map(String).join(' ');
    if (/\bAborted\(/.test(text)) post({ type: 'fatal', message: `the model runtime aborted (${text.slice(0, 120)})` });
  };
}

// ---- Verified downloads, cached ----
const CACHE = 'pagewatt-files';
let progress = { loaded: 0, total: 0 };

/** Downloads (or reads from cache) one file and checks its sha256. Throws on mismatch: nothing unchecked runs. */
async function verified(url: string, sha256: string, countProgress: boolean): Promise<ArrayBuffer> {
  const cache = typeof caches !== 'undefined' ? await caches.open(CACHE).catch(() => null) : null;
  const hit = await cache?.match(url);
  if (hit) {
    const buf = await hit.arrayBuffer();
    if ((await sha256Hex(buf)) === sha256) {
      if (countProgress) bump(buf.byteLength);
      return buf;
    }
    await cache!.delete(url); // corrupted or stale: download again
  }
  const shared = await fromExtension(url, sha256, countProgress);
  if (shared && (await sha256Hex(shared)) === sha256) return shared; // not copied to this site's cache
  const r = await netFetch(viaMirror(url), { credentials: 'omit', cache: 'no-store' });
  if (!r.ok || !r.body) throw new Error(`download failed (${r.status}) for ${url}`);
  const parts: Uint8Array[] = [];
  const reader = r.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    if (countProgress) bump(value.byteLength);
  }
  const buf = await new Blob(parts as BlobPart[]).arrayBuffer();
  if ((await sha256Hex(buf)) !== sha256) throw new Error(`hash mismatch for ${url}: refusing to run it`);
  // The size is kept with the file: "Manage downloads" (manage-ui.ts) shows it without reading the file.
  await cache?.put(url, new Response(buf, { headers: { 'content-length': String(buf.byteLength) } })).catch(() => { /* quota: fine, just not cached */ });
  return buf;
}
/** The browser extension's shared copy of a model file, if the extension is installed; else null. */
let files: MessagePort | null = null, fileId = 0;
function fromExtension(url: string, sha: string, countProgress: boolean): Promise<ArrayBuffer | null> {
  const port = files, id = ++fileId;
  if (!port || mirror.models || !url.startsWith(HF)) return Promise.resolve(null);
  return new Promise(resolve => {
    let seen = 0, timer = 0;
    const end = (buf: ArrayBuffer | null) => {
      clearTimeout(timer); port.removeEventListener('message', on);
      if (countProgress) bump((buf?.byteLength ?? 0) - seen);
      resolve(buf);
    };
    // Silent for a minute (its frame was removed): carry on without it.
    const wait = () => { clearTimeout(timer); timer = setTimeout(() => { files = null; end(null); }, 60_000) as unknown as number; };
    const on = (e: MessageEvent<{ id: number; n?: number; buf: ArrayBuffer | null }>) => {
      if (e.data.id !== id) return;
      if (!e.data.n) return end(e.data.buf);
      seen += e.data.n; wait();
      if (countProgress) bump(e.data.n);
    };
    port.addEventListener('message', on); port.start(); wait();
    port.postMessage({ id, url, sha });
  });
}
let lastPost = 0;
function bump(n: number) {
  progress.loaded += n;
  const now = performance.now();
  if (now - lastPost > 250 || progress.loaded >= progress.total) {
    lastPost = now;
    post({ type: 'progress', loadedBytes: progress.loaded, totalBytes: progress.total });
  }
}

// ---- Runtime ----
const runtimes: Record<string, unknown> = {};
/** Internal mirror bases (self-hosted setups): downloads go there, hashes are checked the same way. */
let mirror: Mirror = {};
const HF = 'https://huggingface.co/';
function viaMirror(url: string): string {
  if (mirror.models && url.startsWith(HF)) return mirror.models.replace(/\/?$/, '/') + url.slice(HF.length);
  if (mirror.runtime) for (const info of Object.values(RUNTIMES)) {
    const base = info.url.slice(0, info.url.lastIndexOf('/') + 1);
    if (url.startsWith(base)) return mirror.runtime.replace(/\/?$/, '/') + url.slice(base.length);
  }
  return url;
}
let currentJob: JobSpec | null = null;

/** A runtime file from the registry, downloaded once and checked against its sha256, as a blob: URL. */
async function runtimeFile(name: string, file: string, type: string): Promise<string> {
  const info = RUNTIMES[name]!;
  const base = info.url.slice(0, info.url.lastIndexOf('/') + 1);
  return URL.createObjectURL(new Blob([await verified(base + file, info.files.sha256[file]!, false)], { type }));
}

async function runtime(name: string): Promise<unknown> {
  if (runtimes[name]) return runtimes[name]!;
  const info = RUNTIMES[name];
  if (!info) throw new Error(`runtime ${name} is not approved`);
  if (info.kind === 'wllama') {
    // Lazy: the module and its 10 MB engine load only for GGUF jobs. The engine is handed over as a blob: URL.
    const [moduleUrl, wasmUrl] = await Promise.all([runtimeFile(name, info.files.module, 'text/javascript'), runtimeFile(name, info.files.wasm!, 'application/wasm')]);
    runtimes[name] = { mod: await import(/* @vite-ignore */ moduleUrl), wasmUrl };
    return runtimes[name];
  }
  // Trial factoring (spec math.ts): PageWatt's own reviewed program, one verified file, nothing else fetched.
  if (info.kind === 'factor') {
    runtimes[name] = await import(/* @vite-ignore */ await runtimeFile(name, info.files.module, 'text/javascript'));
    return runtimes[name];
  }
  if (info.kind === 'webllm') {
    runtimes[name] = await import(/* @vite-ignore */ await runtimeFile(name, info.files.module, 'text/javascript'));
    return runtimes[name];
  }
  const [moduleUrl, loaderUrl, wasmUrl] = await Promise.all([
    runtimeFile(name, info.files.module, 'text/javascript'),
    runtimeFile(name, info.files.wasmLoader!, 'text/javascript'),
    runtimeFile(name, info.files.wasm!, 'application/wasm')
  ]);
  const tf = (await import(/* @vite-ignore */ moduleUrl)) as TransformersModule & { env: any };
  tf.env.allowLocalModels = false;
  tf.env.useBrowserCache = false;
  // ONNX Runtime loads its engine from these verified copies, not from the network.
  tf.env.backends.onnx.wasm.wasmPaths = { mjs: loaderUrl, wasm: wasmUrl };
  // Model files: served only through this cache, which checks every file against job.model.files.
  tf.env.useCustomCache = true;
  tf.env.customCache = {
    async match(key: string) {
      const job = currentJob;
      if (!job) return undefined;
      const prefix = `https://huggingface.co/${job.model.id}/resolve/${job.model.revision}/`;
      if (typeof key !== 'string' || !key.startsWith(prefix)) return undefined;
      const path = key.slice(prefix.length);
      const sha = job.model.files[path];
      if (!sha) return undefined; // not pinned: the runtime's own fetch is blocked, so it counts as missing
      const buf = await verified(key, sha, true);
      return new Response(buf, { headers: { 'content-length': String(buf.byteLength) } });
    },
    async put() { /* already cached, after verification */ }
  };
  runtimes[name] = tf;
  return tf;
}

// ---- Encrypted jobs (runtime "fhe", SPEC §6.6): SEAL is loaded only when such a task arrives ----
type FheJob = { runtime: 'fhe'; fhe: { params: 'n8192' | 'n4096'; block: number; eval_key_sha256: string; model: { weights: number[]; bias: number } } };
let fheLoaded: { sha: string; evaluate: (input: string) => string } | null = null;

async function loadFhe(job: FheJob, key: string | undefined): Promise<number> {
  if (fheLoaded?.sha === job.fhe.eval_key_sha256 + JSON.stringify(job.fhe.model)) return 0;
  if (!key) throw new Error('missing evaluation key');
  const t0 = performance.now();
  if ((await sha256Hex(fheBytes(key).buffer as ArrayBuffer)) !== job.fhe.eval_key_sha256) throw new Error('evaluation key does not match the job: refusing it');
  // The pinned SEAL files, hash-checked by loadFheRuntime; fetched with the worker's own network (the global fetch is locked).
  const base = mirror.runtime ? mirror.runtime.replace(/\/?$/, '/') : undefined;
  const seal = await loadFheRuntime(base, url => netFetch(url, { credentials: 'omit' }));
  const ev = prepareEvaluation(seal, { params: job.fhe.params, block: job.fhe.block }, key, job.fhe.model);
  fheLoaded = { sha: job.fhe.eval_key_sha256 + JSON.stringify(job.fhe.model), evaluate: input => evaluateLinear(seal, ev, input) };
  return (performance.now() - t0) / 1000;
}

/** Jobs for the LLM runtimes: preset "generate" or plain text-generation, on a wllama or WebLLM generator. */
async function loadLlm(job: JobSpec, backend: Backend): Promise<LoadedTask> {
  const kind = RUNTIMES[job.runtime]!.kind;
  let gen;
  if (kind === 'wllama') {
    const rt = (await runtime(job.runtime)) as { mod: WllamaModule; wasmUrl: string };
    // Every .gguf part, verified, in order (split files are named -00001-of-0000N).
    const parts = Object.keys(job.model.files).filter(f => f.endsWith('.gguf')).sort();
    const prefix = `https://huggingface.co/${job.model.id}/resolve/${job.model.revision}/`;
    const blobs: Blob[] = [];
    for (const p of parts) blobs.push(new File([await verified(prefix + p, job.model.files[p]!, true)], p.split('/').pop()!));
    gen = await loadWllamaGenerator(rt.mod, rt.wasmUrl, job, backend, blobs);
  } else {
    gen = await loadWebLlmGenerator((await runtime(job.runtime)) as WebLlmModule, job);
  }
  return job.preset === 'generate' ? generateTaskFrom(gen, job, backend) : chatTaskFrom(gen, job, backend);
}

// ---- Trial factoring for GIMPS (runtime "trial-factor@1", spec math.ts) ----
type FactorModule = {
  checkTask(t: unknown): unknown;
  gpuFactor(device: unknown): Promise<{ run(t: unknown): Promise<unknown> }>;
};
let factorLoaded: { run(input: string): Promise<string> } | null = null;
async function loadFactor(job: JobSpec): Promise<number> {
  if (factorLoaded) return 0;
  const t0 = performance.now();
  const mod = (await runtime(job.runtime)) as FactorModule;
  const gpu = (navigator as unknown as { gpu?: { requestAdapter(): Promise<{ requestDevice(): Promise<unknown> } | null> } }).gpu;
  const adapter = await gpu?.requestAdapter();
  if (!adapter) throw new Error('no WebGPU adapter for trial factoring');
  const factor = await mod.gpuFactor(await adapter.requestDevice());
  // The result's key order is fixed (factors, tested, check), so two honest browsers send the same text.
  factorLoaded = { run: async input => JSON.stringify(await factor.run(mod.checkTask(JSON.parse(input)))) };
  return (performance.now() - t0) / 1000;
}

// ---- Tasks ----
let loaded: LoadedTask | null = null;

async function load(job: JobSpec, backend: Backend, fheKey?: string): Promise<number> {
  const check = validateJob(job);
  if (!check.ok) throw new Error('invalid job spec: ' + check.errors.join('; '));
  if (job.runtime === 'fhe') { if (loaded) { await loaded.dispose(); loaded = null; } factorLoaded = null; return loadFhe(job as unknown as FheJob, fheKey); }
  fheLoaded = null;
  if (isFactorJob(job)) { if (loaded) { await loaded.dispose(); loaded = null; } return loadFactor(job); }
  factorLoaded = null;
  if (job.model.source !== 'huggingface') throw new Error('unsupported model source');
  if (!(await checkModelHash(job))) throw new Error('model.sha256 does not match model.files');
  if (loaded && loaded.job.model.sha256 === job.model.sha256 && loaded.backend === backend && loaded.job.task === job.task
    && JSON.stringify(loaded.job.params ?? {}) === JSON.stringify(job.params ?? {})) {
    loaded = Object.assign(loaded, { job });
    return 0;
  }
  if (loaded) { await loaded.dispose(); loaded = null; }
  const t0 = performance.now();
  currentJob = job;
  progress = { loaded: 0, total: job.model.bytes[backend] ?? 0 };
  if (RUNTIMES[job.runtime]!.kind !== 'transformers') loaded = await loadLlm(job, backend);
  else loaded = await loadTask((await runtime(job.runtime)) as TransformersModule, job, backend, () => { /* progress comes from the verified downloads */ });
  return (performance.now() - t0) / 1000;
}

async function run(inputs: Array<string | Float32Array>): Promise<{ outcomes: RunOutcome[]; busySeconds: number }> {
  if (factorLoaded) {
    const t0 = performance.now(), outcomes: RunOutcome[] = [];
    for (const x of inputs) {
      try { if (typeof x !== 'string') throw new Error('trial-factoring inputs are JSON text'); outcomes.push({ output: await factorLoaded.run(x) }); }
      catch (e) { outcomes.push({ error: String((e as Error)?.message ?? e).slice(0, 200) }); }
    }
    return { outcomes, busySeconds: (performance.now() - t0) / 1000 };
  }
  if (fheLoaded) {
    const t0 = performance.now(), fhe = fheLoaded;
    const outcomes: RunOutcome[] = inputs.map(x => {
      try { if (typeof x !== 'string') throw new Error('encrypted inputs are base64 ciphertexts'); return { output: fhe.evaluate(x) }; }
      catch (e) { return { error: String((e as Error)?.message ?? e).slice(0, 200) }; }
    });
    return { outcomes, busySeconds: (performance.now() - t0) / 1000 };
  }
  if (!loaded) throw new Error('no model loaded');
  const task = loaded.task;
  allowedInputs.clear();
  if (task.input === 'image') {
    for (const x of inputs) {
      if (typeof x !== 'string' || !isPublicUrl(x)) throw new Error('image inputs must be public https URLs');
      allowedInputs.add(x);
    }
  }
  const t0 = performance.now();
  try {
    const outputs = await loaded.run(inputs);
    return { outcomes: outputs.map(output => ({ output })), busySeconds: (performance.now() - t0) / 1000 };
  } catch {
    // One bad input should not sink the batch: retry one by one and report each failure.
    const outcomes: RunOutcome[] = [];
    for (const x of inputs) {
      try { outcomes.push({ output: (await loaded.run([x]))[0] }); }
      catch (e) { outcomes.push({ error: String((e as Error)?.message ?? e).slice(0, 200) }); }
    }
    return { outcomes, busySeconds: (performance.now() - t0) / 1000 };
  } finally {
    allowedInputs.clear();
  }
}

self.onmessage = async (e: MessageEvent<ToSandbox>) => {
  const m = e.data;
  if (m.type === 'files') { files = e.ports[0] ?? null; return; }
  try {
    if (m.type === 'load') { mirror = m.mirror ?? {}; post({ type: 'loaded', id: m.id, seconds: await load(m.job, m.backend, m.fheKey) }); }
    else if (m.type === 'run') post({ type: 'ran', id: m.id, ...(await run(m.inputs)) });
  } catch (err) {
    post({ type: 'failed', id: m.id, message: String((err as Error)?.message ?? err).slice(0, 300) });
  }
};
