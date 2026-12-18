// CKKS parameter sets (no SEAL import: the job spec validator and the worker can use this file alone).

/** Parameter sets. Both are 128-bit secure per the HomomorphicEncryption.org standard (SEAL's tc128 check). */
export const PARAMS = {
  /** 4096 slots, 2^40 scale. Default: precise to ~1e-6 on scores. */
  n8192: { polyModulusDegree: 8192, bits: [60, 40, 60], scaleBits: 40 },
  /** 2048 slots, 2^25 scale. 4x smaller ciphertexts and keys, scores precise to ~1e-3. */
  n4096: { polyModulusDegree: 4096, bits: [35, 25, 35], scaleBits: 25 }
} as const;
export type ParamName = keyof typeof PARAMS;
