import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { JobSpec } from '@pagewatt/spec';
import { loadRecipe, normalizeWords, wordErrorRate, type TransformersModule } from '../src/index.ts';

const job = (name: string): JobSpec =>
  JSON.parse(readFileSync(join(import.meta.dirname, '../../spec/examples', name + '.job.json'), 'utf8'));

/** A fake runtime that records how the pipeline was created and called. */
function fakeTf(result: (input: unknown, opts: unknown) => unknown) {
  const pipe = Object.assign(vi.fn(async (input: unknown, opts: unknown) => result(input, opts)), {
    tokenizer: (texts: string[]) => ({ attention_mask: { data: texts.flatMap(t => t.split(' ').map(() => 1n)) } })
  });
  const tf = { env: { allowLocalModels: false, useBrowserCache: true }, pipeline: vi.fn(async () => pipe) };
  return { tf: tf as unknown as TransformersModule, pipe, create: tf.pipeline };
}

describe('loadRecipe', () => {
  it('loads the pinned revision with the backend dtype', async () => {
    const { tf, create } = fakeTf(() => []);
    const j = job('transcribe-whisper-tiny-en');
    await loadRecipe(tf, j, 'webgpu');
    expect(create).toHaveBeenCalledWith('automatic-speech-recognition', 'onnx-community/whisper-tiny.en',
      expect.objectContaining({ device: 'webgpu', revision: j.model.revision, dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' } }));
  });

  it('embed counts tokens and returns vectors', async () => {
    const { tf, pipe } = fakeTf(() => ({ tolist: () => [[1, 0], [0, 1]] }));
    const r = await loadRecipe(tf, job('embed-minilm'), 'wasm');
    expect(r.units(['a b c', 'd e'])).toBe(5);
    expect(await r.run(['x', 'y'])).toEqual([[1, 0], [0, 1]]);
    expect(pipe).toHaveBeenCalledWith(['x', 'y'], { pooling: 'mean', normalize: true });
  });

  it('translate passes the spec params (NLLB language codes)', async () => {
    const { tf, pipe } = fakeTf((input) => (input as string[]).map(t => ({ translation_text: 'fr:' + t })));
    const r = await loadRecipe(tf, job('translate-nllb-en-fr'), 'wasm');
    expect(r.units(['hello', 'abc'])).toBe(8);
    expect(await r.run(['hello'])).toEqual(['fr:hello']);
    expect(pipe).toHaveBeenCalledWith(['hello'], expect.objectContaining({ src_lang: 'eng_Latn', tgt_lang: 'fra_Latn' }));
  });

  it('transcribe counts audio seconds and handles single and batched inputs', async () => {
    const { tf } = fakeTf((input) => Array.isArray(input) ? input.map(() => ({ text: ' hi ' })) : { text: ' one ' });
    const r = await loadRecipe(tf, job('transcribe-moonshine-tiny'), 'wasm');
    const a = new Float32Array(16000 * 3);
    expect(r.units([a, a])).toBe(6);
    expect(await r.run([a])).toEqual(['one']);
    expect(await r.run([a, a])).toEqual(['hi', 'hi']);
    await expect(r.run(['text'])).rejects.toThrow(/audio/);
  });

  it('refuses a backend the spec does not declare', async () => {
    const { tf } = fakeTf(() => []);
    const j = job('embed-minilm');
    delete j.model.dtype.webgpu;
    await expect(loadRecipe(tf, j, 'webgpu')).rejects.toThrow(/no dtype for webgpu/);
  });
});

describe('quality', () => {
  it('normalizes words', () => expect(normalizeWords("Ask not — what your country's done!")).toEqual(['ask', 'not', 'what', 'your', 'countrys', 'done']));
  it('computes word error rate', () => {
    expect(wordErrorRate('ask not what your country', 'Ask not, what your country.')).toBe(0);
    expect(wordErrorRate('a b c d', 'a x c')).toBe(0.5); // one substitution + one deletion
    expect(wordErrorRate('', '')).toBe(0);
  });
});
