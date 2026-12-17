// Model pinning: which files a job's runtime loads, and the manifest hash stored in model.sha256.
//
// manifest = one line per file, "<sha256>  <path>\n", sorted by path (same format as `sha256sum`).
// model.sha256 = sha256(manifest). The runner recomputes it from the files it actually downloaded.

import type { DType, RecipeName } from './index.ts';

/** transformers.js file-name suffix per dtype. */
export const DTYPE_SUFFIX: Record<string, string> = {
  fp32: '', fp16: '_fp16', q8: '_quantized', int8: '_int8', uint8: '_uint8', q4: '_q4', q4f16: '_q4f16', bnb4: '_bnb4'
};

/** ONNX graphs loaded per recipe (encoder-decoder models use the merged decoder). */
export const MODEL_PARTS: Record<RecipeName, string[]> = {
  embed: ['model'],
  translate: ['encoder_model', 'decoder_model_merged'],
  transcribe: ['encoder_model', 'decoder_model_merged']
};

/** Small config files the runtime reads when present. */
export const CONFIG_FILES = [
  'config.json', 'generation_config.json', 'tokenizer.json', 'tokenizer_config.json',
  'preprocessor_config.json', 'processor_config.json'
];

/** ONNX paths for one backend's dtype. Files ending in .onnx_data are added by the caller if the repo has them. */
export function onnxFiles(recipe: RecipeName, dtype: DType): string[] {
  return MODEL_PARTS[recipe].map(part => {
    const d = typeof dtype === 'string' ? dtype : dtype[part];
    if (d === undefined) throw new Error(`dtype missing for model part "${part}"`);
    const suffix = DTYPE_SUFFIX[d];
    if (suffix === undefined) throw new Error(`unknown dtype "${d}"`);
    return `onnx/${part}${suffix}.onnx`;
  });
}

/** Every file a job may load across all its backends, given the repo's file list. */
export function filesToPin(recipe: RecipeName, dtypes: DType[], repoFiles: string[]): string[] {
  const have = new Set(repoFiles);
  const out = new Set<string>();
  for (const f of CONFIG_FILES) if (have.has(f)) out.add(f);
  for (const d of dtypes) {
    for (const f of onnxFiles(recipe, d)) {
      if (!have.has(f)) throw new Error(`model repo has no ${f}`);
      out.add(f);
      for (const r of repoFiles) if (r.startsWith(f + '_data')) out.add(r);
    }
  }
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
