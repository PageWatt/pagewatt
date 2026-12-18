// Encrypted jobs: privacy "encrypted", runtime "fhe" (SPEC.md §6.6).
// The single validator for encrypted jobs: @pagewatt/spec's validateJob delegates here (privacy "encrypted").

import { PARAMS, type ParamName } from './params.ts';
export type { ParamName } from './params.ts';

export const ENCRYPTED = 'encrypted' as const;

/** Approved FHE program: pinned files, sha256 checked by the runner before running (principle 3). */
export const FHE_RUNTIME = {
  name: 'fhe',
  version: '7.1.0',
  url: 'https://cdn.jsdelivr.net/npm/node-seal@7.1.0/dist/',
  files: {
    module: 'seal_throws.js',
    wasm: 'seal_throws.wasm',
    sha256: {
      'seal_throws.js': 'f074a221aff02d779a572624290b67b5ef7c1188914717221ada3dc5c2c4a855',
      'seal_throws.wasm': '6a727a57a86a75ad9e84d7800755ef7fb55056b517ac333666993d2d284c3071'
    } as Record<string, string>
  },
  /** Only these programs run. Each is a fixed sequence of SEAL calls in ckks.ts, not job-supplied code. */
  tasks: { 'linear-score': { input: 'ciphertext', output: 'ciphertext' } }
} as const;

/** The review record of the FHE runtime (kept apart so runner.js doesn't carry the text). */
export const FHE_REVIEW = {
  library: 'node-seal',
  sealVersion: '4.7.3',
  license: 'MIT (node-seal and Microsoft SEAL)',
  review:
    'Reviewed 18 Dec 2026 (prototype). Emscripten build of Microsoft SEAL 4.7.3 by node-seal 7.1.0, MIT. ' +
    'The module has no network or DOM access of its own; the runner loads it in the sandboxed worker after ' +
    'checking both sha256 values. Jobs cannot pass code: they pick the "linear-score" program and give ' +
    'numbers (weights, bias) and opaque ciphertexts. Not yet reviewed: reproducible build of the wasm from source.'
} as const;

export interface FheJob {
  spec: 'pagewatt/job@0.2';
  name: string;
  privacy: typeof ENCRYPTED;
  runtime: 'fhe';
  task: 'linear-score';
  fhe: {
    params: ParamName;
    block: number;
    /** sha256 of the evaluation key (stored by the platform, fetched by contributors through the queue). */
    eval_key_sha256: string;
    /** Model in clear: contributors can read it. Encrypt-the-model is not supported. */
    model: { weights: number[]; bias: number };
  };
  verification?: { duplicate_rate?: number };
}

const HEX64 = /^[0-9a-f]{64}$/;

export function validateFheJob(job: unknown): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  const j = job as Partial<FheJob> | null;
  if (!j || typeof j !== 'object') return { ok: false, errors: ['job: not an object'] };
  if (j.spec !== 'pagewatt/job@0.2') errors.push('spec: must be "pagewatt/job@0.2"');
  if (j.privacy !== ENCRYPTED) errors.push('privacy: must be "encrypted" for runtime fhe');
  if (j.runtime !== 'fhe') errors.push('runtime: must be "fhe"');
  if (j.task !== 'linear-score') errors.push('task: only "linear-score" is approved');
  const f = j.fhe;
  if (!f) errors.push('fhe: required');
  else {
    if (!(f.params in PARAMS)) errors.push(`fhe.params: one of ${Object.keys(PARAMS).join(', ')}`);
    if (!Number.isInteger(f.block) || f.block < 1 || f.block > 1024 || (f.block & (f.block - 1)) !== 0)
      errors.push('fhe.block: power of two, 1..1024');
    if (!HEX64.test(String(f.eval_key_sha256))) errors.push('fhe.eval_key_sha256: sha256 hex');
    const w = f.model?.weights;
    if (!Array.isArray(w) || w.length === 0 || w.length > f.block || !w.every(Number.isFinite))
      errors.push('fhe.model.weights: 1..block finite numbers');
    if (!Number.isFinite(f.model?.bias)) errors.push('fhe.model.bias: finite number');
  }
  return { ok: errors.length === 0, errors };
}

// ---- Units and pricing (SPEC.md §6.6) ----

/**
 * Encrypted work is metered in ciphertext-operations, converted to credits by measured time:
 * 1 credit = 1 s on the reference device. One "linear-score" task = one input ciphertext.
 * Market unit: 1,000 encrypted items scored.
 */
export const FHE_UNIT = { unit: 'encrypted item', marketUnit: 1000, marketUnitLabel: '1,000 encrypted items' } as const;

/** Measured seconds per ciphertext on the reference laptop, Node 24 (bench/FHE.md), by parameter set. */
export const FHE_SECONDS_PER_CIPHERTEXT: Record<ParamName, number> = { n8192: 0.019, n4096: 0.006 };

/**
 * Credits for one task. Compute is tiny; the real cost is bytes (≈240 KB per n8192 ciphertext round
 * trip) and the one-off evaluation key (0.6–3 MB). So each task is charged its compute time times
 * a bandwidth factor, floored at 0.1 credit, and the key download is charged once per contributor.
 */
export function fheTaskCredits(params: ParamName, ciphertexts: number): number {
  const BANDWIDTH_FACTOR = 5;
  return Math.max(0.1, ciphertexts * FHE_SECONDS_PER_CIPHERTEXT[params] * BANDWIDTH_FACTOR);
}
export const FHE_KEY_CREDITS = 1;
