import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { JobSpec } from '@pagewatt/spec';
import { encodeWav, loadTask, normalizeWords, textOf, toJson, wordErrorRate, type TransformersModule } from '../src/index.ts';

const job = (name: string): JobSpec =>
  JSON.parse(readFileSync(join(import.meta.dirname, '../../spec/examples', name + '.job.json'), 'utf8'));

/** A fake runtime that records how the pipeline was created and called. */
function fakeTf(result: (...args: unknown[]) => unknown) {
  const pipe = Object.assign(vi.fn(async (...args: unknown[]) => result(...args)), {
    tokenizer: (texts: string[]) => ({ attention_mask: { data: texts.flatMap(t => t.split(' ').map(() => 1n)) } })
  });
  const create = vi.fn(async () => pipe);
  const tf = { env: { allowLocalModels: false, useBrowserCache: true }, pipeline: create };
  return { tf: tf as unknown as TransformersModule, pipe, create };
}
const tensor = (rows: number[][]) => ({ dims: [rows.length, rows[0]!.length], tolist: () => rows });

describe('loadTask', () => {
  it('loads the job task with the pinned revision and backend dtype', async () => {
    const { tf, create } = fakeTf(() => []);
    const j = job('transcribe-whisper-tiny-en');
    await loadTask(tf, j, 'webgpu');
    expect(create).toHaveBeenCalledWith('automatic-speech-recognition', 'onnx-community/whisper-tiny.en',
      expect.objectContaining({ device: 'webgpu', revision: j.model.revision, dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' } }));
  });

  it('refuses a backend the spec does not declare', async () => {
    const { tf } = fakeTf(() => []);
    const j = job('embed-minilm');
    delete j.model.dtype.webgpu;
    await expect(loadTask(tf, j, 'webgpu')).rejects.toThrow(/no dtype for webgpu/);
  });

  it('embed preset: counts tokens, batches, splits the tensor into rows', async () => {
    const { tf, pipe } = fakeTf(() => tensor([[1, 0], [0, 1]]));
    const t = await loadTask(tf, job('embed-minilm'), 'wasm');
    expect(t.units(['a b c', 'd e'])).toBe(5);
    expect(await t.run(['x', 'y'])).toEqual([[1, 0], [0, 1]]);
    expect(pipe).toHaveBeenCalledTimes(1);
    expect(pipe).toHaveBeenCalledWith(['x', 'y'], { pooling: 'mean', normalize: true });
  });

  it('embedding with one input returns one vector', async () => {
    const { tf } = fakeTf(() => tensor([[0.5, 0.5]]));
    const t = await loadTask(tf, job('embed-minilm'), 'wasm');
    expect(await t.run(['x'])).toEqual([[0.5, 0.5]]);
  });

  it('translation: params become options and text is unwrapped', async () => {
    const { tf, pipe } = fakeTf(input => (input as string[]).map(s => ({ translation_text: ' fr:' + s })));
    const t = await loadTask(tf, job('translate-nllb-en-fr'), 'wasm');
    expect(t.units(['hello', 'abc'])).toBe(8);
    expect(await t.run(['a', 'b'])).toEqual(['fr:a', 'fr:b']);
    expect(pipe).toHaveBeenCalledWith(['a', 'b'], expect.objectContaining({ src_lang: 'eng_Latn', tgt_lang: 'fra_Latn' }));
  });

  it('transcription: counts audio seconds, single and batched', async () => {
    const { tf } = fakeTf(input => (Array.isArray(input) ? input.map(() => ({ text: ' hi ' })) : { text: ' one ' }));
    const t = await loadTask(tf, job('transcribe-moonshine-tiny'), 'wasm');
    const a = new Float32Array(16000 * 3);
    expect(t.units([a, a])).toBe(6);
    expect(await t.run([a])).toEqual(['one']);
    expect(await t.run([a, a])).toEqual(['hi', 'hi']);
    await expect(t.run(['text'])).rejects.toThrow(/audio inputs/);
  });

  it('plain image task: one call per image, one unit per image, JSON output', async () => {
    const { tf, pipe } = fakeTf(url => [{ label: 'cat:' + url, score: 0.9 }]);
    const t = await loadTask(tf, job('classify-image-mobilevit'), 'wasm');
    expect(t.unit.marketUnitLabel).toBe('1,000 images');
    expect(t.units(['https://a/1.jpg', 'https://a/2.jpg'])).toBe(2);
    expect(await t.run(['u1', 'u2'])).toEqual([[{ label: 'cat:u1', score: 0.9 }], [{ label: 'cat:u2', score: 0.9 }]]);
    expect(pipe).toHaveBeenNthCalledWith(1, 'u1', { top_k: 3 });
  });

  it('zero-shot tasks pass candidate labels positionally', async () => {
    const { tf, pipe } = fakeTf(() => ({ labels: ['a'], scores: [1] }));
    const j = job('sentiment-distilbert');
    Object.assign(j, { task: 'zero-shot-classification', params: { candidate_labels: ['sports', 'politics'], multi_label: true } });
    const t = await loadTask(tf, j, 'wasm');
    await t.run(['text']);
    expect(pipe).toHaveBeenCalledWith('text', ['sports', 'politics'], { multi_label: true });
  });

  it('question answering puts the question first', async () => {
    const { tf, pipe } = fakeTf(() => ({ answer: 'Paris', score: 0.8 }));
    const j = job('sentiment-distilbert');
    Object.assign(j, { task: 'question-answering', params: { question: 'Capital?' } });
    const t = await loadTask(tf, j, 'wasm');
    expect(await t.run(['context'])).toEqual([{ answer: 'Paris', score: 0.8 }]);
    expect(pipe).toHaveBeenCalledWith('Capital?', 'context', {});
  });

  it('enforces output.max_bytes', async () => {
    const { tf } = fakeTf(() => [{ label: 'x'.repeat(500), score: 1 }]);
    const j = job('classify-image-mobilevit');
    j.output.max_bytes = 100;
    const t = await loadTask(tf, j, 'wasm');
    await expect(t.run(['u'])).rejects.toThrow(/over the job's limit of 100/);
  });
});

describe('normalize', () => {
  it('unwraps text from any text pipeline', () => {
    expect(textOf([{ generated_text: ' a cat ' }])).toBe('a cat');
    expect(textOf([[{ summary_text: 'sum' }]])).toBe('sum');
    expect(textOf({ text: 'hi' })).toBe('hi');
    expect(() => textOf({ score: 1 })).toThrow(/no text/);
  });
  it('makes tensors, typed arrays and odd numbers JSON-safe', async () => {
    expect(await toJson({ t: tensor([[1, 2]]), f: new Float32Array([0.5]), n: NaN, b: 3n, fn: () => 1 }))
      .toEqual({ t: [[1, 2]], f: [0.5], n: null, b: 3 });
  });
  it('encodes images as PNG data URLs and audio as WAV', async () => {
    const img = { width: 1, height: 1, channels: 3, data: new Uint8Array(3), toBlob: async () => new Blob([new Uint8Array([1, 2])], { type: 'image/png' }) };
    expect(await toJson(img)).toEqual({ type: 'image', width: 1, height: 1, png: 'data:image/png;base64,AQI=' });
    const wav = encodeWav(new Float32Array([0, 1, -1]), 16000);
    expect(wav.length).toBe(44 + 6);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe('RIFF');
    const out = (await toJson({ audio: new Float32Array(2), sampling_rate: 16000 })) as { wav: string };
    expect(out.wav).toMatch(/^data:audio\/wav;base64,UklGR/);
  });
});

describe('quality', () => {
  it('normalizes words', () => expect(normalizeWords("Ask not — what your country's done!")).toEqual(['ask', 'not', 'what', 'your', 'countrys', 'done']));
  it('computes word error rate', () => {
    expect(wordErrorRate('ask not what your country', 'Ask not, what your country.')).toBe(0);
    expect(wordErrorRate('a b c d', 'a x c')).toBe(0.5);
    expect(wordErrorRate('', '')).toBe(0);
  });
});
