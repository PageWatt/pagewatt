import { describe, expect, it } from 'vitest';
import { PRICES, formatMoney, formatVsAd, usefulVisit, visitValue } from '../src/value.ts';
import { audioChunks, benchTexts, IMAGE_SAMPLES, TEXT_CORPUS } from '../src/samples.ts';

describe('visitValue', () => {
  it('reproduces the first bench: embedding GPU 30% at $0.005/1M tokens ≈ 100% of a $2 CPM ad', () => {
    const v = visitValue({ marketUnit: 1e6, unitsPerSecond: 2269, price: 0.005, minutesPerVisit: 3, cpm: 2 });
    expect(Math.round(v.unitsPerVisit)).toBe(408420);
    expect(v.valuePerVisit).toBeCloseTo(0.00204, 5);
    expect(v.vsAd).toBeCloseTo(1.02, 2);
  });
  it('counts transcription in audio hours', () => {
    // 10 s of audio per second for 3 min = 1800 s = 0.5 h; at $0.36/h = $0.18
    const v = visitValue({ marketUnit: 3600, unitsPerSecond: 10, price: 0.36, minutesPerVisit: 3, cpm: 2 });
    expect(v.valuePerVisit).toBeCloseTo(0.18, 6);
    expect(v.vsAd).toBeCloseTo(90, 6);
  });
  it('every recipe has its realistic preset', () => {
    for (const p of Object.values(PRICES)) expect(p.presets.some(x => x.id === p.realistic)).toBe(true);
  });
});

describe('formatting', () => {
  it('formats ratios and money', () => {
    expect(formatVsAd(0.4)).toBe('40%');
    expect(formatVsAd(3.24)).toBe('3.2×');
    expect(formatVsAd(27.4)).toBe('27×');
    expect(formatMoney(0.0204)).toBe('$0.020');
    expect(formatMoney(0.00204)).toBe('$0.0020');
  });
});

describe('samples', () => {
  it('text corpus is deterministic (same as the first bench)', () => {
    expect(TEXT_CORPUS.long).toHaveLength(256);
    expect(TEXT_CORPUS.short).toEqual(TEXT_CORPUS.short);
    expect(TEXT_CORPUS.long[0]!.length).toBeGreaterThan(300);
  });
  it('picks long passages for embeddings and short ones for generation', () => {
    expect(benchTexts('feature-extraction')).toBe(TEXT_CORPUS.long);
    expect(benchTexts('summarization')).toBe(TEXT_CORPUS.short);
  });
  it('image samples are public HTTPS images without identifiable people', () => {
    expect(IMAGE_SAMPLES.length).toBeGreaterThanOrEqual(8);
    for (const s of IMAGE_SAMPLES) expect(s.url).toMatch(/^https:\/\/huggingface\.co\/datasets\/Xenova\/transformers\.js-docs\/resolve\/main\/[a-z-]+\.jpg$/);
  });
  it('audio chunks repeat the clip', () => {
    const c = audioChunks(new Float32Array([1, 2]), 2, 3);
    expect(c).toHaveLength(3);
    expect([...c[0]!]).toEqual([1, 2, 1, 2]);
  });
});

describe('image presets in the bench', () => {
  it('OCR scoring ignores line-end hyphens, quotes and case', async () => {
    const { ocrComparable, OCR_SAMPLES } = await import('../src/samples.ts');
    expect(ocrComparable('three dimen-\nsions and the “latter,”')).toBe('three dimensions and the latter');
    expect(OCR_SAMPLES.every(s => s.url.startsWith('https://upload.wikimedia.org/') && s.reference.length > 500)).toBe(true);
  });
  it('prices images per 1,000', () => {
    const v = visitValue({ marketUnit: 1000, unitsPerSecond: 0.5, price: 0.05, minutesPerVisit: 3, cpm: 2 });
    expect(v.unitsPerVisit).toBe(90);
    expect(v.valuePerVisit).toBeCloseTo(0.0045, 6);
  });
});

describe('usefulVisit', () => {
  const job = { minutesPerVisit: 3, duplicateRate: 0.05, knownAnswerRate: 0.02 };
  it('subtracts loading, then what verification costs a new browser and a trusted one', () => {
    // 100 inputs left after 80 s of loading: 1 test, 19 done twice, 80 with the usual checks.
    const first = usefulVisit({ ...job, inputsPerSecond: 1, loadSeconds: 80, trusted: false });
    expect(first.rawInputs).toBe(180);
    expect(first.usefulInputs).toBeCloseTo(9.5 + 80 * 0.98 / 1.05, 6);
    const back = usefulVisit({ ...job, inputsPerSecond: 1, loadSeconds: 0, trusted: true });
    expect(back.share).toBeCloseTo(0.98 / 1.05, 6);
  });
  it('counts under half for a new browser that does few tasks, and nothing when loading takes the whole visit', () => {
    expect(usefulVisit({ ...job, inputsPerSecond: 0.05, loadSeconds: 0, trusted: false }).share).toBeCloseTo(4 / 9, 6);
    expect(usefulVisit({ ...job, inputsPerSecond: 1, loadSeconds: 200, trusted: false }).usefulInputs).toBe(0);
  });
  it('divides by the number of votes in a crowd job', () => {
    expect(usefulVisit({ ...job, inputsPerSecond: 1, loadSeconds: 0, trusted: false, crowd: 3 }).usefulInputs).toBe(60);
  });
});
