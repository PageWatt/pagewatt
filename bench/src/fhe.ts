// Browser bench for the encrypted runtime (bench/FHE.md). Plays both roles in one page:
// customer (keys, encrypt, decrypt) and contributor (evaluate), timing each, on the public WDBC set.
import wdbc from '../../packages/fhe/test/data/wdbc.data?raw';
import {
  generateKeys, encryptRows, prepareEvaluation, evaluateLinear, decryptScores, blockFor, itemsPerCiphertext,
  parseWdbc, standardize, trainLogistic, plainScore, bytes, PARAMS, type ParamName
} from '@pagewatt/fhe';
import { loadFheRuntime } from '@pagewatt/fhe/browser';

const out = document.querySelector('#out')!;
const log = (s: string) => { out.textContent += s + '\n'; };

async function run() {
  const t0 = performance.now();
  const seal = await loadFheRuntime(); // pinned jsDelivr files, sha256-checked, as the runner does
  log(`runtime loaded + verified in ${(performance.now() - t0).toFixed(0)} ms`);
  const data = parseWdbc(wdbc);
  const trainRaw = data.x.slice(0, 400);
  const test = standardize(trainRaw, data.x.slice(400));
  const y = data.y.slice(400);
  const model = trainLogistic(standardize(trainRaw, trainRaw), data.y.slice(0, 400));
  const kb = (s: string) => (bytes(s).length / 1024).toFixed(0) + ' KB';
  for (const params of Object.keys(PARAMS) as ParamName[]) {
    const setup = { params, block: blockFor(30) };
    const keys = generateKeys(seal, setup);
    const cts = encryptRows(seal, keys, test);
    const ev = prepareEvaluation(seal, setup, keys.evalKey, model);
    const t = performance.now();
    const res = cts.map((c) => evaluateLinear(seal, ev, c));
    const ms = performance.now() - t;
    const s = decryptScores(seal, keys, res, test.length);
    const acc = s.filter((v, i) => (v > 0 ? 1 : 0) === y[i]).length / s.length;
    const err = Math.max(...s.map((v, i) => Math.abs(v - plainScore(model, test[i]!))));
    log(`${params}: ${itemsPerCiphertext(seal, setup)} items/ciphertext, eval ${(ms / cts.length).toFixed(1)} ms/ciphertext ` +
      `(${(ms / test.length).toFixed(3)} ms/item), eval key ${kb(keys.evalKey)}, in ${kb(cts[0]!)}, out ${kb(res[0]!)}, ` +
      `accuracy ${acc.toFixed(4)}, max score error ${err.toExponential(2)}`);
  }
}

const start = () => { run().then(() => log('done')).catch((e) => log('error: ' + String(e))); };
document.querySelector('#run')!.addEventListener('click', start);
if (new URLSearchParams(location.search).has('auto')) start();
