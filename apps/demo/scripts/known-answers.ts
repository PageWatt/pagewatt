// Computes known answers for the demo job with a trusted local run of the job's own pinned model:
// full precision (what GPUs run) and 8-bit (what CPUs run). Output: source/known-answers.json.
// The inputs are ordinary passages of the site, so a contributor cannot tell them from real work.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from '@huggingface/transformers';
import { passages, readFables } from './fables.ts';

const here = import.meta.dirname;
const spec = JSON.parse(readFileSync(join(here, '..', '..', '..', 'packages', 'spec', 'examples', 'embed-minilm.job.json'), 'utf8'));
const all = readFables().flatMap(passages);
const picked = all.filter((_, i) => i % 42 === 7).map(p => p.text); // 8 passages spread over the book

const run = async (dtype: 'fp32' | 'q8') => {
  const p = await pipeline('feature-extraction', spec.model.id, { dtype, revision: spec.model.revision, device: 'cpu' });
  const t = await p(picked, { pooling: 'mean', normalize: true });
  return (t.tolist() as number[][]).map(v => v.map(x => Math.round(x * 1e6) / 1e6));
};
const [webgpu, wasm] = [await run(spec.model.dtype.webgpu), await run(spec.model.dtype.wasm)];
const out = picked.map((input, i) => ({ input, expected: { webgpu: webgpu[i], wasm: wasm[i] } }));
writeFileSync(join(here, '..', 'source', 'known-answers.json'), JSON.stringify({ model: spec.model.sha256, answers: out }) + '\n');
console.log(`${out.length} known answers for model ${spec.model.sha256.slice(0, 12)}…`);
