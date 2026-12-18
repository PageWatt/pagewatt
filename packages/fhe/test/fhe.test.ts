import { describe, it, expect } from 'vitest';
import { readFileSync, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  loadSeal, generateKeys, encryptRows, prepareEvaluation, evaluateLinear, decryptScores, blockFor,
  parseWdbc, standardize, trainLogistic, plainScore, validateFheJob, sameResult, sha256B64, FHE_RUNTIME, bytes
} from '../src/index.ts';

const data = parseWdbc(readFileSync(new URL('./data/wdbc.data', import.meta.url), 'utf8'));
const trainRaw = data.x.slice(0, 400);
const test = standardize(trainRaw, data.x.slice(400));
const model = trainLogistic(standardize(trainRaw, trainRaw), data.y.slice(0, 400), 200);

describe('fhe runtime (CKKS, node-seal)', () => {
  it('scores encrypted rows like the plaintext model, deterministically', async () => {
    const seal = await loadSeal();
    for (const params of ['n8192', 'n4096'] as const) {
      const keys = generateKeys(seal, { params, block: blockFor(30) });
      const cts = encryptRows(seal, keys, test);
      const ev = prepareEvaluation(seal, keys.setup, keys.evalKey, model);
      const a = cts.map((c) => evaluateLinear(seal, ev, c));
      const b = cts.map((c) => evaluateLinear(seal, prepareEvaluation(seal, keys.setup, keys.evalKey, model), c));
      expect(a.every((x, i) => sameResult(x, b[i]!))).toBe(true);
      const scores = decryptScores(seal, keys, a, test.length);
      const tol = params === 'n8192' ? 1e-4 : 0.1;
      scores.forEach((s, i) => expect(Math.abs(s - plainScore(model, test[i]!))).toBeLessThan(tol));
      // the contributor's inputs never contain the secret key
      expect(cts.join('')).not.toContain(keys.secretKey.slice(0, 64));
    }
  }, 60_000);

  it('a tampered result is caught by the duplicate check', async () => {
    const seal = await loadSeal();
    const keys = generateKeys(seal, { params: 'n4096', block: 32 });
    const [ct] = encryptRows(seal, keys, test.slice(0, 4));
    const honest = evaluateLinear(seal, prepareEvaluation(seal, keys.setup, keys.evalKey, model), ct!);
    const cheat = evaluateLinear(seal, prepareEvaluation(seal, keys.setup, keys.evalKey, { ...model, bias: 0 }), ct!);
    expect(sameResult(honest, cheat)).toBe(false);
  }, 60_000);

  it('validates encrypted job specs', async () => {
    const job = {
      spec: 'pagewatt/job@0.2', name: 'x', privacy: 'encrypted', runtime: 'fhe', task: 'linear-score',
      fhe: { params: 'n8192', block: 32, eval_key_sha256: await sha256B64(btoa('k')), model }
    };
    expect(validateFheJob(job)).toEqual({ ok: true, errors: [] });
    expect(validateFheJob({ ...job, privacy: 'public' }).ok).toBe(false);
    expect(validateFheJob({ ...job, task: 'eval-js' }).ok).toBe(false);
    expect(validateFheJob({ ...job, fhe: { ...job.fhe, block: 30 } }).ok).toBe(false);
    expect(bytes(btoa('k'))).toEqual(new Uint8Array([107]));
  });

  it('registry hashes match the installed wasm program', async () => {
    const dist = dirname(fileURLToPath(import.meta.resolve('node-seal')));
    for (const [name, sha] of Object.entries(FHE_RUNTIME.files.sha256)) {
      const h = createHash('sha256');
      for await (const chunk of createReadStream(join(dist, name))) h.update(chunk as Buffer);
      expect(h.digest('hex')).toBe(sha);
    }
  });
});
