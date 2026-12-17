// Model pinning, for any model architecture.
//
// model.files = every file the runtime may fetch: the repo's root .json configs, plus every ONNX
// graph (and external-data file) in the precisions the job uses. It is an allowlist: listing a
// graph the runtime never loads costs nothing, and anything unlisted is refused by the runner.
//
// manifest = one line per file, "<sha256>  <path>\n", sorted by path (same format as `sha256sum`).
// model.sha256 = sha256(manifest).

import type { DType } from './index.ts';

/** transformers.js file-name suffix per dtype. fp32 has none. */
export const DTYPE_SUFFIX: Record<string, string> = {
  fp32: '', fp16: '_fp16', q8: '_quantized', int8: '_int8', uint8: '_uint8', q4: '_q4', q4f16: '_q4f16', bnb4: '_bnb4'
};
// Longest first, so "_q4f16" is matched before "_q4".
const SUFFIXES = Object.entries(DTYPE_SUFFIX).filter(([, s]) => s).sort((a, b) => b[1].length - a[1].length);

/** The dtype of an ONNX file from its name, e.g. "onnx/decoder_model_merged_q4f16.onnx" → "q4f16". */
export function dtypeOfFile(path: string): string | null {
  const m = /^onnx\/([\w.-]+?)\.onnx(_data(_\d+)?)?$/.exec(path);
  if (!m) return null;
  for (const [d, s] of SUFFIXES) if (m[1]!.endsWith(s)) return d;
  return 'fp32';
}

/** All dtype names used by a set of backend dtypes (strings or per-part maps). */
export function dtypeNames(dtypes: DType[]): Set<string> {
  const out = new Set<string>();
  for (const d of dtypes) for (const n of typeof d === 'string' ? [d] : Object.values(d)) out.add(n);
  return out;
}

/** Files to pin for a model, given the repo's file list. */
export function filesToPin(dtypes: DType[], repoFiles: string[]): string[] {
  const wanted = dtypeNames(dtypes);
  const out = new Set<string>();
  for (const f of repoFiles) {
    if (/^[\w.-]+\.json$/.test(f)) out.add(f);
    const d = dtypeOfFile(f);
    if (d && wanted.has(d)) out.add(f);
  }
  for (const d of wanted)
    if (![...out].some(f => dtypeOfFile(f) === d)) throw new Error(`model repo has no ONNX files for dtype "${d}"`);
  return [...out].sort();
}

export function manifestText(entries: Array<{ path: string; sha256: string }>): string {
  return [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map(e => `${e.sha256}  ${e.path}\n`).join('');
}

export async function sha256Hex(data: string | ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const buf = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
