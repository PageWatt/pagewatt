// Any Hugging Face model (SPEC.md §5.1): find, check and pin a public model for an approved runtime.
//
// Used in two places with the same code:
//   - the person's browser (model picker): search and show what a model needs, before choosing;
//   - the platform: resolve the pick again from Hugging Face (never trusting the browser), pin it
//     (exact commit, every file with its sha256) and write the job's model block.
// Models are data: no review is needed. But repos that need their own code (trust_remote_code) are
// refused, since our runtimes never run repo code, and gated or private repos are refused, since
// contributors' browsers download the files anonymously.

import type { Backend, DType, ModelFormat, ModelRef } from './index.ts';
import { RUNTIMES } from './index.ts';
import { loadedFiles, modelReach, REACH_LABEL, type ModelReach } from './capacity.ts';
import { GGUF_QUANT, Q4F16_LLM_PROBLEM, WEBLLM_LIBS } from './llm-runtimes.ts';
import { dtypeOfFile, manifestText, sha256Hex } from './pin.ts';

export const HF = 'https://huggingface.co';
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

// ---- Hugging Face API shapes (the fields we read) ----

export interface HfModelInfo {
  id: string;
  /** Commit of the revision asked for. */
  sha?: string;
  private?: boolean;
  disabled?: boolean;
  gated?: false | 'auto' | 'manual' | boolean;
  library_name?: string;
  pipeline_tag?: string;
  tags?: string[];
  downloads?: number;
  likes?: number;
  cardData?: { license?: string | string[]; license_name?: string };
  config?: { auto_map?: Record<string, unknown>; architectures?: string[]; model_type?: string };
  siblings?: Array<{ rfilename: string }>;
}

export interface HfPathInfo {
  type: 'file' | 'directory';
  path: string;
  size: number;
  /** Git blob id (sha1); for LFS files, lfs.oid is the sha256 of the content. */
  oid?: string;
  lfs?: { oid: string; size: number };
}

// ---- Search (in the browser) ----

/** Hugging Face filters that find models an approved runtime can read. */
export const SEARCH_FILTERS: Record<ModelFormat, string> = { onnx: 'transformers.js', gguf: 'gguf', mlc: 'mlc-llm' };

export function searchUrl(query: string, format: ModelFormat, limit = 20): string {
  const p = new URLSearchParams({ search: query, filter: SEARCH_FILTERS[format], sort: 'downloads', direction: '-1', limit: String(limit) });
  p.append('expand[]', 'downloads'); p.append('expand[]', 'likes'); p.append('expand[]', 'pipeline_tag');
  p.append('expand[]', 'tags'); p.append('expand[]', 'library_name'); p.append('expand[]', 'gated');
  return `${HF}/api/models?${p}`;
}

export function infoUrl(id: string, revision = 'main'): string {
  return `${HF}/api/models/${id}/revision/${encodeURIComponent(revision)}`;
}

export function treeUrl(id: string, revision: string): string {
  return `${HF}/api/models/${id}/tree/${revision}?recursive=true&expand=false`;
}

// ---- Checks ----

export const MODEL_ID_RE = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;

export type LicenseClass = 'open' | 'conditions' | 'non-commercial' | 'unknown';

/** The license id of a model, from its card or its tags ("license:apache-2.0"). */
export function licenseOf(info: Pick<HfModelInfo, 'cardData' | 'tags'>): string {
  const c = info.cardData?.license;
  const fromCard = Array.isArray(c) ? c[0] : c;
  const fromTag = info.tags?.find(t => t.startsWith('license:'))?.slice(8);
  const l = (fromCard ?? fromTag ?? '').toLowerCase();
  return l === 'other' && info.cardData?.license_name ? `other (${info.cardData.license_name.toLowerCase()})` : l || 'unknown';
}

const OPEN = /^(apache-2\.0|mit|bsd(-\d-clause)?|cc0-1\.0|cc-by-4\.0|cc-by-sa-4\.0|cc-by-3\.0|cc-by-2\.0|unlicense|wtfpl|mpl-2\.0|lgpl.*|gpl.*|agpl.*|afl-3\.0|artistic-2\.0|ecl-2\.0|isc|zlib|odc-by|pddl|cdla-permissive-[12]\.0|openrail(\+\+)?|bigscience-openrail-m|creativeml-openrail-m|bigcode-openrail-m)$/;
const NON_COMMERCIAL = /(^|[-_ (])nc([-_ )]|$)|non-?commercial|research[-_ ]only|cc-by-nc|apple-ascl|deepfloyd|mnpl|fair-noncommercial/;
const CONDITIONS = /^(llama\d|llama[\d.]+|gemma|health-ai-developer-foundations|qwen|tongyi|deepseek|falcon|bigscience-bloom-rail-1\.0|openrail-m|other.*)/;

/** Coarse license class: open, open with conditions (Llama, Gemma…), non-commercial, or unknown. */
export function licenseClass(license: string): LicenseClass {
  const l = license.toLowerCase();
  if (NON_COMMERCIAL.test(l)) return 'non-commercial';
  if (OPEN.test(l)) return 'open';
  if (CONDITIONS.test(l)) return 'conditions';
  return 'unknown';
}

export const LICENSE_NOTE: Record<LicenseClass, string> = {
  open: 'Open license.',
  conditions: 'Open with conditions: read the license before commercial use.',
  'non-commercial': 'Non-commercial license: allowed on your own traffic and causes, refused for market jobs.',
  unknown: 'License not stated or not recognized: check the model card.'
};

/** Why a repo cannot be used at all, or null. */
export function repoProblem(info: HfModelInfo): string | null {
  if (info.private) return 'private repository';
  if (info.disabled) return 'repository disabled by Hugging Face';
  if (info.gated) return 'gated repository (needs a Hugging Face login): contributors download anonymously';
  if (info.tags?.includes('custom_code') || (info.config?.auto_map && Object.keys(info.config.auto_map).length))
    return 'needs its own code (trust_remote_code): PageWatt runtimes never run code from a model repo';
  return null;
}

// ---- Formats and variants ----

/** Formats an approved runtime can read in this repo. */
export function formatsOf(info: HfModelInfo, files: string[]): ModelFormat[] {
  const out: ModelFormat[] = [];
  if (files.some(f => dtypeOfFile(f) !== null)) out.push('onnx');
  if (files.some(f => f.endsWith('.gguf') && !isGgufExtra(f))) out.push('gguf');
  if (files.includes('mlc-chat-config.json') || info.library_name === 'mlc-llm') out.push('mlc');
  return out;
}

export const RUNTIME_FOR: Record<ModelFormat, string> = { onnx: 'transformers.js@3', gguf: 'wllama@4', mlc: 'webllm@0.2' };

/** Vision projectors and other GGUF side files that are not a model on their own. */
const isGgufExtra = (f: string) => /(^|\/)(mmproj|imatrix)[^/]*\.gguf$/i.test(f) || /-(0000[2-9]|000[1-9]\d)-of-\d{5}\.gguf$/.test(f);

/** Quantization of a GGUF file from its name, e.g. "qwen2.5-0.5b-instruct-q4_k_m.gguf" → "Q4_K_M". */
export function ggufQuant(path: string): string | null {
  const m = /[-._](I?Q\d(?:_[A-Za-z0-9]+)*|F16|BF16|F32)(?:-0000\d-of-\d{5})?\.gguf$/i.exec(path);
  if (!m) return null;
  const q = m[1]!.toUpperCase();
  return GGUF_QUANT.test(q) ? q : null;
}

/** All parts of a (possibly split) GGUF file: "x-00001-of-00003.gguf" → its three parts. */
export function ggufParts(first: string, files: string[]): string[] {
  const m = /^(.*)-00001-of-(\d{5})\.gguf$/.exec(first);
  if (!m) return [first];
  const n = Number(m[2]);
  return Array.from({ length: n }, (_, i) => `${m[1]}-${String(i + 1).padStart(5, '0')}-of-${m[2]}.gguf`).filter(p => files.includes(p));
}

/** One way to run a model: a runtime, a quantization per backend, its files and download size. */
export interface ModelVariant {
  runtime: string;
  format: ModelFormat;
  /** Picker key: the ONNX dtype, the GGUF file, or "mlc". */
  key: string;
  label: string;
  dtype: Partial<Record<Backend, DType>>;
  /** Files to pin (all backends). */
  files: string[];
  bytes: Partial<Record<Backend, number>>;
  /** Who can run it, by the larger backend download. */
  reach: ModelReach;
  reachLabel: string;
  /** "GPU", "CPU" or "GPU or CPU". */
  devices: string;
  /** Reasons this variant cannot run (empty when it can). */
  problems: string[];
}

const ONNX_WASM_OK = new Set(['fp32', 'q8', 'int8', 'uint8', 'q4', 'bnb4', 'fp16']);
const ONNX_ORDER = ['q4f16', 'q4', 'q8', 'int8', 'uint8', 'bnb4', 'fp16', 'fp32'];

function variant(v: Omit<ModelVariant, 'reach' | 'reachLabel' | 'devices'>): ModelVariant {
  const mb = Math.max(0, ...Object.values(v.bytes).map(b => (b ?? 0) / 1e6));
  const reach = modelReach(mb);
  const backs = Object.keys(v.dtype) as Backend[];
  const devices = backs.length === 2 ? 'GPU or CPU' : backs[0] === 'webgpu' ? 'GPU' : 'CPU';
  const problems = [...v.problems];
  if (reach === 'too-big') problems.push(`${Math.round(mb)} MB is over the 5 GB limit`);
  return { ...v, problems, reach, reachLabel: REACH_LABEL[reach], devices };
}

/** Every runnable variant of a repo, from its file list with sizes. */
export function modelVariants(info: HfModelInfo, tree: HfPathInfo[]): ModelVariant[] {
  const files = tree.filter(e => e.type === 'file').map(e => e.path);
  const size = new Map(tree.map(e => [e.path, e.lfs?.size ?? e.size]));
  const sum = (ps: string[]) => ps.reduce((s, p) => s + (size.get(p) ?? 0), 0);
  const configs = files.filter(f => /^[\w.-]+\.json$/.test(f));
  const out: ModelVariant[] = [];
  const formats = formatsOf(info, files);

  if (formats.includes('onnx')) {
    const task = info.pipeline_tag;
    const tasks = RUNTIMES['transformers.js@3']!.tasks;
    const taskProblem = task && !tasks[task] ? [`task "${task}" is not one transformers.js runs`] : [];
    const dtypes = [...new Set(files.map(dtypeOfFile).filter((d): d is string => d !== null))]
      .sort((a, b) => ONNX_ORDER.indexOf(a) - ONNX_ORDER.indexOf(b));
    for (const d of dtypes) {
      const pinned = [...configs, ...files.filter(f => dtypeOfFile(f) === d)].sort();
      const loaded = sum(loadedFiles(d, pinned));
      const dtype: Partial<Record<Backend, DType>> = { webgpu: d };
      if (ONNX_WASM_OK.has(d)) dtype.wasm = d;
      const bytes = Object.fromEntries(Object.keys(dtype).map(b => [b, loaded])) as Partial<Record<Backend, number>>;
      const problems = task === 'text-generation' && d === 'q4f16' ? [...taskProblem, Q4F16_LLM_PROBLEM] : taskProblem;
      out.push(variant({ runtime: 'transformers.js@3', format: 'onnx', key: d, label: `ONNX ${d}`, dtype, files: pinned, bytes, problems }));
    }
  }

  if (formats.includes('gguf')) {
    for (const f of files.filter(f => f.endsWith('.gguf') && !isGgufExtra(f))) {
      const q = ggufQuant(f);
      const parts = ggufParts(f, files);
      const n = sum(parts);
      const problems = q ? [] : ['quantization not recognized from the file name'];
      out.push(variant({ runtime: 'wllama@4', format: 'gguf', key: f, label: `GGUF ${q ?? '?'}${parts.length > 1 ? ` (${parts.length} parts)` : ''}`,
        dtype: { webgpu: q ?? 'F16', wasm: q ?? 'F16' }, files: parts, bytes: { webgpu: n, wasm: n }, problems }));
    }
  }

  if (formats.includes('mlc')) {
    const q = /-(q\d+f\d+(?:_\d+)?)-MLC$/i.exec(info.id)?.[1]?.toLowerCase() ?? 'q4f16_1';
    const pinned = files.filter(f => !/\.(md|png|jpg|gif)$/i.test(f) && !f.startsWith('.'));
    const problems = WEBLLM_LIBS[info.id] ? [] : ['no reviewed MLC model library for this repo (WebLLM prebuilt list only)'];
    out.push(variant({ runtime: 'webllm@0.2', format: 'mlc', key: 'mlc', label: `MLC ${q}`, dtype: { webgpu: q }, files: pinned, bytes: { webgpu: sum(pinned) }, problems }));
  }
  return out;
}

/** Everything the picker shows about a model. */
export interface ModelSummary {
  id: string;
  revision: string;
  task: string | null;
  license: string;
  licenseClass: LicenseClass;
  licenseNote: string;
  downloads: number;
  /** Why the repo cannot be used at all (custom code, gated…), or null. */
  problem: string | null;
  variants: ModelVariant[];
}

export function summarize(info: HfModelInfo, tree: HfPathInfo[]): ModelSummary {
  const license = licenseOf(info);
  const lc = licenseClass(license);
  return {
    id: info.id, revision: info.sha ?? '', task: info.pipeline_tag ?? null, license, licenseClass: lc,
    licenseNote: LICENSE_NOTE[lc], downloads: info.downloads ?? 0, problem: repoProblem(info),
    variants: repoProblem(info) ? [] : modelVariants(info, tree)
  };
}

// ---- Resolve and pin (the platform does this; the browser can preview it) ----

async function getJson<T>(f: Fetch, url: string, init?: RequestInit): Promise<T> {
  const r = await f(url, init);
  if (!r.ok) throw new Error(r.status === 404 ? `not found on Hugging Face (${url.replace(HF, '')})` : `Hugging Face answered ${r.status}`);
  return (await r.json()) as T;
}

/** Model info and file tree at an exact commit. */
export async function fetchModel(id: string, revision: string, f: Fetch = fetch): Promise<{ info: HfModelInfo; tree: HfPathInfo[] }> {
  if (!MODEL_ID_RE.test(id)) throw new Error('model id must look like "owner/name"');
  if (!/^[\w.-]{1,64}$/.test(revision)) throw new Error('revision: a branch name or a commit');
  const info = await getJson<HfModelInfo>(f, infoUrl(id, revision));
  if (!info.sha || !/^[0-9a-f]{40}$/.test(info.sha)) throw new Error('Hugging Face gave no commit for this revision');
  const tree = await getJson<HfPathInfo[]>(f, treeUrl(id, info.sha));
  return { info, tree };
}

/** Root files hashed by download (not in Git LFS) must stay small. */
export const MAX_SMALL_FILE_BYTES = 30_000_000;
export const MAX_PINNED_FILES = 400;

export interface Resolved {
  model: ModelRef;
  runtime: string;
  task: string;
  summary: ModelSummary;
  variant: ModelVariant;
}

/**
 * Resolves and pins one variant of a model: exact commit, every file with its sha256 (Git LFS gives it for
 * large files; small files are downloaded and hashed here), and the download size per backend.
 * Throws with a plain reason when the model cannot be used.
 */
export async function resolveModel(id: string, opts: { revision?: string; variant?: string }, f: Fetch = fetch): Promise<Resolved> {
  const { info, tree } = await fetchModel(id, opts.revision ?? 'main', f);
  const summary = summarize(info, tree);
  if (summary.problem) throw new Error(`${id}: ${summary.problem}`);
  if (!summary.variants.length) throw new Error(`${id}: no files an approved runtime can run (ONNX for transformers.js, GGUF, or MLC)`);
  const v = opts.variant ? summary.variants.find(x => x.key === opts.variant) : summary.variants.find(x => !x.problems.length);
  if (!v) throw new Error(`${id}: no variant "${opts.variant ?? ''}"`);
  if (v.problems.length) throw new Error(`${id} (${v.label}): ${v.problems.join('; ')}`);
  if (v.files.length > MAX_PINNED_FILES) throw new Error(`${id}: too many files (${v.files.length})`);

  const byPath = new Map(tree.map(e => [e.path, e]));
  const entries: Array<{ path: string; sha256: string }> = [];
  for (const p of v.files) {
    const e = byPath.get(p);
    if (!e) throw new Error(`${id}: missing ${p}`);
    if (e.lfs?.oid && /^[0-9a-f]{64}$/.test(e.lfs.oid)) { entries.push({ path: p, sha256: e.lfs.oid }); continue; }
    if (e.size > MAX_SMALL_FILE_BYTES) throw new Error(`${id}: ${p} is large but not in Git LFS, so it has no sha256 to pin`);
    const r = await f(`${HF}/${id}/resolve/${info.sha}/${p}`);
    if (!r.ok) throw new Error(`${id}: could not download ${p} (${r.status})`);
    entries.push({ path: p, sha256: await sha256Hex(await r.arrayBuffer()) });
  }
  const model: ModelRef = {
    id, source: 'huggingface', revision: info.sha!,
    files: Object.fromEntries([...entries].sort((a, b) => (a.path < b.path ? -1 : 1)).map(e => [e.path, e.sha256])),
    sha256: await sha256Hex(manifestText(entries)),
    dtype: v.dtype, bytes: v.bytes
  };
  const task = v.format === 'onnx' ? info.pipeline_tag ?? 'feature-extraction' : 'text-generation';
  return { model, runtime: v.runtime, task, summary, variant: v };
}

/**
 * Checks a model block someone else pinned (a buyer's order, an API job) against Hugging Face: same
 * commit, every file present with the same sha256 (LFS files by their LFS sha256; small files by
 * download), no custom code, not gated. Returns the problems (empty when it matches).
 */
export async function verifyPinnedModel(model: ModelRef, f: Fetch = fetch): Promise<{ problems: string[]; summary?: ModelSummary }> {
  let got: { info: HfModelInfo; tree: HfPathInfo[] };
  try { got = await fetchModel(model.id, model.revision, f); } catch (e) { return { problems: [String((e as Error).message)] }; }
  const summary = summarize(got.info, got.tree);
  const problems: string[] = [];
  if (summary.problem) problems.push(summary.problem);
  if (got.info.sha !== model.revision) problems.push('model.revision: not a commit of this repo');
  const byPath = new Map(got.tree.map(e => [e.path, e]));
  for (const [p, sha] of Object.entries(model.files)) {
    const e = byPath.get(p);
    if (!e) { problems.push(`model.files: ${p} is not in the repo at this commit`); continue; }
    if (e.lfs?.oid) { if (e.lfs.oid !== sha) problems.push(`model.files: ${p} sha256 does not match Hugging Face`); continue; }
    if (e.size > MAX_SMALL_FILE_BYTES) { problems.push(`model.files: ${p} is too large to check`); continue; }
    const r = await f(`${HF}/${model.id}/resolve/${model.revision}/${p}`);
    if (!r.ok || (await sha256Hex(await r.arrayBuffer())) !== sha) problems.push(`model.files: ${p} sha256 does not match Hugging Face`);
  }
  return { problems, summary };
}
