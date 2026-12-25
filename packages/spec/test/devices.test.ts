import { describe, expect, it } from 'vitest';
import { DEFAULT_POLICY, mayRun, parsePolicy, type DeviceState } from '../src/devices.ts';
import { validateJob } from '../src/index.ts';

const desk: DeviceState = { class: 'desktop', charging: null, level: null, network: null, saveData: false };
const phone: DeviceState = { class: 'mobile', charging: null, level: null, network: null, saveData: false };

describe('device rules', () => {
  it('unknown readings count as allowed', () => {
    expect(mayRun(DEFAULT_POLICY, desk)).toEqual({ ok: true, cap: 30 });
    expect(mayRun(DEFAULT_POLICY, phone)).toEqual({ ok: true, cap: 10 });
  });
  it('computers on battery: lower cap, pause when low or when the site says no', () => {
    expect(mayRun(DEFAULT_POLICY, { ...desk, charging: false, level: 80 })).toEqual({ ok: true, cap: 15 });
    expect(mayRun(DEFAULT_POLICY, { ...desk, charging: false, level: 20 })).toMatchObject({ ok: false, reason: 'Paused: battery below 30%' });
    expect(mayRun(DEFAULT_POLICY, { ...desk, charging: false, level: null })).toEqual({ ok: true, cap: 15 });
    expect(mayRun({ ...DEFAULT_POLICY, battery: false }, { ...desk, charging: false, level: 90 })).toMatchObject({ ok: false });
    expect(mayRun(DEFAULT_POLICY, { ...desk, charging: true, level: 10 })).toEqual({ ok: true, cap: 30 });
  });
  it('phones and tablets: off, charging only, or on battery above the level', () => {
    expect(mayRun({ ...DEFAULT_POLICY, mobile: 'off' }, phone)).toMatchObject({ ok: false });
    expect(mayRun({ ...DEFAULT_POLICY, mobile: 'off' }, desk)).toMatchObject({ ok: true });
    expect(mayRun({ ...DEFAULT_POLICY, mobile: 'charging' }, { ...phone, charging: false, level: 90 })).toMatchObject({ ok: false, reason: 'Waiting for the charger' });
    expect(mayRun({ ...DEFAULT_POLICY, mobile: 'charging' }, phone)).toEqual({ ok: true, cap: 10 }); // can't tell: allowed
    expect(mayRun(DEFAULT_POLICY, { ...phone, charging: false, level: 40 })).toMatchObject({ ok: false, reason: 'Paused: battery below 50%' });
    expect(mayRun(DEFAULT_POLICY, { ...phone, charging: false, level: 60 })).toEqual({ ok: true, cap: 10 });
  });
  it('mobile data: a smaller download budget, or a pause', () => {
    expect(mayRun(DEFAULT_POLICY, { ...phone, network: 'cellular' })).toEqual({ ok: true, cap: 10, budgetMB: 50 });
    expect(mayRun({ ...DEFAULT_POLICY, mobileData: false }, { ...phone, network: 'cellular' })).toMatchObject({ ok: false, reason: 'Paused on mobile data' });
    expect(mayRun(DEFAULT_POLICY, { ...phone, network: 'wifi' })).toEqual({ ok: true, cap: 10 });
    expect(mayRun(DEFAULT_POLICY, { ...phone, saveData: true })).toMatchObject({ ok: false });
  });
  it("the visitor's own choices only tighten", () => {
    expect(mayRun(DEFAULT_POLICY, { ...phone, charging: false, level: 90 }, { chargingOnly: true })).toMatchObject({ ok: false });
    expect(mayRun(DEFAULT_POLICY, { ...phone, network: 'cellular' }, { wifiOnly: true })).toMatchObject({ ok: false });
    expect(mayRun(DEFAULT_POLICY, phone, { chargingOnly: true, wifiOnly: true })).toMatchObject({ ok: true });
  });
  it('reads the snippet, dropping bad values', () => {
    const p = parsePolicy({ cap: '50', capMobile: '80', mobile: 'charging', battery: 'off', mobileData: 'off', mobileDataMb: '20', minBattery: 'x' });
    expect(p.caps).toEqual({ plugged: 50, battery: 15, mobile: 30 });
    expect(p).toMatchObject({ mobile: 'charging', battery: false, mobileData: false, mobileDataMB: 20, minBattery: { desktop: 30, mobile: 50 } });
    expect(parsePolicy({ cap: '10' }).caps).toEqual({ plugged: 10, battery: 10, mobile: 10 });
    expect(parsePolicy({ mobile: 'sometimes' }).mobile).toBe('on');
  });
  it('a job may leave phones and tablets out', () => {
    const job = { spec: 'pagewatt/job@0.2', name: 'x', runtime: 'transformers.js@3', task: 'feature-extraction', preset: 'embed',
      model: { id: 'Xenova/all-MiniLM-L6-v2', source: 'hf', revision: 'main', files: {}, sha256: 'a'.repeat(64), dtype: { webgpu: 'fp32' }, bytes: { webgpu: 1 } },
      source: { type: 'upload', object: 'x' }, output: { kind: 'embedding' }, verification: { duplicate_rate: 0.05, known_answer_rate: 0.02 }, visibility: 'public-content-only' };
    expect(validateJob({ ...job, devices: 'phones' }).errors).toContain('devices: "all" or "computers"');
    expect(validateJob({ ...job, devices: 'computers' }).errors).not.toContain('devices: "all" or "computers"');
  });
});
