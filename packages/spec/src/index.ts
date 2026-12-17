// PageWatt job spec v0.1 — types, registries and validation.
// A job spec is declarative: it names an approved runtime and a pinned, hashed model.
// It never carries code. See SPEC.md §5.

export const SPEC_VERSION = 'pagewatt/job@0.1';

export type RecipeName = 'embed' | 'translate' | 'transcribe';
export type Backend = 'webgpu' | 'wasm';

/** A model data type, or one per model part (e.g. { encoder_model: 'fp32', decoder_model_merged: 'q4' }). */
export type DType = string | Record<string, string>;

export interface ModelRef {
  /** Hugging Face repo id, e.g. "Xenova/all-MiniLM-L6-v2". */
  id: string;
  source: 'huggingface';
  /** Git commit of the model repo. Pins exactly which files are fetched. */
  revision: string;
  /** sha256 of the file manifest (see manifestText in pin.ts). Checked by the runner before execution. */
  sha256: string;
  dtype: Partial<Record<Backend, DType>>;
}

export type Source =
  | { type: 'sitemap'; url: string; extract: 'main-text' }
  | { type: 'urls'; urls: string[]; extract?: 'main-text' | 'audio' }
  | { type: 'upload'; object: string };

export type Output =
  | { type: 'embedding'; dims: number }
  | { type: 'translation'; target_lang: string }
  | { type: 'transcript'; timestamps?: boolean };

export interface Verification {
  duplicate_rate: number;
  known_answer_rate: number;
  tolerance?: number;
}

export interface JobSpec {
  spec: typeof SPEC_VERSION;
  name: string;
  recipe: RecipeName;
  runtime: string;
  model: ModelRef;
  source: Source;
  chunking?: { unit: 'tokens' | 'characters' | 'seconds'; max: number };
  params?: Record<string, string | number | boolean>;
  output: Output;
  verification: Verification;
  priority?: 'low' | 'normal' | 'high';
  modes?: Array<'own' | 'exchange' | 'speedrun' | 'market' | 'cause'>;
  visibility: 'public-content-only';
}

// ---- Registries ----

export interface RecipeInfo {
  /** The unit work is counted in. */
  unit: 'token' | 'character' | 'audio second';
  /** How many units make one market work unit (SPEC.md §7.1). */
  marketUnit: number;
  marketUnitLabel: string;
  output: Output['type'];
  /** transformers.js pipeline task used by this recipe. */
  pipeline: string;
}

export const RECIPES: Record<RecipeName, RecipeInfo> = {
  embed: { unit: 'token', marketUnit: 1e6, marketUnitLabel: '1M tokens', output: 'embedding', pipeline: 'feature-extraction' },
  translate: { unit: 'character', marketUnit: 1e6, marketUnitLabel: '1M characters', output: 'translation', pipeline: 'translation' },
  transcribe: { unit: 'audio second', marketUnit: 3600, marketUnitLabel: '1 hour of audio', output: 'transcript', pipeline: 'automatic-speech-recognition' }
};

export interface RuntimeInfo {
  /** Exact, pinned module URL. The only code allowed to execute jobs. */
  url: string;
  version: string;
}

/** Approved runtimes (SPEC.md §12). Versions are pinned so every contributor runs identical code. */
export const RUNTIMES: Record<string, RuntimeInfo> = {
  'transformers.js@3': {
    version: '3.8.1',
    url: 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/transformers.min.js'
  }
};

// ---- Validation ----

export interface ValidationResult {
  ok: boolean;
  errors: string[];
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MODEL_ID = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;
const DTYPES = new Set(['fp32', 'fp16', 'q8', 'int8', 'uint8', 'q4', 'q4f16', 'bnb4']);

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

function checkDType(d: unknown, path: string, errors: string[]) {
  if (typeof d === 'string') {
    if (!DTYPES.has(d)) errors.push(`${path}: unknown dtype "${d}"`);
  } else if (isObj(d)) {
    for (const [k, v] of Object.entries(d)) {
      if (typeof v !== 'string' || !DTYPES.has(v)) errors.push(`${path}.${k}: unknown dtype "${String(v)}"`);
    }
  } else errors.push(`${path}: must be a dtype or an object of dtypes`);
}

/** Validates a job spec. Strict: unknown recipes, runtimes, output types and fields are rejected. */
export function validateJob(input: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isObj(input)) return { ok: false, errors: ['job spec must be an object'] };
  const j = input;

  const allowed = new Set(['spec', 'name', 'recipe', 'runtime', 'model', 'source', 'chunking', 'params', 'output', 'verification', 'priority', 'modes', 'visibility']);
  for (const k of Object.keys(j)) if (!allowed.has(k)) errors.push(`unknown field "${k}"`);

  if (j.spec !== SPEC_VERSION) errors.push(`spec: must be "${SPEC_VERSION}"`);
  if (typeof j.name !== 'string' || !NAME.test(j.name)) errors.push('name: lowercase letters, digits and dashes, max 63');

  const recipe = typeof j.recipe === 'string' && j.recipe in RECIPES ? (j.recipe as RecipeName) : null;
  if (!recipe) errors.push(`recipe: must be one of ${Object.keys(RECIPES).join(', ')}`);
  if (typeof j.runtime !== 'string' || !(j.runtime in RUNTIMES)) errors.push(`runtime: not on the approved list (${Object.keys(RUNTIMES).join(', ')})`);

  const m = j.model;
  if (!isObj(m)) errors.push('model: required');
  else {
    if (typeof m.id !== 'string' || !MODEL_ID.test(m.id)) errors.push('model.id: must look like "owner/name"');
    if (m.source !== 'huggingface') errors.push('model.source: must be "huggingface"');
    if (typeof m.revision !== 'string' || !HEX40.test(m.revision)) errors.push('model.revision: must be a 40-character commit hash');
    if (typeof m.sha256 !== 'string' || !HEX64.test(m.sha256)) errors.push('model.sha256: must be a 64-character lowercase hex hash');
    if (!isObj(m.dtype) || Object.keys(m.dtype).length === 0) errors.push('model.dtype: give at least one backend (webgpu, wasm)');
    else for (const [b, d] of Object.entries(m.dtype)) {
      if (b !== 'webgpu' && b !== 'wasm') errors.push(`model.dtype.${b}: unknown backend`);
      else checkDType(d, `model.dtype.${b}`, errors);
    }
  }

  const s = j.source;
  if (!isObj(s)) errors.push('source: required');
  else if (s.type === 'sitemap') {
    if (!isPublicUrl(s.url)) errors.push('source.url: must be a public http(s) URL');
    if (s.extract !== 'main-text') errors.push('source.extract: must be "main-text"');
  } else if (s.type === 'urls') {
    if (!Array.isArray(s.urls) || s.urls.length === 0) errors.push('source.urls: give at least one URL');
    else s.urls.forEach((u, i) => { if (!isPublicUrl(u)) errors.push(`source.urls[${i}]: must be a public http(s) URL`); });
  } else if (s.type === 'upload') {
    if (typeof s.object !== 'string' || !s.object) errors.push('source.object: required');
  } else errors.push('source.type: must be sitemap, urls or upload');

  if (j.chunking !== undefined) {
    const c = j.chunking;
    if (!isObj(c) || !['tokens', 'characters', 'seconds'].includes(String(c.unit)) || typeof c.max !== 'number' || c.max <= 0)
      errors.push('chunking: needs unit (tokens, characters, seconds) and a positive max');
  }

  if (j.params !== undefined) {
    if (!isObj(j.params)) errors.push('params: must be an object');
    else for (const [k, v] of Object.entries(j.params))
      if (!['string', 'number', 'boolean'].includes(typeof v)) errors.push(`params.${k}: only strings, numbers and booleans`);
  }

  const o = j.output;
  if (!isObj(o)) errors.push('output: required');
  else {
    if (recipe && o.type !== RECIPES[recipe].output) errors.push(`output.type: recipe "${recipe}" outputs "${RECIPES[recipe].output}"`);
    if (o.type === 'embedding' && (!Number.isInteger(o.dims) || (o.dims as number) <= 0)) errors.push('output.dims: positive integer');
    if (o.type === 'translation' && (typeof o.target_lang !== 'string' || !o.target_lang)) errors.push('output.target_lang: required');
  }

  const v = j.verification;
  if (!isObj(v)) errors.push('verification: required');
  else {
    if (!isRate(v.duplicate_rate)) errors.push('verification.duplicate_rate: number between 0 and 1');
    if (!isRate(v.known_answer_rate)) errors.push('verification.known_answer_rate: number between 0 and 1');
    if (v.tolerance !== undefined && (typeof v.tolerance !== 'number' || v.tolerance < 0)) errors.push('verification.tolerance: non-negative number');
  }

  if (j.priority !== undefined && !['low', 'normal', 'high'].includes(String(j.priority))) errors.push('priority: low, normal or high');
  if (j.modes !== undefined) {
    const ok = ['own', 'exchange', 'speedrun', 'market', 'cause'];
    if (!Array.isArray(j.modes) || j.modes.some(x => !ok.includes(String(x)))) errors.push(`modes: any of ${ok.join(', ')}`);
  }
  if (j.visibility !== 'public-content-only') errors.push('visibility: must be "public-content-only"');

  return { ok: errors.length === 0, errors };
}

/** Picks the dtype for a backend, or null if the spec does not support that backend. */
export function dtypeFor(job: JobSpec, backend: Backend): DType | null {
  return job.model.dtype[backend] ?? null;
}
