// Node bench for the encrypted runtime: `node packages/fhe/bench.ts`.
// Customer: train, keygen, encrypt. Contributor: evaluate. Customer: decrypt, compare with plaintext.
import { readFileSync } from 'node:fs';
import {
  loadSeal, generateKeys, encryptRows, prepareEvaluation, evaluateLinear, decryptScores, blockFor,
  itemsPerCiphertext, parseWdbc, standardize, trainLogistic, plainScore, bytes, PARAMS, type ParamName
} from './src/index.ts';

const data = parseWdbc(readFileSync(new URL('./test/data/wdbc.data', import.meta.url), 'utf8'));
const split = 400;
const trainRaw = data.x.slice(0, split);
const train = standardize(trainRaw, trainRaw);
const test = standardize(trainRaw, data.x.slice(split));
const testY = data.y.slice(split);
const model = trainLogistic(train, data.y.slice(0, split));
const seal = await loadSeal();
const kb = (s: string) => (bytes(s).length / 1024).toFixed(0) + ' KB';
const time = <T>(f: () => T): [T, number] => { const t = performance.now(); const r = f(); return [r, performance.now() - t]; };

for (const params of Object.keys(PARAMS) as ParamName[]) {
  const setup = { params, block: blockFor(30) };
  const [keys, tKey] = time(() => generateKeys(seal, setup));
  const [cts, tEnc] = time(() => encryptRows(seal, keys, test));
  const ev = prepareEvaluation(seal, setup, keys.evalKey, model);
  const [out, tEval] = time(() => cts.map((c) => evaluateLinear(seal, ev, c)));
  const again = cts.map((c) => evaluateLinear(seal, prepareEvaluation(seal, setup, keys.evalKey, model), c));
  const [scores, tDec] = time(() => decryptScores(seal, keys, out, test.length));
  const plain = test.map((r) => plainScore(model, r));
  const maxErr = Math.max(...scores.map((s, i) => Math.abs(s - plain[i]!)));
  const acc = (s: number[]) => s.filter((v, i) => (v > 0 ? 1 : 0) === testY[i]).length / s.length;
  const agree = scores.filter((s, i) => (s > 0) === (plain[i]! > 0)).length;
  console.log(JSON.stringify({
    params, items: test.length, itemsPerCiphertext: itemsPerCiphertext(seal, setup), ciphertexts: cts.length,
    evalKey: kb(keys.evalKey), secretKey: kb(keys.secretKey), inputCt: kb(cts[0]!), outputCt: kb(out[0]!),
    keygenMs: tKey.toFixed(0), encryptMsPerCt: (tEnc / cts.length).toFixed(1),
    evalMsPerCt: (tEval / cts.length).toFixed(1), evalMsPerItem: (tEval / test.length).toFixed(3),
    decryptMsPerCt: (tDec / out.length).toFixed(1), maxScoreError: maxErr.toExponential(2),
    decisionsAgree: `${agree}/${test.length}`, accPlain: acc(plain).toFixed(4), accEncrypted: acc(scores).toFixed(4),
    deterministic: again.every((a, i) => a === out[i])
  }, null, 1));
}

// Embedding-sized items (384 dims, e.g. all-MiniLM-L6-v2), one linear head; random data, timing and size only.
{
  const setup = { params: 'n8192' as const, block: blockFor(384) };
  const rows = Array.from({ length: 64 }, () => Array.from({ length: 384 }, () => Math.random() - 0.5));
  const head = { weights: Array.from({ length: 384 }, () => Math.random() - 0.5), bias: 0.1 };
  const keys = generateKeys(seal, setup);
  const cts = encryptRows(seal, keys, rows);
  const ev = prepareEvaluation(seal, setup, keys.evalKey, head);
  const [out, t] = time(() => cts.map((c) => evaluateLinear(seal, ev, c)));
  const s = decryptScores(seal, keys, out, rows.length);
  const err = Math.max(...s.map((v, i) => Math.abs(v - plainScore(head, rows[i]!))));
  console.log(JSON.stringify({ embedding384: true, itemsPerCiphertext: itemsPerCiphertext(seal, setup), evalKey: kb(keys.evalKey),
    inputCt: kb(cts[0]!), outputCt: kb(out[0]!), evalMsPerCt: (t / cts.length).toFixed(1), maxScoreError: err.toExponential(2) }));
}
