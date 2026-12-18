// Encrypted jobs (privacy "encrypted", runtime "fhe", SPEC §6.6) on the shared queue.
// The shape and its checks live in @pagewatt/fhe (validateFheJob, the single validator). This file
// only fills in the common job fields the queue, the lease filter and the market already use, so an
// encrypted job travels like any other job: the "model" is the evaluation key plus the pinned SEAL files.

import { FHE_RUNTIME, type FheJob } from '@pagewatt/fhe/job';
import type { JobSpec } from './index.ts';

/** SEAL module + wasm, about 1.5 MB, downloaded once per browser (verified, cached). */
export const FHE_RUNTIME_BYTES = 1_500_000;

/** An encrypted job's spec, with the common fields filled in (no model files: nothing but SEAL runs). */
export function fheSpec(job: FheJob & { eval_key_bytes?: number; priority?: JobSpec['priority'] }): JobSpec {
  return {
    ...job,
    model: {
      source: 'fhe', id: `fhe/linear-score/${job.fhe.eval_key_sha256.slice(0, 16)}`, revision: FHE_RUNTIME.version,
      files: {}, sha256: job.fhe.eval_key_sha256,
      dtype: { wasm: 'fp32' }, bytes: { wasm: FHE_RUNTIME_BYTES + (job.eval_key_bytes ?? 3_200_000) }
    },
    source: { type: 'upload', object: 'encrypted-inputs' },
    output: { kind: 'text', max_bytes: 512 * 1024 },
    verification: { duplicate_rate: job.verification?.duplicate_rate ?? 0.05, known_answer_rate: 0 },
    modes: ['own'],
    visibility: 'encrypted'
  } as unknown as JobSpec;
}
