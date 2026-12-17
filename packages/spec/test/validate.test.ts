import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isPublicUrl, validateJob } from '../src/index.ts';
import { filesToPin, manifestText, onnxFiles, sha256Hex } from '../src/pin.ts';

const dir = join(import.meta.dirname, '..', 'examples');
const examples = readdirSync(dir).filter(f => f.endsWith('.job.json'))
  .map(f => [f, JSON.parse(readFileSync(join(dir, f), 'utf8'))] as const);
const embed = () => structuredClone(examples.find(([f]) => f.startsWith('embed'))![1]);

describe('example job specs', () => {
  it('there are examples for every recipe', () => {
    const recipes = new Set(examples.map(([, j]) => j.recipe));
    expect([...recipes].sort()).toEqual(['embed', 'transcribe', 'translate']);
  });
  for (const [file, job] of examples) {
    it(`${file} is valid and pinned`, () => {
      expect(validateJob(job).errors).toEqual([]);
    });
  }
});

describe('validateJob rejects', () => {
  const bad = (mutate: (j: any) => void, match: RegExp) => {
    const j = embed(); mutate(j);
    const r = validateJob(j);
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(match);
  };
  it('non-objects', () => expect(validateJob(null).ok).toBe(false));
  it('a runtime that is not approved', () => bad(j => { j.runtime = 'my-own-js@1'; }, /runtime/));
  it('arbitrary code fields', () => bad(j => { j.code = 'fetch("https://evil")'; }, /unknown field "code"/));
  it('an unpinned model', () => bad(j => { j.model.sha256 = ''; }, /model.sha256/));
  it('a missing revision', () => bad(j => { j.model.revision = 'main'; }, /model.revision/));
  it('an unknown dtype', () => bad(j => { j.model.dtype.webgpu = 'fp8'; }, /dtype/));
  it('private sources', () => bad(j => { j.source.url = 'http://localhost:8080/sitemap.xml'; }, /source.url/));
  it('URLs with credentials', () => bad(j => { j.source.url = 'https://user:pw@example.org/sitemap.xml'; }, /source.url/));
  it('an output that does not match the recipe', () => bad(j => { j.output = { type: 'transcript' }; }, /output.type/));
  it('non-public visibility', () => bad(j => { j.visibility = 'private'; }, /visibility/));
  it('nested params (could smuggle code or config)', () => bad(j => { j.params.hook = { run: 'x' }; }, /params.hook/));
  it('rates outside 0..1', () => bad(j => { j.verification.duplicate_rate = 2; }, /duplicate_rate/));
});

describe('isPublicUrl', () => {
  it.each([
    ['https://example.org/a', true],
    ['http://en.wikipedia.org/wiki/X', true],
    ['ftp://example.org/', false],
    ['https://192.168.1.4/x', false],
    ['https://10.0.0.1/x', false],
    ['https://intranet/x', false],
    ['https://printer.local/x', false],
    ['not a url', false]
  ])('%s → %s', (u, ok) => expect(isPublicUrl(u)).toBe(ok));
});

describe('model pinning', () => {
  it('maps dtypes to transformers.js file names', () => {
    expect(onnxFiles('embed', 'q8')).toEqual(['onnx/model_quantized.onnx']);
    expect(onnxFiles('transcribe', { encoder_model: 'fp32', decoder_model_merged: 'q4' }))
      .toEqual(['onnx/encoder_model.onnx', 'onnx/decoder_model_merged_q4.onnx']);
    expect(() => onnxFiles('translate', { encoder_model: 'fp32' })).toThrow(/decoder_model_merged/);
  });
  it('picks configs, every backend graph and external data files', () => {
    const repo = ['config.json', 'README.md', 'tokenizer.json', 'onnx/model.onnx', 'onnx/model.onnx_data', 'onnx/model_quantized.onnx', 'onnx/model_fp16.onnx'];
    expect(filesToPin('embed', ['fp32', 'q8'], repo))
      .toEqual(['config.json', 'onnx/model.onnx', 'onnx/model.onnx_data', 'onnx/model_quantized.onnx', 'tokenizer.json']);
    expect(() => filesToPin('embed', ['q4'], repo)).toThrow(/no onnx\/model_q4.onnx/);
  });
  it('builds a sorted sha256sum-style manifest and hashes it', async () => {
    const m = manifestText([{ path: 'b', sha256: '2'.repeat(64) }, { path: 'a', sha256: '1'.repeat(64) }]);
    expect(m).toBe(`${'1'.repeat(64)}  a\n${'2'.repeat(64)}  b\n`);
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});
