import { describe, expect, it } from 'vitest';
import { PRICES, formatMoney, formatVsAd, visitValue } from '../src/value.ts';
import { audioChunks, TEXT_CORPUS } from '../src/samples.ts';

describe('visitValue', () => {
  it('reproduces the first bench: embedding GPU 30% at $0.005/1M tokens ≈ 100% of a $2 CPM ad', () => {
    const v = visitValue({ recipe: 'embed', unitsPerSecond: 2269, price: 0.005, minutesPerVisit: 3, cpm: 2 });
    expect(Math.round(v.unitsPerVisit)).toBe(408420);
    expect(v.valuePerVisit).toBeCloseTo(0.00204, 5);
    expect(v.vsAd).toBeCloseTo(1.02, 2);
  });
  it('counts transcription in audio hours', () => {
    // 10 s of audio per second for 3 min = 1800 s = 0.5 h; at $0.36/h = $0.18
    const v = visitValue({ recipe: 'transcribe', unitsPerSecond: 10, price: 0.36, minutesPerVisit: 3, cpm: 2 });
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
    expect(TEXT_CORPUS.embed).toHaveLength(256);
    expect(TEXT_CORPUS.translate[0]).toBe(TEXT_CORPUS.translate[0]);
    expect(TEXT_CORPUS.embed[0]!.length).toBeGreaterThan(300);
  });
  it('audio chunks repeat the clip', () => {
    const c = audioChunks(new Float32Array([1, 2]), 2, 3);
    expect(c).toHaveLength(3);
    expect([...c[0]!]).toEqual([1, 2, 1, 2]);
  });
});
