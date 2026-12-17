// Bench worker: loads the approved runtime and the job's pinned model, then runs batches.
// Only one model stays loaded at a time (NLLB alone is over 1 GB).

import { RUNTIMES, validateJob, type Backend, type JobSpec } from '@pagewatt/spec';
import { loadRecipe, wordErrorRate, type LoadedRecipe, type TaskInput, type TransformersModule } from '@pagewatt/recipes';
import { AUDIO_SAMPLE, TEXT_CORPUS, TRANSLATION_SAMPLES, audioChunks } from './samples.ts';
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
let loaded: LoadedRecipe | null = null;
const runtimes: Record<string, TransformersModule> = {};

async function runtime(job: JobSpec): Promise<TransformersModule> {
  const info = RUNTIMES[job.runtime];
  if (!info) throw new Error(`Runtime ${job.runtime} is not approved.`);
  if (!runtimes[job.runtime]) {
    phase(`Loading ${job.runtime} (${info.version})…`, 2);
    const tf = (await import(/* @vite-ignore */ info.url)) as TransformersModule;
    tf.env.allowLocalModels = false;
    runtimes[job.runtime] = tf;
  }
  return runtimes[job.runtime]!;
}

async function getRecipe(job: JobSpec, backend: Backend): Promise<{ recipe: LoadedRecipe; loadSeconds: number }> {
  const check = validateJob(job);
  if (!check.ok) throw new Error('Invalid job spec: ' + check.errors.join('; '));
  if (loaded && loaded.job.name === job.name && loaded.job.model.sha256 === job.model.sha256 && loaded.backend === backend)
    return { recipe: loaded, loadSeconds: 0 };
  if (loaded) { await loaded.dispose(); loaded = null; }
  const tf = await runtime(job);
  const t0 = performance.now();
  phase('Loading model…', 5);
  const where = backend === 'webgpu' ? 'GPU' : 'CPU';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>(() => {
    timer = setTimeout(() => post({ type: 'fatal', message: `the model was still not ready after ${LOAD_LIMIT_MS / 60000} minutes` }), LOAD_LIMIT_MS);
  });
  loaded = await Promise.race([limit, loadRecipe(tf, job, backend, p => {
    const mb = (n: number) => (n / 1048576).toFixed(0);
    if (p.loadedBytes >= p.totalBytes && p.totalBytes > 5e6)
      phase(`Model downloaded (${mb(p.totalBytes)} MB). Preparing it on the ${where}; large models can take a few minutes…`, 92);
    else phase(`Downloading model: ${mb(p.loadedBytes)} of ${mb(p.totalBytes)} MB`, 5 + 85 * p.loadedBytes / p.totalBytes);
  })]).finally(() => clearTimeout(timer));
  return { recipe: loaded, loadSeconds: (performance.now() - t0) / 1000 };
}

function benchInputs(job: JobSpec, audio?: Float32Array): TaskInput[] {
  if (job.recipe === 'transcribe') {
    if (!audio) throw new Error('No audio sample.');
    return audioChunks(audio);
  }
  return TEXT_CORPUS[job.recipe];
}

async function bench(m: Extract<ToWorker, { type: 'bench' }>) {
  const { recipe, loadSeconds } = await getRecipe(m.job, m.backend);
  const inputs = benchInputs(m.job, m.audio);
  const batches: TaskInput[][] = [];
  for (let i = 0; i + m.batch <= inputs.length; i += m.batch) batches.push(inputs.slice(i, i + m.batch));
  if (!batches.length) throw new Error('Batch is larger than the sample set.');
  const units = batches.map(b => recipe.units(b));

  phase('Warming up…', 0);
  await recipe.run(batches[0]!);

  let n = 0, done = 0, total = 0;
  const lat: number[] = [];
  const t0 = performance.now();
  while (!stopFlag && (performance.now() - t0) / 1000 < m.seconds) {
    const k = n % batches.length, s = performance.now();
    await recipe.run(batches[k]!);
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
      when: new Date().toISOString(), job: m.job.name, recipe: m.job.recipe, model: m.job.model.id, backend: m.backend,
      cap: m.cap, batch: m.batch, loadSeconds: +loadSeconds.toFixed(1), seconds: +secs.toFixed(1),
      inputsPerSecond: +(done / secs).toFixed(3), unitsPerSecond: +(total / secs).toFixed(1),
      p50ms: Math.round(lat[Math.floor(lat.length / 2)]!), stopped: stopFlag
    }
  });
  phase(stopFlag ? 'Done (stopped early)' : 'Done', 100);
}

async function quality(m: Extract<ToWorker, { type: 'quality' }>) {
  const { recipe } = await getRecipe(m.job, m.backend);
  phase('Running quality samples…', 50);
  const t0 = performance.now();
  let rows: QualityRow[];
  if (m.job.recipe === 'translate') {
    const out = await recipe.run(TRANSLATION_SAMPLES);
    rows = TRANSLATION_SAMPLES.map((input, i) => ({ input, output: String(out[i] ?? '') }));
  } else if (m.job.recipe === 'transcribe') {
    if (!m.audio) throw new Error('No audio sample.');
    const [text] = await recipe.run([m.audio]);
    const output = String(text ?? '');
    rows = [{ input: AUDIO_SAMPLE.credit, output, reference: AUDIO_SAMPLE.reference, wer: wordErrorRate(AUDIO_SAMPLE.reference, output) }];
  } else throw new Error('No quality samples for this recipe.');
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
