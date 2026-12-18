import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { busyRate, fitsDevice, leaseSize, loadedFiles, memoryLimitMB, type JobSpec } from '../src/index.ts';

const job = (name: string): JobSpec =>
  JSON.parse(readFileSync(join(import.meta.dirname, '..', 'examples', name + '.job.json'), 'utf8'));

/** the operator's laptop in the M1 bench: Intel Gen12LP, shader-f16, 16 GB (browsers report 8). */
const laptop = { memoryGB: 8, shaderF16: true };

describe('loadedFiles', () => {
  const repo = ['config.json', 'onnx/encoder_model.onnx', 'onnx/decoder_model.onnx', 'onnx/decoder_with_past_model.onnx',
    'onnx/decoder_model_merged.onnx', 'onnx/decoder_model_merged_q4.onnx', 'onnx/encoder_model_q4.onnx'];
  it('takes the merged decoder and skips the separate ones', () => {
    expect(loadedFiles('fp32', repo)).toEqual(['config.json', 'onnx/decoder_model_merged.onnx', 'onnx/encoder_model.onnx']);
  });
  it('follows a per-part dtype map', () => {
    expect(loadedFiles({ encoder_model: 'fp32', decoder_model_merged: 'q4' }, repo))
      .toEqual(['config.json', 'onnx/decoder_model_merged_q4.onnx', 'onnx/encoder_model.onnx']);
  });
});

describe('fitsDevice, against what happened in the M1 bench', () => {
  it('sends small models to the laptop GPU', () => {
    for (const n of ['embed-minilm', 'transcribe-whisper-tiny-en', 'transcribe-moonshine-tiny', 'classify-image-mobilevit', 'detect-objects-yolos'])
      expect(fitsDevice(job(n), 'webgpu', laptop), n).toMatchObject({ ok: true });
  });
  it('keeps NLLB away from it (it crashed the GPU and was far too slow on the CPU)', () => {
    expect(fitsDevice(job('translate-nllb-en-fr'), 'webgpu', laptop)).toMatchObject({ ok: false });
    expect(fitsDevice(job('translate-nllb-en-fr'), 'wasm', laptop)).toMatchObject({ ok: false });
  });
  it('refuses a ~1 GB GPU download (captions took 84 s to load) but allows the 249 MB CPU build', () => {
    expect(fitsDevice(job('alt-text-vit-gpt2'), 'webgpu', laptop).reason).toMatch(/961 MB download is over this site's 320 MB budget/);
    expect(fitsDevice(job('alt-text-vit-gpt2'), 'wasm', laptop)).toMatchObject({ ok: true });
  });
  it('fits the French transcription preset (whisper-small, 303 MB GPU / 253 MB CPU) in the default budget', () => {
    expect(fitsDevice(job('transcribe-whisper-small-fr'), 'webgpu', laptop)).toMatchObject({ ok: true });
    expect(fitsDevice(job('transcribe-whisper-small-fr'), 'wasm', laptop)).toMatchObject({ ok: true });
    expect(fitsDevice(job('transcribe-whisper-small-fr'), 'webgpu', { memoryGB: 4, shaderF16: true })).toMatchObject({ ok: true });
    expect(fitsDevice(job('transcribe-whisper-small-fr'), 'wasm', { memoryGB: 4 }).reason).toMatch(/too big for this device/);
  });
  it('lets a contributor raise their download budget, within device memory', () => {
    expect(fitsDevice(job('alt-text-vit-gpt2'), 'webgpu', { ...laptop, downloadBudgetMB: 2000 })).toMatchObject({ ok: true });
    expect(fitsDevice(job('alt-text-vit-gpt2'), 'webgpu', { memoryGB: 4, shaderF16: true, downloadBudgetMB: 2000 }).reason).toMatch(/too big for this device/);
  });
  it('needs shader-f16 for 16-bit GPU builds', () => {
    const j = job('embed-minilm');
    j.model.dtype.webgpu = 'q4f16';
    expect(fitsDevice(j, 'webgpu', { memoryGB: 8, shaderF16: false }).reason).toMatch(/shader-f16/);
  });
  it('treats unknown memory as a small device', () => {
    expect(memoryLimitMB(null, 'webgpu')).toBe(150);
    expect(fitsDevice(job('transcribe-whisper-base'), 'webgpu', { shaderF16: true }).reason).toMatch(/too big/);
  });
  it('refuses a backend the job has no build for', () => {
    const j = job('embed-minilm');
    delete j.model.dtype.webgpu;
    expect(fitsDevice(j, 'webgpu', laptop).reason).toMatch(/no webgpu build/);
  });
});

describe('leaseSize: a few seconds of work, scaled to the device (laptop GPU, 30% cap runs)', () => {
  it('fast image labelling gets the maximum (MobileViT: 3.4 images/s capped)', () => {
    expect(leaseSize(busyRate(3.395, 30))).toBe(32);
  });
  it('slow object detection gets one image (YOLOS: 0.085 images/s capped)', () => {
    expect(leaseSize(busyRate(0.085, 30))).toBe(1);
  });
  it('speech gets a handful of 22 s chunks (Whisper tiny: 0.33 chunks/s capped)', () => {
    expect(leaseSize(busyRate(0.331, 30))).toBe(5);
  });
  it('an unmeasured device gets one task, which measures it', () => {
    expect(leaseSize(undefined)).toBe(1);
    expect(leaseSize(0)).toBe(1);
    expect(leaseSize(NaN)).toBe(1);
  });
});
