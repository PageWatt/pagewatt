import { describe, expect, it } from 'vitest';
import { compare, DEFAULTS as D, PER_REFERENCE_HOUR } from '../src/economics-model.ts';

/** The hand-worked cases below count computers only (40% of visits); phones and tablets have their own test. */
const DEFAULTS = { ...D, desktop: 0.4, mobileWebgpu: 0 };

describe('advertising and PageWatt compared', () => {
  it('works out the defaults by hand', () => {
    const r = compare(DEFAULTS);
    expect(r.adsOnly).toBeCloseTo(50_000 * 2 * 0.7 * 2 * 1.5 / 1000); // $210
    expect(r.lenders).toBeCloseTo(50_000 * 0.4 * 0.84 * 0.1); // 1,680 lending visits
    expect(r.referenceHours).toBeCloseTo(1680 * 3 / 60 * 0.3); // 25.2 reference hours
    expect(r.pagewatt).toBeCloseTo(25.2 * 0.15);
    expect(r.hybrid).toBeCloseTo(210 * (1 - 1680 / 50_000) + 25.2 * 0.15);
    expect(r.per1000.ads * 50).toBeCloseTo(r.adsOnly);
    expect(r.credits).toBeCloseTo(25.2 * 3600);
  });
  it('values the site\'s own work at its price elsewhere first, and sells only the rest', () => {
    const r = compare({ ...DEFAULTS, own: 'transcribe', ownAmount: 100, ownPrice: 0.36 });
    expect(r.ownHours).toBeCloseTo(100 / PER_REFERENCE_HOUR.transcribe);
    expect(r.ownValue).toBeCloseTo(36);
    expect(r.soldHours).toBeCloseTo(25.2 - 100 / 23);
    const all = compare({ ...DEFAULTS, own: 'transcribe', ownAmount: 1e6, ownPrice: 0.36 });
    expect(all.ownHours).toBeCloseTo(all.referenceHours); // no more than the readers lend
    expect(all.sold).toBe(0);
  });
  it('earns nothing without lenders and nothing from ads without slots', () => {
    expect(compare({ ...DEFAULTS, consent: 0 }).pagewatt).toBe(0);
    expect(compare({ ...DEFAULTS, slots: 0 }).adsOnly).toBe(0);
    expect(compare({ ...DEFAULTS, visits: 0 }).per1000.ads).toBe(0);
  });
});

describe('phones and tablets', () => {
  it('add lending visits at their own cap, speed and power, by hand', () => {
    const r = compare(D); // 39% of 50,000 visits from computers, 61% from phones and tablets
    const computer = 50_000 * 0.39 * 0.84 * 0.1, mobile = 50_000 * 0.61 * 0.7 * 0.1; // 1,638 + 2,135
    expect(r.lenders).toBeCloseTo(computer + mobile);
    expect(r.referenceHours).toBeCloseTo(computer * 3 / 60 * 0.3 + mobile * 3 / 60 * 0.1 * 0.5); // 24.57 + 5.34
    expect(r.co2.pagewattMonth).toBeCloseTo((computer * 5 + mobile * 1) * 3 / 60 / 1000 * 458);
    expect(r.blockers.referenceHours).toBeCloseTo(r.referenceHours * 0.3);
    expect(compare({ ...D, mobileWebgpu: 0 }).referenceHours).toBeCloseTo(computer * 3 / 60 * 0.3);
  });
});

describe('cases where PageWatt fits', () => {
  it('adds the work of ad-blocking visitors on top of unchanged ad revenue', () => {
    const r = compare(DEFAULTS);
    expect(r.blockers.lenders).toBeCloseTo(1680 * 0.3);
    expect(r.blockers.total).toBeCloseTo(1680 * 0.3 * 3 / 60 * 0.3 * 0.15);
    expect(r.all.total).toBeCloseTo(r.pagewatt);
    expect(r.blockedVisits).toBe(15_000);
  });
});

describe('environmental cost', () => {
  it('compares the emissions of ads and of lending, by hand', () => {
    const r = compare(DEFAULTS);
    expect(r.co2.perAdVisit).toBeCloseTo(2 * 0.7 * 2 * 0.67); // 1.876 g: four ad views, 30% blocked
    expect(r.co2.perLendingVisit).toBeCloseTo(3 / 60 * 5 / 1000 * 458); // 0.1145 g: 3 minutes at 5 W
    expect(r.co2.adsMonth).toBeCloseTo(100_000 * 0.7 * 2 * 0.67);
    expect(r.co2.pagewattMonth).toBeCloseTo(1680 * 3 / 60 * 5 / 1000 * 458);
    expect(r.co2.perReferenceHour).toBeCloseTo(5 / 0.3 / 1000 * 458); // 7.6 g
  });
});
