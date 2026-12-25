// PageWatt job spec v0.2 — types, registries and validation.
// A job is declarative: it names an approved runtime, any task that runtime supports, and a model
// pinned file by file with sha256 hashes. It never carries code. See SPEC.md §5.

import { manifestText, sha256Hex } from './pin.ts';
import { validateFheJob, FHE_UNIT, FHE_RUNTIME } from '@pagewatt/fhe/job';
import { isFetchableUrl, isFheJob, levelOf, privacyProblems, type FleetData, type FragmentFormat, type PrivacyLevel } from './privacy.ts';
import { validateGenerateParams } from './generate.ts';
import { imagePresetProblems } from './image.ts';
import { GGUF_QUANT, MLC_QUANT, Q4F16_LLM_PROBLEM, WEBLLM, WEBLLM_LIBS, WLLAMA } from './llm-runtimes.ts';
import { FACTOR_UNIT, TRIAL_FACTOR, TRIAL_FACTOR_RUNTIME, isFactorJob, validateFactorJob } from './math.ts';

export const SPEC_VERSION = 'pagewatt/job@0.2';

export type Backend = 'webgpu' | 'wasm';
export type InputKind = 'text' | 'audio' | 'image';
export type OutputKind = 'embedding' | 'text' | 'json' | 'image' | 'audio';

/** A model data type, or one per model part (e.g. { encoder_model: 'fp32', decoder_model_merged: 'q4' }). */
export type DType = string | Record<string, string>;
export type ParamValue = string | number | boolean | string[];

export interface ModelRef {
  /** Hugging Face repo id, e.g. "Xenova/all-MiniLM-L6-v2". */
  id: string;
  /** "program": a reviewed PageWatt runtime with no model files (trial factoring, math.ts). */
  source: 'huggingface' | 'program';
  /** Git commit of the model repo. */
  revision: string;
  /** Every file the runtime may fetch, with its sha256. The runner refuses anything else. */
  files: Record<string, string>;
  /** sha256 of the file manifest (see manifestText). Identifies the model. */
  sha256: string;
  dtype: Partial<Record<Backend, DType>>;
  /** Download size per backend in bytes (files the runtime actually loads), so work goes only to devices that fit. */
  bytes: Partial<Record<Backend, number>>;
}

export type Source =
  /** extract: "main-text" (passages, text tasks) or "images" (each page's public <img>, image tasks). */
  | { type: 'sitemap'; url: string; extract: 'main-text' | 'images' }
  | { type: 'urls'; urls: string[]; extract?: 'main-text' | 'audio' | 'image' }
  | { type: 'upload'; object: string };

export interface JobSpec {
  spec: typeof SPEC_VERSION;
  name: string;
  runtime: string;
  /** Any task the runtime supports (RUNTIMES[runtime].tasks). */
  task: string;
  /** Optional tested preset whose unit, prices and quality checks apply. */
  preset?: PresetName;
  model: ModelRef;
  source: Source;
  /** overlap: seconds shared by consecutive audio windows (transcripts are joined on agreed words). */
  chunking?: { unit: 'tokens' | 'characters' | 'seconds'; max: number; overlap?: number };
  params?: Record<string, ParamValue>;
  output: { kind: OutputKind; max_bytes?: number };
  /**
   * Other models for the same task (the model ladder, SPEC.md §10.4). Each browser gets the best one
   * that fits it; with verification.crowd they also give the vote different voices. `weight` is the
   * model's vote weight (measured quality, 1 − WER); the main model's is 1 unless it is listed lower.
   */
  alternates?: Alternate[];
  verification: {
    duplicate_rate: number; known_answer_rate: number; tolerance?: number;
    /** Crowd voting: this many independent results per task, combined by a weighted vote (transcription). */
    crowd?: number;
    /** Vote weight of the main model when it has alternates, (0, 1]. Default 1. */
    main_weight?: number;
  };
  priority?: 'low' | 'normal' | 'high';
  /** "math": donated idle capacity, trial-factoring jobs only (math.ts). */
  modes?: Array<'own' | 'exchange' | 'speedrun' | 'market' | 'math'>;
  /** Privacy level (SPEC §6.5). Default "open": public content, any consenting visitor. */
  privacy?: PrivacyLevel;
  /** Which devices may take the job's tasks: "all" (default) or "computers" (no phones or tablets, SPEC §11). */
  devices?: 'all' | 'computers';
  /** Fragmented jobs only: the fragment format of the inputs. */
  fragment?: FragmentFormat;
  /** Private-fleet jobs only: how inputs and results travel (e2e or hybrid). */
  fleet?: FleetData;
  /** Must match the privacy level: "public-content-only" for open jobs (see VISIBILITY). */
  visibility: 'public-content-only' | 'org-private' | 'pseudonymized' | 'encrypted';
}

export interface Alternate {
  model: ModelRef;
  /** Params that replace the job's for this model (e.g. Whisper's language). */
  params?: Record<string, ParamValue>;
  /** Vote weight, (0, 1]. Default 1. */
  weight?: number;
  /**
   * A rung for fast devices only: offered only to a device whose measured busy rate (tasks per second,
   * LeaseRequest.rates, same backend) for the model `sha256` is at least `tasks_per_second`. A device
   * with no measurement runs a lower rung first, which measures it. Used to keep whisper-large-v3-turbo
   * off integrated GPUs, where its first window did not finish in 6 minutes (bench/RESULTS.md).
   */
  min_rate?: { sha256: string; tasks_per_second: number };
}

export const MAX_ALTERNATES = 6;
export const MAX_CROWD = 7;

/** Every model a job may run: the main one first, then its alternates, as runnable job specs. */
export function variants(job: JobSpec): Array<{ index: number; job: JobSpec; weight: number }> {
  const main = { index: 0, job, weight: job.verification.main_weight ?? 1 };
  return [main, ...(job.alternates ?? []).map((a, i) => ({
    index: i + 1,
    job: { ...job, model: a.model, params: a.params ?? job.params, alternates: undefined },
    weight: a.weight ?? 1
  }))];
}

// ---- Runtime registry ----

export interface TaskInfo {
  input: InputKind;
  output: OutputKind;
  /**
   * Positional arguments of the pipeline call. "$input" is the task input; other names are taken
   * from params (and are required). Default: ["$input"]. Remaining params go in the options object.
   */
  call?: string[];
  /** The pipeline accepts an array of inputs in one call. Otherwise inputs run one at a time. */
  batch?: boolean;
}

export type RuntimeKind = 'transformers' | 'wllama' | 'webllm' | 'fhe' | 'factor';
/** Model file format a runtime reads: ONNX (transformers.js), GGUF (llama.cpp), MLC (WebLLM). */
export type ModelFormat = 'onnx' | 'gguf' | 'mlc';

export interface RuntimeInfo {
  kind: RuntimeKind;
  /** Model file format; "fhe": no model files (encrypted jobs, SPEC §6.6). */
  format: ModelFormat | 'fhe' | 'program';
  /** Backends the runtime can use. */
  backends: Backend[];
  /** Exact, pinned module URL. The only code allowed to execute jobs. */
  url: string;
  version: string;
  /**
   * Every file of the runtime the runner loads, by name in the url's folder, with its sha256.
   * The runner checks each one before running it (the main module, and ONNX Runtime's loader and engine).
   */
  files: { module: string; wasmLoader?: string; wasm?: string; sha256: Record<string, string> };
  tasks: Record<string, TaskInfo>;
}

const LABELS = ['$input', 'candidate_labels'];

/** Approved runtimes (SPEC.md §12). Versions are pinned so every contributor runs identical code. */
export const RUNTIMES: Record<string, RuntimeInfo> = {
  'transformers.js@3': {
    kind: 'transformers',
    format: 'onnx',
    backends: ['webgpu', 'wasm'],
    version: '3.8.1',
    url: 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/transformers.min.js',
    files: {
      module: 'transformers.min.js',
      wasmLoader: 'ort-wasm-simd-threaded.jsep.mjs',
      wasm: 'ort-wasm-simd-threaded.jsep.wasm',
      sha256: {
        'transformers.min.js': 'aa5002b70e789798da263f5f99c62bd3e8fcd0c119258a493c40c180648365fa',
        'ort-wasm-simd-threaded.jsep.mjs': '08fb86ec433c78bfb032c5d84a68b8e8e5a8d81268fa39e24314179a5767a5b9',
        'ort-wasm-simd-threaded.jsep.wasm': 'c46655e8a94afc45338d4cb2b840475f88e5012d524509916e505079c00bfa39'
      }
    },
    tasks: {
      // text in
      'feature-extraction': { input: 'text', output: 'embedding', batch: true },
      'text-classification': { input: 'text', output: 'json', batch: true },
      'token-classification': { input: 'text', output: 'json' },
      'zero-shot-classification': { input: 'text', output: 'json', call: LABELS },
      'question-answering': { input: 'text', output: 'json', call: ['question', '$input'] },
      'fill-mask': { input: 'text', output: 'json' },
      'summarization': { input: 'text', output: 'text', batch: true },
      'translation': { input: 'text', output: 'text', batch: true },
      'text2text-generation': { input: 'text', output: 'text', batch: true },
      'text-generation': { input: 'text', output: 'text' },
      'text-to-audio': { input: 'text', output: 'audio' },
      // audio in
      'automatic-speech-recognition': { input: 'audio', output: 'text', batch: true },
      'audio-classification': { input: 'audio', output: 'json' },
      'zero-shot-audio-classification': { input: 'audio', output: 'json', call: LABELS },
      // image in
      'image-feature-extraction': { input: 'image', output: 'embedding', batch: true },
      'image-classification': { input: 'image', output: 'json' },
      'zero-shot-image-classification': { input: 'image', output: 'json', call: LABELS },
      'object-detection': { input: 'image', output: 'json' },
      'zero-shot-object-detection': { input: 'image', output: 'json', call: LABELS },
      'image-segmentation': { input: 'image', output: 'json' },
      'image-to-text': { input: 'image', output: 'text' },
      // Florence-2 style models: an image plus a fixed task prompt (<CAPTION>, <OCR>…). Run by model class, not pipeline.
      'image-text-to-text': { input: 'image', output: 'text', call: ['$input', 'prompt'] },
      'document-question-answering': { input: 'image', output: 'json', call: ['$input', 'question'] },
      'depth-estimation': { input: 'image', output: 'json' },
      'image-to-image': { input: 'image', output: 'image' },
      'background-removal': { input: 'image', output: 'image' }
    }
  },
  // Encrypted jobs (SPEC §6.6): Microsoft SEAL via node-seal, one reviewed program. Registry: FHE_RUNTIME.
  fhe: {
    kind: 'fhe', format: 'fhe', backends: ['wasm'],
    version: FHE_RUNTIME.version, url: FHE_RUNTIME.url + FHE_RUNTIME.files.module,
    files: { module: FHE_RUNTIME.files.module, wasmLoader: FHE_RUNTIME.files.module, wasm: FHE_RUNTIME.files.wasm, sha256: FHE_RUNTIME.files.sha256 },
    tasks: { 'linear-score': { input: 'text', output: 'text' } }
  },
  // Large language models (SPEC §5.1): GGUF on CPU/GPU, MLC on GPU. Text generation only.
  'wllama@4': WLLAMA,
  'webllm@0.2': WEBLLM,
  // Trial factoring for GIMPS (math.ts): PageWatt's own reviewed program, no model.
  [TRIAL_FACTOR_RUNTIME]: TRIAL_FACTOR
};

export function taskInfo(job: Pick<JobSpec, 'runtime' | 'task'>): TaskInfo {
  const t = RUNTIMES[job.runtime]?.tasks[job.task];
  if (!t) throw new Error(`Task "${job.task}" is not supported by runtime "${job.runtime}".`);
  return t;
}

// ---- Presets and work units ----

export interface WorkUnit {
  /** What one unit of work is. */
  unit: 'token' | 'character' | 'audio second' | 'image';
  /** How many units make one market work unit (SPEC.md §7.1). */
  marketUnit: number;
  marketUnitLabel: string;
}

export type PresetName = 'embed' | 'translate' | 'transcribe' | 'generate' | 'alt-text' | 'ocr' | 'image-embed';

/** Tested presets (SPEC.md §10.2): a task plus its work unit. Not a limit on what can run. */
export const PRESETS: Record<PresetName, { task: string } & WorkUnit> = {
  embed: { task: 'feature-extraction', unit: 'token', marketUnit: 1e6, marketUnitLabel: '1M tokens' },
  translate: { task: 'translation', unit: 'character', marketUnit: 1e6, marketUnitLabel: '1M characters' },
  transcribe: { task: 'automatic-speech-recognition', unit: 'audio second', marketUnit: 3600, marketUnitLabel: '1 hour of audio' },
  // Prompt over pages (generate.ts): priced on input characters plus the job's max_new_tokens (credits.ts).
  generate: { task: 'text-generation', unit: 'character', marketUnit: 1e6, marketUnitLabel: '1M characters' },
  'alt-text': { task: 'image-text-to-text', unit: 'image', marketUnit: 1000, marketUnitLabel: '1,000 images' },
  ocr: { task: 'image-text-to-text', unit: 'image', marketUnit: 1000, marketUnitLabel: '1,000 images' },
  'image-embed': { task: 'image-feature-extraction', unit: 'image', marketUnit: 1000, marketUnitLabel: '1,000 images' }
};

/** Work unit of a plain task, by input kind. */
export const INPUT_UNITS: Record<InputKind, WorkUnit> = {
  text: { unit: 'character', marketUnit: 1e6, marketUnitLabel: '1M characters' },
  audio: { unit: 'audio second', marketUnit: 3600, marketUnitLabel: '1 hour of audio' },
  image: { unit: 'image', marketUnit: 1000, marketUnitLabel: '1,000 images' }
};

export function workUnit(job: Pick<JobSpec, 'runtime' | 'task' | 'preset'>): WorkUnit {
  if (job.runtime === 'fhe') return { ...FHE_UNIT } as unknown as WorkUnit;
  if (isFactorJob(job)) return { ...FACTOR_UNIT } as unknown as WorkUnit;
  if (job.preset) { const { task: _t, ...u } = PRESETS[job.preset]; return u; }
  return INPUT_UNITS[taskInfo(job).input];
}

/** Default and hard limit on one task's output, in bytes of JSON. */
export const DEFAULT_MAX_OUTPUT = 1_000_000;
export const MAX_OUTPUT_LIMIT = 10_000_000;

// ---- Validation ----

export interface ValidationResult {
  ok: boolean;
  errors: string[];
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MODEL_ID = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;
const FILE_PATH = /^(?!\/)(?!.*\.\.)(?!.*:)[\w.\-/]+$/;
export const DTYPES = new Set(['fp32', 'fp16', 'q8', 'int8', 'uint8', 'q4', 'q4f16', 'bnb4']);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isRate = (v: unknown) => typeof v === 'number' && v >= 0 && v <= 1;

/** Public http(s) URL check. Refuses credentials in the URL and local/private hosts. */
export function isPublicUrl(s: unknown): boolean {
  if (typeof s !== 'string') return false;
  let u: URL;
  try { u = new URL(s); } catch { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  if (u.username || u.password) return false;
  const h = u.hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || !h.includes('.')) return false;
  if (/^(10|127)\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^169\.254\./.test(h)) return false;
  return true;
}

function checkDType(d: unknown, path: string, errors: string[], format: ModelFormat = 'onnx') {
  if (format !== 'onnx') {
    const re = format === 'gguf' ? GGUF_QUANT : MLC_QUANT;
    if (typeof d !== 'string' || !re.test(d)) errors.push(`${path}: unknown ${format.toUpperCase()} quantization "${String(d)}"`);
    return;
  }
  if (typeof d === 'string') {
    if (!DTYPES.has(d)) errors.push(`${path}: unknown dtype "${d}"`);
  } else if (isObj(d) && Object.keys(d).length > 0) {
    for (const [k, v] of Object.entries(d)) {
      if (typeof v !== 'string' || !DTYPES.has(v)) errors.push(`${path}.${k}: unknown dtype "${String(v)}"`);
    }
  } else errors.push(`${path}: must be a dtype or an object of dtypes`);
}


/**
 * Validates a job spec's structure. Strict: unknown runtimes, tasks and fields are rejected.
 * Use checkModelHash too: it confirms model.sha256 matches model.files (async).
 */
export function validateJob(input: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isObj(input)) return { ok: false, errors: ['job spec must be an object'] };
  const j = input;
  // Encrypted jobs (privacy "encrypted", runtime "fhe", SPEC §6.6) have their own shape: no model, a fixed
  // reviewed program. One validator for them, in @pagewatt/fhe.
  // Trial-factoring jobs (math.ts) have one fixed shape.
  if (isFactorJob(j)) {
    const errs = validateFactorJob(j);
    if (typeof j.name !== 'string' || !NAME.test(j.name)) errs.push('name: lowercase letters, digits and dashes, max 63');
    return { ok: errs.length === 0, errors: errs };
  }
  if (isFheJob(j)) {
    const r = validateFheJob(j);
    if (typeof j.name !== 'string' || !NAME.test(j.name)) r.errors.push('name: lowercase letters, digits and dashes, max 63');
    if (j.modes !== undefined && (!Array.isArray(j.modes) || j.modes.some(m => m !== 'own'))) r.errors.push('modes: encrypted jobs run on the site\'s own visitors for now ("own")');
    if (j.visibility !== undefined && j.visibility !== 'encrypted') r.errors.push('visibility: "encrypted" (or leave it out)');
    return { ok: r.errors.length === 0, errors: r.errors };
  }

  const allowed = new Set(['spec', 'name', 'runtime', 'task', 'preset', 'model', 'alternates', 'source', 'chunking', 'params', 'output', 'verification', 'priority', 'modes', 'visibility', 'privacy', 'fragment', 'fleet', 'devices']);
  for (const k of Object.keys(j)) if (!allowed.has(k)) errors.push(`unknown field "${k}"`);

  if (j.spec !== SPEC_VERSION) errors.push(`spec: must be "${SPEC_VERSION}"`);
  if (typeof j.name !== 'string' || !NAME.test(j.name)) errors.push('name: lowercase letters, digits and dashes, max 63');

  const runtime = typeof j.runtime === 'string' ? RUNTIMES[j.runtime] : undefined;
  if (!runtime) errors.push(`runtime: not on the approved list (${Object.keys(RUNTIMES).join(', ')})`);
  const task = runtime && typeof j.task === 'string' ? runtime.tasks[j.task] : undefined;
  if (runtime && !task) errors.push(`task: "${String(j.task)}" is not supported by ${String(j.runtime)}`);

  if (j.preset !== undefined) {
    const p = typeof j.preset === 'string' ? PRESETS[j.preset as PresetName] : undefined;
    if (!p) errors.push(`preset: must be one of ${Object.keys(PRESETS).join(', ')}`);
    else if (p.task !== j.task) errors.push(`preset: "${String(j.preset)}" runs task "${p.task}"`);
  }

  const m = j.model;
  if (!isObj(m)) errors.push('model: required');
  else {
    if (typeof m.id !== 'string' || !MODEL_ID.test(m.id)) errors.push('model.id: must look like "owner/name"');
    if (m.source !== 'huggingface') errors.push('model.source: must be "huggingface"');
    if (typeof m.revision !== 'string' || !HEX40.test(m.revision)) errors.push('model.revision: must be a 40-character commit hash');
    if (typeof m.sha256 !== 'string' || !HEX64.test(m.sha256)) errors.push('model.sha256: must be a 64-character lowercase hex hash');
    if (!isObj(m.files) || Object.keys(m.files).length === 0) errors.push('model.files: list every file with its sha256');
    else for (const [p, h] of Object.entries(m.files)) {
      if (!FILE_PATH.test(p)) errors.push(`model.files: bad path "${p}"`);
      if (typeof h !== 'string' || !HEX64.test(h)) errors.push(`model.files["${p}"]: must be a sha256`);
    }
    if (!isObj(m.dtype) || Object.keys(m.dtype).length === 0) errors.push('model.dtype: give at least one backend (webgpu, wasm)');
    else for (const [b, d] of Object.entries(m.dtype)) {
      if (b !== 'webgpu' && b !== 'wasm') errors.push(`model.dtype.${b}: unknown backend`);
      else if (runtime && !runtime.backends.includes(b)) errors.push(`model.dtype.${b}: ${String(j.runtime)} does not run on ${b}`);
      else checkDType(d, `model.dtype.${b}`, errors, runtime?.format === 'fhe' || runtime?.format === 'program' ? undefined : runtime?.format);
    }
    if (runtime?.format === 'gguf' && isObj(m.files) && !Object.keys(m.files).some(f => f.endsWith('.gguf')))
      errors.push('model.files: a wllama job needs a .gguf file');
    if (runtime?.kind === 'transformers' && j.task === 'text-generation' && isObj(m.dtype)
        && Object.values(m.dtype).some(d => (typeof d === 'string' ? [d] : isObj(d) ? Object.values(d) : []).includes('q4f16')))
      errors.push(`model.dtype: ${Q4F16_LLM_PROBLEM}`);
    if (runtime?.format === 'mlc' && typeof m.id === 'string' && !WEBLLM_LIBS[m.id])
      errors.push(`model.id: "${m.id}" has no reviewed MLC model library (see WEBLLM_LIBS)`);
    if (!isObj(m.bytes)) errors.push('model.bytes: download size per backend (run pin-model)');
    else {
      for (const [b, n] of Object.entries(m.bytes))
        if (!isObj(m.dtype) || !(b in m.dtype) || !Number.isInteger(n) || (n as number) <= 0) errors.push(`model.bytes.${b}: positive integer for a backend in model.dtype`);
      if (isObj(m.dtype)) for (const b of Object.keys(m.dtype)) if (!(b in m.bytes)) errors.push(`model.bytes.${b}: missing`);
    }
    for (const k of Object.keys(m)) if (!['id', 'source', 'revision', 'files', 'sha256', 'dtype', 'bytes'].includes(k)) errors.push(`model: unknown field "${k}"`);
  }

  if (j.alternates !== undefined) {
    if (!Array.isArray(j.alternates) || j.alternates.length > MAX_ALTERNATES) errors.push(`alternates: a list of at most ${MAX_ALTERNATES} models`);
    else j.alternates.forEach((a, i) => {
      // Each alternate must make a valid job on its own (same checks as the main model and params).
      const ok = isObj(a) && Object.keys(a).every(k => ['model', 'params', 'weight', 'min_rate'].includes(k))
        && (a.weight === undefined || (typeof a.weight === 'number' && a.weight > 0 && a.weight <= 1))
        && (a.min_rate === undefined || (isObj(a.min_rate) && Object.keys(a.min_rate).length === 2 && typeof a.min_rate.sha256 === 'string' && /^[0-9a-f]{64}$/.test(a.min_rate.sha256)
          && typeof a.min_rate.tasks_per_second === 'number' && a.min_rate.tasks_per_second > 0));
      if (!ok) errors.push(`alternates[${i}]: {model, params?, weight? in (0, 1], min_rate?: {sha256, tasks_per_second > 0}}`);
      else for (const e of validateJob({ ...j, model: a.model, params: a.params ?? j.params, alternates: undefined }).errors) errors.push(`alternates[${i}].${e}`);
    });
  }

  const s = j.source;
  // Open jobs read public URLs only; private-fleet URLs are fetched by the member's own browser.
  const urlOk = levelOf(j) === 'private-fleet' ? isFetchableUrl : isPublicUrl;
  if (!isObj(s)) errors.push('source: required');
  else if (s.type === 'sitemap') {
    if (!isPublicUrl(s.url)) errors.push('source.url: must be a public http(s) URL');
    if (s.extract !== 'main-text' && s.extract !== 'images') errors.push('source.extract: "main-text" or "images"');
    else if (task && s.extract === 'images' && task.input !== 'image') errors.push(`source.extract: "images" needs a task with image input, not "${task.input}"`);
  } else if (s.type === 'urls') {
    if (!Array.isArray(s.urls) || s.urls.length === 0) errors.push('source.urls: give at least one URL');
    else s.urls.forEach((u, i) => { if (!urlOk(u)) errors.push(`source.urls[${i}]: must be a ${levelOf(j) === 'private-fleet' ? '' : 'public '}http(s) URL`); });
  } else if (s.type === 'upload') {
    if (typeof s.object !== 'string' || !s.object) errors.push('source.object: required');
  } else errors.push('source.type: must be sitemap, urls or upload');

  if (j.chunking !== undefined) {
    const c = j.chunking;
    if (!isObj(c) || !['tokens', 'characters', 'seconds'].includes(String(c.unit)) || typeof c.max !== 'number' || c.max <= 0)
      errors.push('chunking: needs unit (tokens, characters, seconds) and a positive max');
    else if (c.overlap !== undefined && (c.unit !== 'seconds' || typeof c.overlap !== 'number' || c.overlap < 0 || c.overlap > (c.max as number) / 2))
      errors.push('chunking.overlap: seconds, at most half of max (audio only)');
  }

  const params = j.params === undefined ? {} : j.params;
  if (!isObj(params)) errors.push('params: must be an object');
  else {
    for (const [k, v] of Object.entries(params)) {
      const ok = ['string', 'number', 'boolean'].includes(typeof v) || (Array.isArray(v) && v.every(x => typeof x === 'string'));
      if (!ok) errors.push(`params.${k}: only strings, numbers, booleans and lists of strings`);
    }
    for (const arg of task?.call ?? []) if (arg !== '$input' && !(arg in params)) errors.push(`params.${arg}: required by task "${String(j.task)}"`);
    errors.push(...imagePresetProblems({ task: j.task, preset: j.preset as PresetName | undefined, params: params as JobSpec['params'], source: j.source as Source }));
  }

  const o = j.output;
  if (!isObj(o)) errors.push('output: required');
  else {
    for (const k of Object.keys(o)) if (k !== 'kind' && k !== 'max_bytes') errors.push(`output: unknown field "${k}"`);
    if (j.preset === 'generate') errors.push(...validateGenerateParams(isObj(params) ? params as Record<string, ParamValue> : undefined, o.kind));
    else if (task && o.kind !== task.output) errors.push(`output.kind: task "${String(j.task)}" outputs "${task.output}"`);
    if (o.max_bytes !== undefined && (!Number.isInteger(o.max_bytes) || (o.max_bytes as number) < 1 || (o.max_bytes as number) > MAX_OUTPUT_LIMIT))
      errors.push(`output.max_bytes: integer from 1 to ${MAX_OUTPUT_LIMIT}`);
  }

  const v = j.verification;
  if (!isObj(v)) errors.push('verification: required');
  else {
    if (!isRate(v.duplicate_rate)) errors.push('verification.duplicate_rate: number between 0 and 1');
    if (!isRate(v.known_answer_rate)) errors.push('verification.known_answer_rate: number between 0 and 1');
    if (v.tolerance !== undefined && (typeof v.tolerance !== 'number' || v.tolerance < 0)) errors.push('verification.tolerance: non-negative number');
    if (v.crowd !== undefined) {
      if (!Number.isInteger(v.crowd) || (v.crowd as number) < 1 || (v.crowd as number) > MAX_CROWD) errors.push(`verification.crowd: integer from 1 to ${MAX_CROWD}`);
      else if (j.task !== 'automatic-speech-recognition' && (v.crowd as number) > 1) errors.push('verification.crowd: only for automatic-speech-recognition (votes combine transcripts)');
    }
    if (v.main_weight !== undefined && (typeof v.main_weight !== 'number' || v.main_weight <= 0 || v.main_weight > 1)) errors.push('verification.main_weight: number in (0, 1]');
    for (const k of Object.keys(v)) if (!['duplicate_rate', 'known_answer_rate', 'tolerance', 'crowd', 'main_weight'].includes(k)) errors.push(`verification: unknown field "${k}"`);
  }

  if (j.priority !== undefined && !['low', 'normal', 'high'].includes(String(j.priority))) errors.push('priority: low, normal or high');
  if (j.modes !== undefined) {
    const ok = ['own', 'exchange', 'speedrun', 'market'];
    if (!Array.isArray(j.modes) || j.modes.some(x => !ok.includes(String(x)))) errors.push(`modes: any of ${ok.join(', ')}`);
  }
  errors.push(...privacyProblems(j));
  if (j.devices !== undefined && j.devices !== 'all' && j.devices !== 'computers') errors.push('devices: "all" or "computers"');
  if (levelOf(j) === 'fragmented' && task && task.input !== 'text') errors.push('privacy: fragmented jobs need a text-input task');

  return { ok: errors.length === 0, errors };
}

/** True when each model.sha256 (main and alternates) is the hash of its files manifest. */
export async function checkModelHash(job: JobSpec): Promise<boolean> {
  // Encrypted jobs have no model files: model.sha256 is the evaluation key's hash, checked by the worker.
  if (isFactorJob(job)) return Object.keys(job.model?.files ?? {}).length === 0 && job.model?.sha256 === TRIAL_FACTOR.files.sha256[TRIAL_FACTOR.files.module];
  if (job.runtime === 'fhe') return Object.keys(job.model?.files ?? {}).length === 0 && job.model?.sha256 === (job as unknown as { fhe?: { eval_key_sha256?: string } }).fhe?.eval_key_sha256;
  for (const model of [job.model, ...(job.alternates ?? []).map(a => a.model)]) {
    const entries = Object.entries(model.files).map(([path, sha256]) => ({ path, sha256 }));
    if ((await sha256Hex(manifestText(entries))) !== model.sha256) return false;
  }
  return true;
}

/** Picks the dtype for a backend, or null if the spec does not support that backend. */
export function dtypeFor(job: JobSpec, backend: Backend): DType | null {
  return job.model.dtype[backend] ?? null;
}

export { manifestText, sha256Hex } from './pin.ts';
export * from './capacity.ts';
export * from './devices.ts';
export * from './verify.ts';
export * from './api.ts';
export * from './text.ts';
export * from './credits.ts';
export * from './audio.ts';
export * from './market.ts';
export * from './order.ts';
export * from './consensus.ts';
export * from './transcript.ts';
export * from './languages.ts';
export * from './privacy.ts';
export * from './encrypted.ts';
export * from './generate.ts';
export * from './prompts.ts';

/** Kind of a job's results: the task's output kind, or for preset "generate" the job's output.kind (text or json). */
export function outputKind(job: Pick<JobSpec, 'runtime' | 'task' | 'preset' | 'output'>): OutputKind {
  if (job.runtime === 'fhe' || isFactorJob(job)) return 'text'; // a base64 ciphertext; a trial-factoring result as JSON
  return job.preset === 'generate' ? job.output.kind : taskInfo(job).output;
}
export * from './image.ts';
export * from './math.ts';
export * from './llm-runtimes.ts';
export * from './hf.ts';
