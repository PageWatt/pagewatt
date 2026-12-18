// Encrypted linear scoring with CKKS (Microsoft SEAL via node-seal, MIT).
//
// The customer holds the secret key. The contributor's browser receives:
//   - the evaluation key (Galois keys for a few fixed rotations), which cannot decrypt;
//   - ciphertexts packing up to `slots / block` items, each item a feature vector of length <= block;
//   - the model in plaintext (weights + bias): the contributor CAN read the model, not the data.
// It returns one ciphertext per input ciphertext. Slot i*block holds item i's score (w.x + b).
// The customer decrypts and applies the link function (sigmoid, argmax) on its side.
//
// Determinism: SEAL evaluation (multiply_plain, rescale, rotate, add) uses no randomness, so two
// honest contributors return byte-identical result ciphertexts for the same input. Duplicates
// are compared byte for byte (see verify.ts), no decryption needed.

import type { MainModule, SEALContext, Ciphertext, Plaintext, CKKSEncoder, Evaluator, GaloisKeys } from 'node-seal';

export type Seal = MainModule;

/** Parameter sets. Both are 128-bit secure per the HomomorphicEncryption.org standard (SEAL's tc128 check). */
export const PARAMS = {
  /** 4096 slots, 2^40 scale. Default: precise to ~1e-6 on scores. */
  n8192: { polyModulusDegree: 8192, bits: [60, 40, 60], scaleBits: 40 },
  /** 2048 slots, 2^25 scale. 4x smaller ciphertexts and keys, scores precise to ~1e-3. */
  n4096: { polyModulusDegree: 4096, bits: [35, 25, 35], scaleBits: 25 }
} as const;
export type ParamName = keyof typeof PARAMS;

export interface FheSetup {
  params: ParamName;
  /** Features per item, padded to a power of two (rotations sum inside a block). */
  block: number;
}

let sealPromise: Promise<Seal> | null = null;
/** Lazy-loads the SEAL WebAssembly module (1.4 MB wasm). Loaded once per worker. */
export function loadSeal(options?: { locateFile?: (path: string) => string }): Promise<Seal> {
  sealPromise ??= import('node-seal').then((m) => m.default(options ?? {}));
  return sealPromise;
}

export function blockFor(features: number): number {
  let b = 1;
  while (b < features) b *= 2;
  return b;
}

export function context(seal: Seal, name: ParamName): SEALContext {
  const p = PARAMS[name];
  const parms = new seal.EncryptionParameters(seal.SchemeType.ckks);
  parms.setPolyModulusDegree(p.polyModulusDegree);
  parms.setCoeffModulus(seal.CoeffModulus.Create(p.polyModulusDegree, Int32Array.from(p.bits)));
  const ctx = new seal.SEALContext(parms, true, seal.SecLevelType.tc128);
  if (!ctx.parametersSet()) throw new Error(`FHE parameters rejected: ${ctx.parameterErrorMessage()}`);
  return ctx;
}

export function rotationSteps(block: number): number[] {
  const steps: number[] = [];
  for (let s = 1; s < block; s *= 2) steps.push(s);
  return steps;
}

// Base64 that works in Node and in browsers/workers alike (no Buffer).
export function b64(u: Uint8Array): string {
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}
export function bytes(s: string): Uint8Array {
  const bin = atob(s);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

// ---- Customer side ----

export interface CustomerKeys {
  setup: FheSetup;
  /** Never leaves the customer. */
  secretKey: string;
  /** Sent with the job to contributors: lets them rotate, not decrypt. */
  evalKey: string;
}

export function generateKeys(seal: Seal, setup: FheSetup): CustomerKeys {
  const ctx = context(seal, setup.params);
  const keygen = new seal.KeyGenerator(ctx);
  const sk = keygen.secretKey();
  // Seeded (serializable) Galois keys: half the bytes on the wire.
  const gk = keygen.createGaloisKeysSerializableWithSteps(Int32Array.from(rotationSteps(setup.block)));
  return {
    setup,
    secretKey: b64(sk.saveToArray(seal.ComprModeType.zstd) as Uint8Array),
    evalKey: b64(gk.saveToArray(seal.ComprModeType.zstd) as Uint8Array)
  };
}

function loadSecret(seal: Seal, ctx: SEALContext, keys: CustomerKeys) {
  const sk = new seal.SecretKey();
  sk.loadFromArray(ctx, bytes(keys.secretKey));
  return sk;
}

export function itemsPerCiphertext(seal: Seal, setup: FheSetup): number {
  return PARAMS[setup.params].polyModulusDegree / 2 / setup.block;
}

/** Encrypts rows (feature vectors) into as few ciphertexts as fit. Symmetric + seeded: ~half size. */
export function encryptRows(seal: Seal, keys: CustomerKeys, rows: number[][]): string[] {
  const { setup } = keys;
  const ctx = context(seal, setup.params);
  const sk = loadSecret(seal, ctx, keys);
  const pk = new seal.KeyGenerator(ctx, sk).createPublicKey();
  const enc = new seal.Encryptor(ctx, pk, sk);
  const encoder = new seal.CKKSEncoder(ctx);
  const per = itemsPerCiphertext(seal, setup);
  const scale = 2 ** PARAMS[setup.params].scaleBits;
  const out: string[] = [];
  for (let i = 0; i < rows.length; i += per) {
    const slots = new Float64Array(encoder.slotCount());
    rows.slice(i, i + per).forEach((r, k) => {
      if (r.length > setup.block) throw new Error(`Row has ${r.length} features, block is ${setup.block}.`);
      slots.set(r, k * setup.block);
    });
    const pt = new seal.Plaintext();
    encoder.encode(slots, scale, pt);
    out.push(b64(enc.encryptSymmetricSerializable(pt).saveToArray(seal.ComprModeType.zstd) as Uint8Array));
  }
  return out;
}

/** Decrypts result ciphertexts back to one score per row. */
export function decryptScores(seal: Seal, keys: CustomerKeys, results: string[], count: number): number[] {
  const ctx = context(seal, keys.setup.params);
  const dec = new seal.Decryptor(ctx, loadSecret(seal, ctx, keys));
  const encoder = new seal.CKKSEncoder(ctx);
  const per = itemsPerCiphertext(seal, keys.setup);
  const scores: number[] = [];
  for (const r of results) {
    const ct = new seal.Ciphertext();
    ct.loadFromArray(ctx, bytes(r));
    const pt = new seal.Plaintext();
    dec.decrypt(ct, pt);
    const slots = encoder.decodeFloat64(pt) as Float64Array;
    for (let k = 0; k < per && scores.length < count; k++) scores.push(slots[k * keys.setup.block]!);
  }
  return scores;
}

// ---- Contributor side ----

export interface LinearModel {
  weights: number[];
  bias: number;
}

/** A contributor's prepared state for one job: parsed keys and encoded model, reused across tasks. */
export interface Evaluation {
  ctx: SEALContext;
  evaluator: Evaluator;
  encoder: CKKSEncoder;
  galois: GaloisKeys;
  weights: Plaintext;
  setup: FheSetup;
  model: LinearModel;
}

export function prepareEvaluation(seal: Seal, setup: FheSetup, evalKey: string, model: LinearModel): Evaluation {
  if (model.weights.length > setup.block) throw new Error('Model has more weights than the block size.');
  const ctx = context(seal, setup.params);
  const galois = new seal.GaloisKeys();
  galois.loadFromArray(ctx, bytes(evalKey));
  const encoder = new seal.CKKSEncoder(ctx);
  const slots = new Float64Array(encoder.slotCount());
  for (let k = 0; k < slots.length / setup.block; k++) slots.set(model.weights, k * setup.block);
  const weights = new seal.Plaintext();
  encoder.encode(slots, 2 ** PARAMS[setup.params].scaleBits, weights);
  return { ctx, evaluator: new seal.Evaluator(ctx), encoder, galois, weights, setup, model };
}

/** Scores one encrypted batch: x*w, rescale, rotate-and-sum inside each block, add bias. */
export function evaluateLinear(seal: Seal, ev: Evaluation, input: string): string {
  const ct: Ciphertext = new seal.Ciphertext();
  ct.loadFromArray(ev.ctx, bytes(input));
  ev.evaluator.multiplyPlainInplace(ct, ev.weights);
  ev.evaluator.rescaleToNextInplace(ct);
  for (const s of rotationSteps(ev.setup.block)) {
    const rot = new seal.Ciphertext();
    ev.evaluator.rotateVector(ct, s, ev.galois, rot);
    ev.evaluator.addInplace(ct, rot);
    rot.delete();
  }
  const bias = new seal.Plaintext();
  ev.encoder.encode(new Float64Array(ev.encoder.slotCount()).fill(ev.model.bias), ct.scale(), bias);
  ev.evaluator.plainModSwitchToInplace(bias, ct.parmsId());
  ev.evaluator.addPlainInplace(ct, bias);
  const out = b64(ct.saveToArray(seal.ComprModeType.zstd) as Uint8Array);
  ct.delete();
  bias.delete();
  return out;
}

export const sigmoid = (z: number): number => 1 / (1 + Math.exp(-z));
