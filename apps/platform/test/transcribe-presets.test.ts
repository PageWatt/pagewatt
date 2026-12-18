import { describe, expect, it } from 'vitest';
import { validateJob, MEASURED_LANGUAGES, sellable } from '@pagewatt/spec';
import { leaseRateKey } from '@pagewatt/spec';
import { marketTranscribePresets, transcribeLanguages, transcribePreset, TURBO_MIN_RATE } from '../src/transcribe-presets.ts';
import { rankVariants, LEASE_TTL_SECONDS } from '../src/queue.ts';

const device = { backends: ['webgpu' as const], cap: 30, memoryGB: 8, shaderF16: true, largeModels: true, gpuMaxBufferMB: 2048, downloadBudgetMB: 1000 };

describe('transcription presets by language', () => {
  it('English keeps Moonshine; every other language runs whisper-small told its language, turbo above, base below where usable', () => {
    expect(transcribePreset('en')!.model.id).toContain('moonshine-tiny');
    for (const code of ['zh', 'hi', 'es', 'fr', 'ar', 'bn', 'pt', 'ru', 'ur', 'id', 'de', 'ja', 'pl', 'sw']) {
      const job = transcribePreset(code)!;
      expect(job.model.id).toBe('onnx-community/whisper-small');
      expect(job.params).toEqual({ chunk_length_s: 30, language: code, task: 'transcribe' });
      const rungs = ['onnx-community/whisper-large-v3-turbo', ...(['es', 'pt', 'ru'].includes(code) ? ['onnx-community/whisper-base'] : [])];
      expect(job.alternates!.map(a => a.model.id)).toEqual(rungs);
      for (const a of job.alternates!) expect(a.params).toEqual(job.params);
      expect(job.alternates![0]!.min_rate).toEqual({ sha256: job.model.sha256, tasks_per_second: TURBO_MIN_RATE });
      expect(validateJob(job).errors).toEqual([]);
    }
  });
  it('crowd presets tell every model of the ladder the language', () => {
    const job = transcribePreset('ja', 'crowd')!;
    expect(job.verification.crowd).toBe(3);
    expect(job.params!.language).toBe('ja');
    for (const a of job.alternates!) expect(a.params!.language).toBe('ja');
    expect(validateJob(job).errors).toEqual([]);
    expect(transcribePreset('en', 'crowd')!.verification.crowd).toBe(3);
  });
  it('rejects codes Whisper does not know', () => {
    expect(transcribePreset('xx')).toBeNull();
    expect(transcribePreset('french')).toBeNull();
    expect(transcribePreset(undefined)).toBeNull();
  });
  it('sells only measured languages, the measured model alone, quality in the label', () => {
    const presets = marketTranscribePresets();
    expect(presets.map(p => p.id)).toEqual(MEASURED_LANGUAGES.filter(sellable).map(l => `transcribe-${l.code}`));
    for (const poor of ['hi', 'bn', 'ur']) expect(presets.find(p => p.id === `transcribe-${poor}`)).toBeUndefined();
    expect(presets.find(p => p.id === 'transcribe-zh')!.label).toContain('draft, 26.3% CER');
    for (const p of presets) { expect(p.job.alternates).toBeUndefined(); expect(p.label).toMatch(/% (WER|CER) on read speech/); }
    expect(presets.find(p => p.id === 'transcribe-pl')).toBeUndefined();
  });
  it('lists measured languages first, then the others with no quality claimed', () => {
    const { measured, others } = transcribeLanguages();
    expect(measured[0]!.code).toBe('en');
    expect(measured.every(l => l.measured && typeof l.errorRate === 'number')).toBe(true);
    expect(others.length + measured.length).toBe(99);
    expect(others.every(l => !l.measured && !('errorRate' in l))).toBe(true);
  });
  it('turbo goes only to devices measured fast on whisper-small; weak devices get base', () => {
    const job = transcribePreset('es')!;
    const ids = (rates: Record<string, number> = {}, dev: object = device) => rankVariants(job, 'webgpu', { ...device, ...dev }, rates).map(v => v.job.model.id.split('/')[1]);
    const small = leaseRateKey(job.model.sha256, 'webgpu'), turbo = leaseRateKey(job.alternates![0]!.model.sha256, 'webgpu');
    // No measurement, or an integrated laptop GPU (whisper-small ~0.07 windows/s busy): small first, never turbo.
    expect(ids()).toEqual(['whisper-small', 'whisper-base']);
    expect(ids({ [small]: 0.07 })).toEqual(['whisper-small', 'whisper-base']);
    // A fast GPU: turbo first.
    expect(ids({ [small]: 0.5 })[0]).toBe('whisper-large-v3-turbo');
    // ...unless it once failed to finish a turbo window within a lease (the runner records that rate).
    expect(ids({ [small]: 0.5, [turbo]: 1 / (LEASE_TTL_SECONDS + 5) })).toEqual(['whisper-small', 'whisper-base']);
    // Small download budget: base only. Garbage rates are ignored.
    expect(ids({}, { downloadBudgetMB: 250 })).toEqual(['whisper-base']);
    expect(rankVariants(job, 'webgpu', device, { [small]: 'fast' } as never).map(v => v.index)).toEqual([0, 2]);
  });
});
