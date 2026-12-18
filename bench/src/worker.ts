// Bench worker: loads the approved runtime and the job's pinned model, then runs batches of any task.
// Only one model stays loaded at a time (some are over 1 GB).

import { RUNTIMES, charErrorRate, checkModelHash, cosine, encodeGenerateInput, taskInfo, validateJob, type Backend, type JobSpec } from '@pagewatt/spec';
import {
  chatTaskFrom, generateTaskFrom, loadTask, loadWebLlmGenerator, wordErrorRate,
  type LoadedTask, type TaskInput, type TransformersModule, type WebLlmModule
} from '@pagewatt/recipes';
import { AUDIO_SAMPLE, GENERATE_PAGES, IMAGE_SAMPLES, OCR_SAMPLES, TEXT_SAMPLES, audioChunks, benchTexts, ocrComparable } from './samples.ts';

const pageInputs = () => GENERATE_PAGES.map(p => encodeGenerateInput({ text: p.text, title: p.title, url: p.url }));
/** Token counters kept by the generate preset's loaded task. */
const statsOf = (t: LoadedTask) => (t as LoadedTask & { stats?: { promptTokens: number; outputTokens: number; generateSeconds: number }; raw?: string[] });
import type { FromWorker, QualityRow, ToWorker } from './protocol.ts';

const post = (m: FromWorker) => postMessage(m);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const phase = (text: string, pct = 0) => post({ type: 'phase', text, pct });

// ONNX Runtime (WebAssembly) can abort, usually when out of memory, without rejecting the pending
// promise: the worker stays alive but stuck. It does log "Aborted(...)", so watch the console and
// report a fatal error; the page then replaces this worker.
for (const level of ['error', 'warn', 'log'] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    original(...args);
    const text = args.map(String).join(' ');
    if (/\bAborted\(/.test(text)) post({ type: 'fatal', message: `the model runtime aborted (${text.slice(0, 120)})` });
  };
}

/** Backstop for a load that never settles. Generous: a big model on a slow CPU takes minutes. */
const LOAD_LIMIT_MS = 10 * 60 * 1000;

let stopFlag = false;
let loaded: LoadedTask | null = null;
const runtimes: Record<string, unknown> = {};

async function runtime<T>(job: JobSpec): Promise<T> {
  const info = RUNTIMES[job.runtime];
  if (!info) throw new Error(`Runtime ${job.runtime} is not approved.`);
  if (info.kind !== 'transformers' && info.kind !== 'webllm') throw new Error(`The bench runs transformers.js and WebLLM jobs, not ${job.runtime}.`);
  if (!runtimes[job.runtime]) {
    phase(`Loading ${job.runtime} (${info.version})…`, 2);
    const mod = await import(/* @vite-ignore */ info.url);
    if (info.kind === 'transformers') (mod as TransformersModule).env.allowLocalModels = false;
    runtimes[job.runtime] = mod;
  }
  return runtimes[job.runtime] as T;
}

// WebLLM downloads the model itself, from <repo>/resolve/main/…: point it at the job's pinned commit instead,
// so the bench measures exactly the files the job pins (the platform's sandbox also checks each sha256).
let webllmJob: JobSpec | null = null;
const netFetch = self.fetch.bind(self);
self.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const prefix = webllmJob ? `https://huggingface.co/${webllmJob.model.id}/resolve/main/` : null;
  if (prefix && url.startsWith(prefix)) return netFetch(url.replace('/resolve/main/', `/resolve/${webllmJob!.model.revision}/`), init);
  return netFetch(input, init);
}) as typeof fetch;

/** A WebLLM job (MLC model, GPU only): preset "generate" or plain text generation. */
async function loadWebLlm(job: JobSpec): Promise<LoadedTask> {
  const mod = await runtime<WebLlmModule>(job);
  webllmJob = job;
  phase('Loading model on WebLLM (first time: download, then cached)…', 5);
  const gen = await loadWebLlmGenerator(mod, job, f => phase(f < 1 ? `Loading model on WebLLM: ${Math.round(f * 100)}%` : 'Preparing the model on the GPU…', 5 + 90 * f));
  return job.preset === 'generate' ? generateTaskFrom(gen, job, 'webgpu') : chatTaskFrom(gen, job, 'webgpu');
}

async function getTask(job: JobSpec, backend: Backend): Promise<{ task: LoadedTask; loadSeconds: number }> {
  const check = validateJob(job);
  if (!check.ok) throw new Error('Invalid job spec: ' + check.errors.join('; '));
  if (!(await checkModelHash(job))) throw new Error('model.sha256 does not match model.files.');
  if (loaded && loaded.job.name === job.name && loaded.job.model.sha256 === job.model.sha256 && loaded.backend === backend)
    return { task: loaded, loadSeconds: 0 };
  if (loaded) { await loaded.dispose(); loaded = null; }
  if (RUNTIMES[job.runtime]?.kind === 'webllm') {
    if (backend !== 'webgpu') throw new Error('WebLLM runs on the GPU only.');
    const t0 = performance.now();
    loaded = await loadWebLlm(job);
    return { task: loaded, loadSeconds: (performance.now() - t0) / 1000 };
  }
  const tf = await runtime<TransformersModule>(job);
  const t0 = performance.now();
  phase('Loading model…', 5);
  const where = backend === 'webgpu' ? 'GPU' : 'CPU';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>(() => {
    timer = setTimeout(() => post({ type: 'fatal', message: `the model was still not ready after ${LOAD_LIMIT_MS / 60000} minutes` }), LOAD_LIMIT_MS);
  });
  loaded = await Promise.race([limit, loadTask(tf, job, backend, p => {
    const mb = (n: number) => (n / 1048576).toFixed(0);
    if (p.loadedBytes >= p.totalBytes && p.totalBytes > 5e6)
      phase(`Model downloaded (${mb(p.totalBytes)} MB). Preparing it on the ${where}; large models can take a few minutes…`, 92);
    else phase(`Downloading model: ${mb(p.loadedBytes)} of ${mb(p.totalBytes)} MB`, 5 + 85 * p.loadedBytes / p.totalBytes);
  })]).finally(() => clearTimeout(timer));
  return { task: loaded, loadSeconds: (performance.now() - t0) / 1000 };
}

// Sample images are downloaded once and handed to the model as local blob URLs,
// so the benchmark measures the model, not the network.
// OCR reads scanned book pages; the other image tasks read photos.
const imageCache = new Map<string, string[]>();
async function localImages(job: JobSpec): Promise<string[]> {
  const ocr = job.preset === 'ocr';
  const hit = imageCache.get(ocr ? 'ocr' : 'photos');
  if (hit) return hit;
  phase('Downloading sample images…', 3);
  const images = await Promise.all((ocr ? OCR_SAMPLES : IMAGE_SAMPLES).map(async s => {
    const r = await fetch(s.url);
    if (!r.ok) throw new Error(`Sample image download failed (${r.status}).`);
    return URL.createObjectURL(await r.blob());
  }));
  imageCache.set(ocr ? 'ocr' : 'photos', images);
  return images;
}

async function benchInputs(job: JobSpec, audio?: Float32Array): Promise<TaskInput[]> {
  const kind = taskInfo(job).input;
  if (kind === 'audio') {
    if (!audio) throw new Error('No audio sample.');
    return audioChunks(audio);
  }
  if (kind === 'image') { const imgs = await localImages(job); return job.preset === 'ocr' ? [...imgs, ...imgs, ...imgs, ...imgs] : [...imgs, ...imgs]; }
  if (job.preset === 'generate') return [...pageInputs(), ...pageInputs()];
  return benchTexts(job.task);
}

async function bench(m: Extract<ToWorker, { type: 'bench' }>) {
  const inputs = await benchInputs(m.job, m.audio);
  const { task, loadSeconds } = await getTask(m.job, m.backend);
  const batches: TaskInput[][] = [];
  for (let i = 0; i + m.batch <= inputs.length; i += m.batch) batches.push(inputs.slice(i, i + m.batch));
  if (!batches.length) throw new Error('Batch is larger than the sample set.');
  const units = batches.map(b => task.units(b));

  phase('Warming up…', 0);
  await task.run(batches[0]!).catch(e => { if (m.job.preset !== 'generate') throw e; });
  const st = statsOf(task).stats, base = st ? { ...st } : null;

  let n = 0, done = 0, total = 0;
  const lat: number[] = [];
  const t0 = performance.now();
  while (!stopFlag && (performance.now() - t0) / 1000 < m.seconds) {
    const k = n % batches.length, s = performance.now();
    // A generate answer that doesn't fit the job (wrong label, bad JSON) still took the time: count it.
    await task.run(batches[k]!).catch(e => { if (m.job.preset !== 'generate') throw e; });
    const L = performance.now() - s;
    lat.push(L); n++; done += batches[k]!.length; total += units[k]!;
    if (m.cap < 100) await sleep(L * (100 / m.cap - 1));
    const elapsed = (performance.now() - t0) / 1000;
    post({ type: 'tick', unitsPerSecond: total / elapsed, inputsPerSecond: done / elapsed, elapsed, seconds: m.seconds });
    phase(`Running: ${Math.min(elapsed, m.seconds).toFixed(0)} / ${m.seconds} s`, 100 * elapsed / m.seconds);
  }
  if (n === 0) throw new Error('No batches completed.');
  const secs = (performance.now() - t0) / 1000;
  lat.sort((a, b) => a - b);
  post({
    type: 'done',
    result: {
      when: new Date().toISOString(), job: m.job.name, task: m.job.task, preset: m.job.preset, model: m.job.model.id,
      backend: m.backend, cap: m.cap, batch: m.batch, loadSeconds: +loadSeconds.toFixed(1), seconds: +secs.toFixed(1),
      inputsPerSecond: +(done / secs).toFixed(3), unitsPerSecond: +(total / secs).toFixed(total / secs < 10 ? 4 : 1), unit: task.unit.unit,
      p50ms: Math.round(lat[Math.floor(lat.length / 2)]!), stopped: stopFlag,
      ...(st && base && st.generateSeconds > base.generateSeconds ? {
        promptTokensPerSecond: +((st.promptTokens - base.promptTokens) / (st.generateSeconds - base.generateSeconds)).toFixed(1),
        outputTokensPerSecond: +((st.outputTokens - base.outputTokens) / (st.generateSeconds - base.generateSeconds)).toFixed(1),
        secondsPerPage: +((st.generateSeconds - base.generateSeconds) / Math.max(1, done)).toFixed(2)
      } : {})
    }
  });
  phase(stopFlag ? 'Done (stopped early)' : 'Done', 100);
}

/** Text as is; anything else as compact JSON, shortened so ratings stay small in localStorage. */
function display(out: unknown): string {
  if (typeof out === 'string') return out;
  const s = JSON.stringify(out, (_k, v) => (typeof v === 'string' && v.startsWith('data:') ? `[${v.slice(5, v.indexOf(';'))}, ${Math.round(v.length * 0.75 / 1024)} KB]` : v));
  return s.length > 1500 ? s.slice(0, 1500) + '…' : s;
}

async function quality(m: Extract<ToWorker, { type: 'quality' }>) {
  const kind = taskInfo(m.job).input;
  const imgs = kind === 'image' ? await localImages(m.job) : [];
  const { task } = await getTask(m.job, m.backend);
  phase('Running quality samples…', 50);
  const t0 = performance.now();
  let rows: QualityRow[];
  if (m.job.preset === 'generate') {
    // Each page on its own: an answer that doesn't fit the job is shown with the reason, as the platform would refuse it.
    const labels = m.job.params?.output === 'label';
    rows = [];
    for (const [i, input] of pageInputs().entries()) {
      phase(`Running quality samples… ${i + 1}/${GENERATE_PAGES.length}`, 50 + 50 * i / GENERATE_PAGES.length);
      let output: string;
      try { output = display((await task.run([input]))[0]); }
      catch (e) { output = `REFUSED (${e instanceof Error ? e.message : String(e)}). Raw answer: ${statsOf(task).raw?.[0] ?? ''}`; }
      rows.push({ input: GENERATE_PAGES[i]!.title, output, ...(labels ? { reference: GENERATE_PAGES[i]!.label } : {}) });
    }
  } else if (kind === 'text') {
    const out = await task.run(TEXT_SAMPLES);
    rows = TEXT_SAMPLES.map((input, i) => ({ input, output: display(out[i]) }));
  } else if (m.job.preset === 'ocr') {
    const out = await task.run(imgs);
    rows = OCR_SAMPLES.map((s, i) => {
      const output = display(out[i]);
      return { input: s.alt, image: s.url, output, reference: s.reference, cer: charErrorRate(ocrComparable(s.reference), ocrComparable(output)) };
    });
  } else if (m.job.preset === 'image-embed') {
    // Vectors can't be read: show each photo's closest other photo, which a person can judge.
    const out = (await task.run(imgs)) as number[][];
    rows = IMAGE_SAMPLES.map((s, i) => {
      let best = -1, score = -Infinity;
      out.forEach((v, k) => { const c = cosine(out[i]!, v); if (k !== i && c > score) { best = k; score = c; } });
      return { input: s.alt, image: s.url, output: `Closest sample: ${IMAGE_SAMPLES[best]?.alt ?? '—'} (cosine ${score.toFixed(2)})` };
    });
  } else if (kind === 'image') {
    const out = await task.run(imgs);
    rows = IMAGE_SAMPLES.map((s, i) => ({ input: s.alt, image: s.url, output: display(out[i]) }));
  } else {
    if (!m.audio) throw new Error('No audio sample.');
    const [out] = await task.run([m.audio]);
    const output = display(out);
    const asr = m.job.task === 'automatic-speech-recognition';
    rows = [{ input: AUDIO_SAMPLE.credit, output, ...(asr ? { reference: AUDIO_SAMPLE.reference, wer: wordErrorRate(AUDIO_SAMPLE.reference, output) } : {}) }];
  }
  post({ type: 'quality', job: m.job.name, backend: m.backend, rows, seconds: (performance.now() - t0) / 1000 });
  phase('Idle', 0);
}

let busy = false;
self.onmessage = async (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  if (m.type === 'stop') { stopFlag = true; return; }
  if (busy) { post({ type: 'error', message: 'Already running.' }); return; }
  busy = true; stopFlag = false;
  try {
    if (m.type === 'bench') await bench(m);
    else await quality(m);
  } catch (err) {
    phase('Error', 0);
    post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  } finally {
    busy = false;
  }
};
