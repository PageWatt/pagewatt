import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkModelHash, estimateSpeed, fitsDevice, ggufQuant, licenseClass, licenseOf, modelReach, modelVariants, referenceSpeed,
  repoProblem, resolveModel, setEstimatedSpeeds, sha256Hex, taskPrice, validateJob, verifyPinnedModel,
  type HfModelInfo, type HfPathInfo, type JobSpec
} from '../src/index.ts';

const REV = 'a'.repeat(40);
const sha = (c: string) => c.repeat(64);
/** The default prompt job without its model ladder (a base for other models). */
const base = (): JobSpec => {
  const j = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'examples', 'generate-qwen2.5-0.5b.job.json'), 'utf8')) as JobSpec;
  delete j.alternates; delete j.verification.main_weight;
  return j;
};

/** A fake Hugging Face API: model info, tree, and small file downloads. */
function fakeHf(info: HfModelInfo, tree: HfPathInfo[], small: Record<string, string> = {}) {
  const calls: string[] = [];
  const f = async (url: string) => {
    calls.push(url);
    if (url.includes('/api/models/') && url.includes('/revision/')) return Response.json({ sha: REV, ...info });
    if (url.includes('/api/models/') && url.includes('/tree/')) return Response.json(tree);
    const m = /\/resolve\/[0-9a-f]{40}\/(.+)$/.exec(url);
    if (m && small[m[1]!] !== undefined) return new Response(small[m[1]!]);
    return new Response('no', { status: 404 });
  };
  return { f, calls };
}

const onnxTree: HfPathInfo[] = [
  { type: 'file', path: 'config.json', size: 20 },
  { type: 'file', path: 'tokenizer.json', size: 30 },
  { type: 'file', path: 'onnx/model.onnx', size: 400e6, lfs: { oid: sha('1'), size: 400e6 } },
  { type: 'file', path: 'onnx/model_q4.onnx', size: 120e6, lfs: { oid: sha('2'), size: 120e6 } },
  { type: 'file', path: 'onnx/model_q4f16.onnx', size: 100e6, lfs: { oid: sha('3'), size: 100e6 } }
];
const onnxInfo: HfModelInfo = { id: 'someone/tiny-embed', library_name: 'transformers.js', pipeline_tag: 'feature-extraction', tags: ['license:apache-2.0'] };

describe('Hugging Face pinning', () => {
  it('resolves an ONNX model: exact commit, LFS sha256, small files hashed, sizes per backend', async () => {
    const { f } = fakeHf(onnxInfo, onnxTree, { 'config.json': '{"a":1}', 'tokenizer.json': '{"t":2}' });
    const r = await resolveModel('someone/tiny-embed', { variant: 'q4' }, f);
    expect(r.runtime).toBe('transformers.js@3');
    expect(r.task).toBe('feature-extraction');
    expect(r.model.revision).toBe(REV);
    expect(r.model.files).toEqual({ 'config.json': await sha256Hex('{"a":1}'), 'onnx/model_q4.onnx': sha('2'), 'tokenizer.json': await sha256Hex('{"t":2}') });
    expect(r.model.bytes).toEqual({ webgpu: 120e6 + 50, wasm: 120e6 + 50 });
    const job = { ...base(), runtime: r.runtime, task: r.task, preset: undefined, model: r.model, output: { kind: 'embedding' as const }, params: {} };
    delete (job as Partial<JobSpec>).preset;
    expect(validateJob(job).errors).toEqual([]);
    expect(await checkModelHash(job)).toBe(true);
  });

  it('lists GGUF quantizations for wllama, split files grouped', () => {
    const tree: HfPathInfo[] = [
      { type: 'file', path: 'qwen-7b-q4_k_m.gguf', size: 4.7e9, lfs: { oid: sha('4'), size: 4.7e9 } },
      { type: 'file', path: 'qwen-0.5b-Q8_0.gguf', size: 530e6, lfs: { oid: sha('5'), size: 530e6 } },
      { type: 'file', path: 'big-f16-00001-of-00002.gguf', size: 4e9, lfs: { oid: sha('6'), size: 4e9 } },
      { type: 'file', path: 'big-f16-00002-of-00002.gguf', size: 4e9, lfs: { oid: sha('7'), size: 4e9 } },
      { type: 'file', path: 'mmproj-f16.gguf', size: 1e8, lfs: { oid: sha('8'), size: 1e8 } }
    ];
    const v = modelVariants({ id: 'x/y-GGUF', tags: ['gguf'] }, tree);
    expect(v.map(x => [x.runtime, x.dtype.wasm, x.reach])).toEqual([
      ['wllama@4', 'Q4_K_M', 'large'], ['wllama@4', 'Q8_0', 'bigger-budget'], ['wllama@4', 'F16', 'too-big']
    ]);
    expect(v[2]!.files).toHaveLength(2);
    expect(v[2]!.problems.join()).toMatch(/5 GB/);
    expect(v[0]!.devices).toBe('GPU or CPU');
    expect(ggufQuant('model.IQ4_XS.gguf')).toBe('IQ4_XS');
  });

  it('pins a GGUF job that validates (wllama, no downloads needed)', async () => {
    const tree: HfPathInfo[] = [{ type: 'file', path: 'm-Q4_K_M.gguf', size: 300e6, lfs: { oid: sha('9'), size: 300e6 } }];
    const { f, calls } = fakeHf({ id: 'x/m-GGUF', tags: ['gguf', 'license:mit'] }, tree);
    const r = await resolveModel('x/m-GGUF', {}, f);
    expect(calls).toHaveLength(2);
    expect(r.runtime).toBe('wllama@4');
    const job = { ...base(), runtime: r.runtime, model: r.model };
    expect(validateJob(job).errors).toEqual([]);
  });

  it('MLC repos need a reviewed model library', () => {
    const tree: HfPathInfo[] = [{ type: 'file', path: 'mlc-chat-config.json', size: 10 }, { type: 'file', path: 'params_shard_0.bin', size: 30e6, lfs: { oid: sha('a'), size: 30e6 } }];
    const ok = modelVariants({ id: 'mlc-ai/Qwen2.5-0.5B-Instruct-q4f16_1-MLC', library_name: 'mlc-llm' }, tree);
    expect(ok[0]!.runtime).toBe('webllm@0.2');
    expect(ok[0]!.dtype).toEqual({ webgpu: 'q4f16_1' });
    expect(ok[0]!.problems).toEqual([]);
    const no = modelVariants({ id: 'someone/Custom-q4f16_1-MLC', library_name: 'mlc-llm' }, tree);
    expect(no[0]!.problems[0]).toMatch(/reviewed MLC model library/);
  });

  it('refuses repos that need their own code, gated and private repos', async () => {
    expect(repoProblem({ id: 'a/b', tags: ['custom_code'] })).toMatch(/trust_remote_code/);
    expect(repoProblem({ id: 'a/b', config: { auto_map: { AutoModel: 'modeling_x.Model' } } })).toMatch(/trust_remote_code/);
    expect(repoProblem({ id: 'a/b', gated: 'manual' })).toMatch(/gated/);
    expect(repoProblem({ id: 'a/b', private: true })).toMatch(/private/);
    const { f } = fakeHf({ ...onnxInfo, tags: ['custom_code'] }, onnxTree);
    await expect(resolveModel('someone/tiny-embed', {}, f)).rejects.toThrow(/trust_remote_code/);
  });

  it('verifies a pinned model against Hugging Face, and catches a changed hash', async () => {
    const { f } = fakeHf(onnxInfo, onnxTree, { 'config.json': '{"a":1}', 'tokenizer.json': '{"t":2}' });
    const r = await resolveModel('someone/tiny-embed', { variant: 'q4' }, f);
    expect((await verifyPinnedModel(r.model, f)).problems).toEqual([]);
    const bad = { ...r.model, files: { ...r.model.files, 'onnx/model_q4.onnx': sha('f') } };
    expect((await verifyPinnedModel(bad, f)).problems.join()).toMatch(/does not match/);
  });
});

describe('licenses', () => {
  it('classifies common licenses', () => {
    expect(licenseClass('apache-2.0')).toBe('open');
    expect(licenseClass('mit')).toBe('open');
    expect(licenseClass('cc-by-nc-4.0')).toBe('non-commercial');
    expect(licenseClass('cc-by-nc-sa-4.0')).toBe('non-commercial');
    expect(licenseClass('llama3.2')).toBe('conditions');
    expect(licenseClass('gemma')).toBe('conditions');
    expect(licenseClass('unknown')).toBe('unknown');
    expect(licenseOf({ cardData: { license: 'MIT' } })).toBe('mit');
    expect(licenseOf({ tags: ['license:cc-by-nc-4.0'] })).toBe('cc-by-nc-4.0');
  });
});

describe('size routing', () => {
  it('sorts models by who can run them', () => {
    expect(modelReach(250)).toBe('any');
    expect(modelReach(500)).toBe('bigger-budget');
    expect(modelReach(4700)).toBe('large');
    expect(modelReach(8000)).toBe('too-big');
  });
  it('large models go only to devices that opted in, with memory', () => {
    const j = { model: { id: 'x/y', dtype: { webgpu: 'Q4_K_M', wasm: 'Q4_K_M' }, bytes: { webgpu: 4.7e9, wasm: 4.7e9 } } } as unknown as JobSpec;
    expect(fitsDevice(j, 'webgpu', { memoryGB: 8 }).reason).toMatch(/opted in/);
    expect(fitsDevice(j, 'webgpu', { memoryGB: 8, largeModels: true }).ok).toBe(true);
    expect(fitsDevice(j, 'webgpu', { memoryGB: 4, largeModels: true }).ok).toBe(false);
    expect(fitsDevice(j, 'wasm', { memoryGB: 8, largeModels: true }).ok).toBe(false); // over 4 GB without threads
    expect(fitsDevice(j, 'wasm', { memoryGB: 8, largeModels: true, crossOriginIsolated: true }).ok).toBe(true);
    expect(fitsDevice(j, 'webgpu', { memoryGB: 8, largeModels: true, gpuMaxBufferMB: 256 }).ok).toBe(false);
  });
  it('MLC f16 quantizations need shader-f16', () => {
    const j = { model: { id: 'x/y', dtype: { webgpu: 'q4f16_1' }, bytes: { webgpu: 2e8 } } } as unknown as JobSpec;
    expect(fitsDevice(j, 'webgpu', { memoryGB: 8 }).ok).toBe(false);
    expect(fitsDevice(j, 'webgpu', { memoryGB: 8, shaderF16: true }).ok).toBe(true);
  });
});

describe('estimated speeds', () => {
  it('needs enough tasks, normalizes by device ratio, and prices market work as "estimated"', () => {
    expect(estimateSpeed('x', 'character', [{ units: 1000, seconds: 1, tasks: 5 }])).toBeNull();
    const e = estimateSpeed('x', 'character', [{ units: 10_000, seconds: 5, tasks: 10, ratio: 2 }, { units: 10_000, seconds: 10, tasks: 10 }])!;
    expect(e.perSecond).toBe(1000); // 20,000 units ÷ (5×2 + 10) reference seconds
    expect(e.estimated).toBe(true);
    const job = { ...base(), model: { ...base().model, sha256: sha('e') } };
    expect(taskPrice(job, 'hello')).toBeNull();
    setEstimatedSpeeds({ [sha('e')]: e });
    expect(referenceSpeed(job)?.estimated).toBe(true);
    expect(taskPrice(job, 'hello')).toBeGreaterThan(0);
    setEstimatedSpeeds({});
  });
});
