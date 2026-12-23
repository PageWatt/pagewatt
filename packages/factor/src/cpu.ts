// The GPU kernel's algorithm in plain JavaScript, limb for limb (3 × 32-bit Montgomery arithmetic). It runs
// trial factoring on devices without WebGPU, and lets the kernel's logic be tested in Node: kernel.ts is a
// line-by-line translation of this file.

import { type FactorResult, type FactorTask, sieveTable } from './plan.ts';

type L3 = [number, number, number];

/** Full 32×32 → 64-bit product as [lo, hi], from 16-bit halves (as in WGSL, which has no 64-bit integers). */
export function mul64(a: number, b: number): [number, number] {
  const al = a & 0xffff, ah = a >>> 16, bl = b & 0xffff, bh = b >>> 16;
  const ll = al * bl, lh = al * bh, hl = ah * bl, hh = ah * bh;
  const mid = (ll >>> 16) + (lh & 0xffff) + (hl & 0xffff);
  return [Math.imul(a, b) >>> 0, (hh + (lh >>> 16) + (hl >>> 16) + (mid >>> 16)) >>> 0];
}

/** t + x·y + c as [lo, hi]; never overflows 64 bits. */
function mac(t: number, x: number, y: number, c: number): [number, number] {
  const [lo, hi] = mul64(x, y);
  const s = (lo + t) >>> 0, c1 = s < t ? 1 : 0;
  const s2 = (s + c) >>> 0, c2 = s2 < c ? 1 : 0;
  return [s2, (hi + c1 + c2) >>> 0];
}

function geq(a: L3, b: L3): boolean {
  for (let i = 2; i >= 0; i--) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return true;
}
function sub(a: L3, b: L3): L3 {
  const r0 = (a[0] - b[0]) >>> 0, br0 = a[0] < b[0] ? 1 : 0;
  const t1 = (a[1] - b[1]) >>> 0, br1a = a[1] < b[1] ? 1 : 0;
  const r1 = (t1 - br0) >>> 0, br1 = br1a | (t1 < br0 ? 1 : 0);
  const r2 = (a[2] - b[2] - br1) >>> 0;
  return [r0, r1, r2];
}
/** 2x mod q, for x < q < 2^95. */
function dbl(x: L3, q: L3): L3 {
  const r: L3 = [(x[0] << 1) >>> 0, ((x[1] << 1) | (x[0] >>> 31)) >>> 0, ((x[2] << 1) | (x[1] >>> 31)) >>> 0];
  return geq(r, q) ? sub(r, q) : r;
}

/** Montgomery product a·b·2^−96 mod q (CIOS, 3 limbs). qinv = −q^−1 mod 2^32. */
export function montmul(a: L3, b: L3, q: L3, qinv: number): L3 {
  const T = [0, 0, 0, 0, 0];
  for (let i = 0; i < 3; i++) {
    let C = 0;
    for (let j = 0; j < 3; j++) { const [lo, hi] = mac(T[j]!, a[j]!, b[i]!, C); T[j] = lo; C = hi; }
    const s = (T[3]! + C) >>> 0; T[4] = s < C ? 1 : 0; T[3] = s;
    const m = Math.imul(T[0]!, qinv) >>> 0;
    C = mac(T[0]!, m, q[0], 0)[1];
    for (let j = 1; j < 3; j++) { const [lo, hi] = mac(T[j]!, m, q[j]!, C); T[j - 1] = lo; C = hi; }
    const s2 = (T[3]! + C) >>> 0; T[2] = s2; T[3] = (T[4]! + (s2 < C ? 1 : 0)) >>> 0;
  }
  const r: L3 = [T[0]!, T[1]!, T[2]!];
  return T[3] !== 0 || geq(r, q) ? sub(r, q) : r;
}

export function negInv32(q0: number): number {
  let inv = q0; // correct to 3 bits for odd q0; each Newton step doubles that
  for (let i = 0; i < 4; i++) inv = Math.imul(inv, (2 - Math.imul(q0, inv)) >>> 0) >>> 0;
  return (0 - inv) >>> 0;
}

/** 2^p·2^96 mod q in Montgomery form, and whether 2^p ≡ 1 (mod q). */
export function powTest(p: number, q: L3): { x: L3; one: boolean } {
  const qinv = negInv32(q[0]);
  let one: L3 = [1, 0, 0];
  for (let i = 0; i < 96; i++) one = dbl(one, q); // 2^96 mod q = Montgomery form of 1
  // The five leading bits of p (16 … 31) by doubling, which is cheaper than five squarings; the rest bit by bit.
  const top = 31 - Math.clz32(p);
  let x = one;
  for (let i = p >>> (top - 4); i > 0; i--) x = dbl(x, q);
  for (let b = top - 5; b >= 0; b--) {
    x = montmul(x, x, q, qinv);
    if ((p >>> b) & 1) x = dbl(x, q);
  }
  return { x, one: x[0] === one[0] && x[1] === one[1] && x[2] === one[2] };
}

export const toL3 = (v: bigint): L3 => [Number(v & 0xffffffffn), Number((v >> 32n) & 0xffffffffn), Number(v >> 64n)];
export const fromL3 = (l: L3): bigint => BigInt(l[0]) | (BigInt(l[1]) << 32n) | (BigInt(l[2]) << 64n);

/** Runs a task on the CPU, with the same sieve and checksum as the kernel. */
export function runCpu(t: FactorTask): FactorResult {
  const sieve = sieveTable(t), q0 = BigInt(t.q0), step = BigInt(t.step);
  const factors: string[] = [];
  let tested = 0, check = 0;
  for (let i = 0; i < t.n; i++) {
    let skip = false;
    for (let s = 0; s < sieve.length && !skip; s += 2) skip = i % sieve[s]! === sieve[s + 1]!;
    if (skip) continue;
    const q = q0 + BigInt(i) * step;
    const { x, one } = powTest(t.p, toL3(q));
    tested++;
    check = (check + x[0]) >>> 0;
    if (one) factors.push(String(q));
  }
  return { factors, tested, check };
}
