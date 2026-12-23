import { describe, expect, it } from 'vitest';
import { fromL3, montmul, mul64, negInv32, toL3 } from '../src/cpu.ts';
import { CLASSES, checkTask, classesFor, plan, reference, runCpu, tfResultLine, utcTimestamp, type FactorTask } from '../src/index.ts';

// Published factors of small Mersenne numbers, from 2^31 to 2^83 (each is checked by the reference below).
const KNOWN: Array<[number, string]> = [
  [67, '761838257287'], [59, '3203431780337'], [101, '7432339208719'], [101, '341117531003194129'],
  [103, '3976656429941438590393'], [83, '57912614113275649087721'], [109, '870035986098720987332873'],
  [97, '13842607235828485645766393']
];

/** A task of n candidates whose candidate number `at` is q. */
function around(p: number, q: bigint, n: number, at: number): FactorTask {
  const step = 2n * BigInt(p) * BigInt(CLASSES);
  return { p, q0: String(q - BigInt(at) * step), step: String(step), n };
}

describe('trial factoring', () => {
  it('32×32-bit products and Montgomery arithmetic match BigInt', () => {
    let seed = 7;
    const rnd = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0);
    for (let i = 0; i < 2000; i++) {
      const a = rnd(), b = rnd();
      const [lo, hi] = mul64(a, b);
      expect(BigInt(lo) | (BigInt(hi) << 32n)).toBe(BigInt(a) * BigInt(b));
    }
    for (let i = 0; i < 500; i++) {
      const q = ((BigInt(rnd()) | (BigInt(rnd()) << 32n) | (BigInt(rnd() >>> (i % 30 + 2)) << 64n)) | 1n);
      const a = (BigInt(rnd()) | (BigInt(rnd()) << 32n)) % q, b = (BigInt(rnd()) << 40n | BigInt(rnd())) % q;
      const inv = 1n << 96n;
      const r = fromL3(montmul(toL3(a), toL3(b), toL3(q), negInv32(Number(q & 0xffffffffn))));
      expect((r * inv) % q).toBe((a * b) % q);
      const s = fromL3(montmul(toL3(a), toL3(a), toL3(q), negInv32(Number(q & 0xffffffffn))));
      expect(s < q && (s * inv) % q === (a * a) % q).toBe(true);
    }
    // The largest values: q just below 2^95, a = q − 1.
    for (let i = 0; i < 200; i++) {
      const q = (1n << 95n) - 1n - 2n * BigInt(rnd()), a = q - 1n - BigInt(i);
      const s = fromL3(montmul(toL3(a), toL3(a), toL3(q), negInv32(Number(q & 0xffffffffn))));
      expect(s < q && (s * (1n << 96n)) % q === (a * a) % q).toBe(true);
    }
  });

  it('finds published factors from 2^39 to 2^83, and the CPU port agrees with the reference', () => {
    for (const [p, f] of KNOWN) {
      const q = BigInt(f);
      expect((2n ** BigInt(p) - 1n) % q).toBe(0n); // the published factor is right
      const at = Number((q - 400n) / (2n * BigInt(p) * BigInt(CLASSES)) < 40n ? (q - 400n) / (2n * BigInt(p) * BigInt(CLASSES)) : 40n);
      const t = around(p, q, at + 60, at);
      const ref = reference(t), cpu = runCpu(t);
      expect(ref.factors).toContain(f);
      expect(cpu).toEqual(ref);
    }
  });

  it('agrees with the reference on candidates near 2^64, 2^80 and 2^94 for a current-size exponent', () => {
    const p = 120_000_007; // prime
    for (const bits of [64, 80, 94]) {
      const t = plan(p, bits, bits + 1, 600).next().value!;
      const ref = reference(t);
      expect(ref.tested).toBeGreaterThan(100);
      expect(runCpu(t)).toEqual(ref);
    }
  });

  it('plans 960 classes, covering the bit range exactly once', () => {
    const p = 1_000_003;
    expect(classesFor(p)).toHaveLength(960);
    const tasks = [...plan(p, 40, 41, 1 << 30)];
    expect(tasks).toHaveLength(960);
    const total = tasks.reduce((s, t) => s + t.n, 0);
    const expected = Number(((1n << 41n) - (1n << 40n)) / (2n * BigInt(p))) * 960 / CLASSES;
    expect(Math.abs(total - expected) / expected).toBeLessThan(0.01);
    for (const t of tasks) {
      const first = BigInt(t.q0), last = first + BigInt(t.n - 1) * BigInt(t.step);
      expect(first >= 1n << 40n && last < 1n << 41n).toBe(true);
      expect(checkTask({ p: t.p, q0: t.q0, step: t.step, n: t.n })).toBeTruthy();
    }
  });

  it('refuses malformed tasks', () => {
    const good = plan(1_000_003, 60, 61).next().value!;
    expect(() => checkTask({ ...good, q0: String(BigInt(good.q0) + 2n) })).toThrow();
    expect(() => checkTask({ ...good, step: '12' })).toThrow();
    expect(() => checkTask({ ...good, n: 0 })).toThrow();
    expect(() => checkTask({ ...good, q0: '1e30' })).toThrow();
  });
});

describe('the reviewed runtime file', () => {
  it('matches the sha256 pinned in @pagewatt/spec, so browsers accept it', async () => {
    const { createHash } = await import('node:crypto');
    const { readFileSync } = await import('node:fs');
    const { TRIAL_FACTOR } = await import('@pagewatt/spec');
    const file = readFileSync(new URL(`../runtime/${TRIAL_FACTOR.files.module}`, import.meta.url));
    expect(createHash('sha256').update(file).digest('hex')).toBe(TRIAL_FACTOR.files.sha256[TRIAL_FACTOR.files.module]);
  });
});

describe('result lines', () => {
  // Three no-factor lines that a GIMPS participant published on mersenneforum.org (Dec 2026), from another
  // program: the builder must give the same checksums. The AID was already spent when it was published.
  const sample = (bitlo: number, timestamp: string) => tfResultLine({
    exponent: 270037489, bitlo, bithi: bitlo + 1, factors: [], rangecomplete: true,
    program: { name: 'mfakto', version: '0.16.0-beta.5', kernel: 'cl_barrett32_87_gs_2' }, timestamp,
    user: 'kriesel', computer: 'martinella-IrisXeIGP', aid: '38927E08718264B20D0264CF4349B712', os: { os: 'Windows', architecture: 'x86_64' }
  });
  it('reproduces published checksums and line format', () => {
    expect(sample(77, '2026-12-06 11:09:12')).toBe('{"exponent":270037489, "worktype":"TF", "status":"NF", "bitlo":77, "bithi":78, "rangecomplete":true, "program":{"name":"mfakto", "version":"0.16.0-beta.5", "kernel":"cl_barrett32_87_gs_2"}, "timestamp":"2026-12-06 11:09:12", "user":"kriesel", "computer":"martinella-IrisXeIGP", "aid":"38927E08718264B20D0264CF4349B712", "os":{"os": "Windows", "architecture": "x86_64"}, "checksum":{"version":1, "checksum":"61FC03BD"}}');
    expect(sample(78, '2026-12-08 02:04:38')).toContain('"checksum":"D9E8BBF0"');
    expect(sample(79, '2026-12-11 09:46:35')).toContain('"checksum":"888C2005"');
  });
  it('lists factors in ascending order and marks the status F', () => {
    const line = tfResultLine({ exponent: 67, bitlo: 39, bithi: 40, factors: ['761838257287'], rangecomplete: true,
      program: { name: 'PageWatt', version: '1.1.0', kernel: 'wgsl_mont96_sieve16' }, timestamp: utcTimestamp(new Date(0)), os: { os: 'Browser', architecture: 'WebGPU' } });
    expect(JSON.parse(line)).toMatchObject({ status: 'F', factors: ['761838257287'], program: { name: 'PageWatt' }, timestamp: '1970-01-01 00:00:00' });
  });
});
