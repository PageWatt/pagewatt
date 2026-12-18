import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PRESETS, RUNTIMES, checkModelHash, isPublicUrl, taskInfo, validateJob, workUnit, type JobSpec } from '../src/index.ts';
import { dtypeOfFile, filesToPin, manifestText, sha256Hex } from '../src/pin.ts';

const dir = join(import.meta.dirname, '..', 'examples');
const examples = readdirSync(dir).filter(f => f.endsWith('.job.json'))
  .map(f => [f, JSON.parse(readFileSync(join(dir, f), 'utf8')) as JobSpec] as const);
const named = (n: string) => structuredClone(examples.find(([f]) => f.startsWith(n))![1]) as any;

describe('example job specs', () => {
  it('cover every preset and several plain tasks', () => {
    const presets = new Set(examples.map(([, j]) => j.preset).filter(Boolean));
    expect([...presets].sort()).toEqual(Object.keys(PRESETS).sort());
    expect(examples.filter(([, j]) => !j.preset).length).toBeGreaterThanOrEqual(3);
    expect(new Set(examples.map(([, j]) => taskInfo(j).input))).toEqual(new Set(['text', 'audio', 'image']));
  });
  for (const [file, job] of examples) {
    it(`${file} is valid and its model hash matches its file list`, async () => {
      expect(validateJob(job).errors).toEqual([]);
      expect(await checkModelHash(job)).toBe(true);
    });
  }
});

describe('validateJob accepts any runtime task', () => {
  it('every task in the registry has a consistent entry', () => {
    const tasks = RUNTIMES['transformers.js@3']!.tasks;
    expect(Object.keys(tasks)).toHaveLength(26);
    for (const [name, t] of Object.entries(tasks)) {
      const j = named('sentiment');
      j.task = name; j.output.kind = t.output;
      j.params = Object.fromEntries((t.call ?? []).filter(a => a !== '$input').map(a => [a, a === 'question' || a === 'prompt' ? 'Who?' : ['a', 'b']]));
      expect(validateJob(j).errors, name).toEqual([]);
    }
  });
});

describe('validateJob rejects', () => {
  const bad = (mutate: (j: any) => void, match: RegExp, base = 'embed') => {
    const j = named(base); mutate(j);
    const r = validateJob(j);
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(match);
  };
  it('non-objects', () => expect(validateJob(null).ok).toBe(false));
  it('a runtime that is not approved', () => bad(j => { j.runtime = 'my-own-js@1'; }, /runtime/));
  it('a task the runtime does not support', () => bad(j => { j.task = 'run-my-script'; }, /task/));
  it('a preset on the wrong task', () => bad(j => { j.preset = 'transcribe'; }, /preset/));
  it('arbitrary code fields', () => bad(j => { j.code = 'fetch("https://evil")'; }, /unknown field "code"/));
  it('an unpinned model', () => bad(j => { j.model.sha256 = ''; }, /model.sha256/));
  it('a model without its file list', () => bad(j => { j.model.files = {}; }, /model.files/));
  it('path tricks in the file list', () => bad(j => { j.model.files['../../etc/passwd'] = 'a'.repeat(64); }, /bad path/));
  it('URLs in the file list', () => bad(j => { j.model.files['https://evil.example/x.onnx'] = 'a'.repeat(64); }, /bad path/));
  it('a model without download sizes', () => bad(j => { delete j.model.bytes; }, /model.bytes/));
  it('sizes for a backend the model lacks', () => bad(j => { j.model.bytes.cuda = 5; }, /model.bytes.cuda/));
  it('unknown model fields', () => bad(j => { j.model.loader = 'x.js'; }, /model: unknown field "loader"/));
  it('a missing revision', () => bad(j => { j.model.revision = 'main'; }, /model.revision/));
  it('an unknown dtype', () => bad(j => { j.model.dtype.webgpu = 'fp8'; }, /dtype/));
  it('private sources', () => bad(j => { j.source.url = 'http://localhost:8080/sitemap.xml'; }, /source.url/));
  it('URLs with credentials', () => bad(j => { j.source.url = 'https://user:pw@example.org/sitemap.xml'; }, /source.url/));
  it('an output kind the task does not produce', () => bad(j => { j.output.kind = 'text'; }, /output.kind/));
  it('huge outputs', () => bad(j => { j.output.max_bytes = 1e9; }, /max_bytes/));
  it('missing positional params', () => bad(j => { j.task = 'zero-shot-classification'; j.output.kind = 'json'; delete j.preset; }, /params.candidate_labels/));
  it('non-public visibility', () => bad(j => { j.visibility = 'private'; }, /visibility/));
  it('nested params (could smuggle config)', () => bad(j => { j.params.hook = { run: 'x' }; }, /params.hook/));
  it('lists of non-strings in params', () => bad(j => { j.params.labels = [1, 2]; }, /params.labels/));
  it('rates outside 0..1', () => bad(j => { j.verification.duplicate_rate = 2; }, /duplicate_rate/));
});

describe('model hash', () => {
  it('detects a file list that was changed after pinning', async () => {
    const j = named('embed');
    j.model.files['onnx/model.onnx'] = 'f'.repeat(64);
    expect(validateJob(j).ok).toBe(true);
    expect(await checkModelHash(j)).toBe(false);
  });
});

describe('work units', () => {
  it('uses the preset unit, else the input kind', () => {
    expect(workUnit(named('embed')).unit).toBe('token');
    expect(workUnit(named('transcribe-whisper-tiny')).marketUnit).toBe(3600);
    expect(workUnit(named('sentiment')).unit).toBe('character');
    expect(workUnit(named('classify-image')).marketUnitLabel).toBe('1,000 images');
  });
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
  it('reads the dtype from ONNX file names', () => {
    expect(dtypeOfFile('onnx/model.onnx')).toBe('fp32');
    expect(dtypeOfFile('onnx/model_quantized.onnx')).toBe('q8');
    expect(dtypeOfFile('onnx/decoder_model_merged_q4f16.onnx')).toBe('q4f16');
    expect(dtypeOfFile('onnx/decoder_model_merged_q4.onnx')).toBe('q4');
    expect(dtypeOfFile('onnx/model.onnx_data')).toBe('fp32');
    expect(dtypeOfFile('onnx/model_fp16.onnx_data_1')).toBe('fp16');
    expect(dtypeOfFile('config.json')).toBeNull();
  });
  it('pins root configs and every graph in the precisions used, for any architecture', () => {
    const repo = ['config.json', 'README.md', 'tokenizer.json', 'sub/x.json', 'onnx/vision_encoder.onnx', 'onnx/vision_encoder.onnx_data',
      'onnx/vision_encoder_q4.onnx', 'onnx/text_decoder_q4.onnx', 'onnx/text_decoder_fp16.onnx'];
    expect(filesToPin([{ vision_encoder: 'fp32', text_decoder: 'q4' }], repo)).toEqual([
      'config.json', 'onnx/text_decoder_q4.onnx', 'onnx/vision_encoder.onnx', 'onnx/vision_encoder.onnx_data', 'onnx/vision_encoder_q4.onnx', 'tokenizer.json'
    ]);
    expect(() => filesToPin(['bnb4'], repo)).toThrow(/no ONNX files for dtype "bnb4"/);
  });
  it('builds a sorted sha256sum-style manifest and hashes it', async () => {
    const m = manifestText([{ path: 'b', sha256: '2'.repeat(64) }, { path: 'a', sha256: '1'.repeat(64) }]);
    expect(m).toBe(`${'1'.repeat(64)}  a\n${'2'.repeat(64)}  b\n`);
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('runaway transcripts', () => {
  it('flags loops, not ordinary speech', async () => {
    const { isRunaway } = await import('../src/verify.ts');
    expect(isRunaway("Votant, je vais m'habiller, elle n'est n'est n'est n'est n'est n'est n'est")).toBe(true);
    expect(isRunaway("J'ai toujours l'air de l'air de l'air de l'air de l'air de l'air")).toBe(true);
    expect(isRunaway('He said no, no, no, no, no. Then he left.')).toBe(false);
    expect(isRunaway('Il est possible qu avant d avoir vécu dans un milieu de gens comme il faut elle ait pu')).toBe(false);
  });
});
