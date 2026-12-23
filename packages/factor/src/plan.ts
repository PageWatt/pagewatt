// Trial factoring of Mersenne numbers, as done for the Great Internet Mersenne Prime Search (GIMPS).
//
// A factor q of M(p) = 2^p − 1 (p prime) has the form q = 2kp + 1 with q ≡ ±1 (mod 8). Trial factoring
// tests every such q in a bit range [2^lo, 2^hi) by computing 2^p mod q: q divides M(p) exactly when the
// result is 1. Candidates are split into 4620 classes by k mod 4620 (4620 = 4·3·5·7·11); only the 960
// classes whose q is ≡ ±1 (mod 8) and not divisible by 3, 5, 7 or 11 can hold a prime factor. Each class
// is then cut into pieces of at most PIECE candidates: one piece is one PageWatt task.
//
// Every candidate of a piece is q = q0 + i·step (i = 0 … n−1, step = 2p·4620). Before testing, a
// candidate divisible by one of SIEVE_PRIMES (every prime from 13 to 65,521) is skipped: it can't be a
// prime factor, and about three candidates in four go this way. The GPU kernel, the
// CPU port and the BigInt reference all apply exactly this rule, so they test exactly the same numbers.

export const CLASSES = 4620;
/** Largest number sieved by: candidates divisible by a prime below it are skipped. */
export const SIEVE_LIMIT = 1 << 16;
/** The primes from 13 to 65,521 (6,537 of them), by the sieve of Eratosthenes. */
export const SIEVE_PRIMES: readonly number[] = (() => {
  const composite = new Uint8Array(SIEVE_LIMIT), out: number[] = [];
  for (let n = 2; n < SIEVE_LIMIT; n++) {
    if (composite[n]) continue;
    if (n >= 13) out.push(n);
    for (let m = n * n; m < SIEVE_LIMIT; m += n) composite[m] = 1;
  }
  return out;
})();
/** In sieveTable: this prime never divides a candidate of the task. */
export const NEVER = 0xffffffff;
/** Candidates per task at most: a few seconds on an Iris Xe laptop GPU at a 30% cap (see bench/RESULTS.md for the measured speed). */
export const PIECE = 1 << 27;
/** Largest supported bit level: q < 2^95 keeps 2x < 2^96 in the 3-limb arithmetic. */
export const MAX_BITS = 95;

/** One task: candidates q = q0 + i·step for i in [0, n). Numbers as decimal strings (JSON-safe). */
export interface FactorTask { p: number; q0: string; step: string; n: number }
/** The result of a task. `check` is the sum, mod 2^32, of the low 32 bits of 2^p·2^96 mod q over every
 * tested q: two honest runs of the same task always give the same value, so duplicates can be compared
 * even when no factor is found. */
export interface FactorResult { factors: string[]; tested: number; check: number }

export function isPrime(n: number): boolean {
  if (n < 2 || n % 2 === 0) return n === 2;
  for (let d = 3; d * d <= n; d += 2) if (n % d === 0) return false;
  return true;
}

/** The classes c (k ≡ c mod 4620) that can hold a factor of M(p). 960 of them for p > 11. */
export function classesFor(p: number): number[] {
  const out: number[] = [];
  const P = BigInt(p);
  for (let c = 0; c < CLASSES; c++) {
    const q = 2n * BigInt(c) * P + 1n;
    const m8 = Number(q % 8n);
    if (m8 !== 1 && m8 !== 7) continue;
    if ([3n, 5n, 7n, 11n].some(r => q % r === 0n)) continue;
    out.push(c);
  }
  return out;
}

/** Every task that covers trial factoring of M(p) from 2^lo to 2^hi, class by class. */
export function* plan(p: number, lo: number, hi: number, piece = PIECE): Generator<FactorTask & { cls: number }> {
  if (!isPrime(p) || p < 1000) throw new Error('p must be a prime of at least 1000');
  if (!(Number.isInteger(lo) && Number.isInteger(hi) && 32 <= lo && lo < hi && hi <= MAX_BITS)) throw new Error(`bit levels must satisfy 32 ≤ lo < hi ≤ ${MAX_BITS}`);
  const P = BigInt(p), step = 2n * P * BigInt(CLASSES);
  const kmin = ((1n << BigInt(lo)) - 1n + 2n * P - 1n) / (2n * P); // smallest k with q ≥ 2^lo
  const kmax = ((1n << BigInt(hi)) - 2n) / (2n * P); // largest k with q < 2^hi
  for (const c of classesFor(p)) {
    const C = BigInt(c);
    let j = kmin <= C ? 0n : (kmin - C + BigInt(CLASSES) - 1n) / BigInt(CLASSES);
    const jEnd = kmax < C ? -1n : (kmax - C) / BigInt(CLASSES); // inclusive
    while (j <= jEnd) {
      const n = Number(jEnd - j + 1n < BigInt(piece) ? jEnd - j + 1n : BigInt(piece));
      yield { cls: c, p, q0: String(2n * P * (C + BigInt(CLASSES) * j) + 1n), step: String(step), n };
      j += BigInt(n);
    }
  }
}

/** Checks a task's shape before it is run (inputs come from the network). */
export function checkTask(t: unknown): FactorTask {
  const o = t as FactorTask;
  if (!o || typeof o !== 'object' || !Number.isInteger(o.p) || o.p < 1000 || o.p >= 2 ** 32 || !Number.isInteger(o.n) || o.n < 1 || o.n > PIECE
    || typeof o.q0 !== 'string' || !/^\d{1,30}$/.test(o.q0) || typeof o.step !== 'string' || !/^\d{1,20}$/.test(o.step)) throw new Error('not a trial-factoring task');
  const q0 = BigInt(o.q0), step = BigInt(o.step);
  if (step !== 2n * BigInt(o.p) * BigInt(CLASSES) || (q0 - 1n) % (2n * BigInt(o.p)) !== 0n) throw new Error('task numbers are not of the form 2kp+1');
  if (q0 <= BigInt(SIEVE_LIMIT) || q0 + BigInt(o.n - 1) * step >= 1n << BigInt(MAX_BITS)) throw new Error('task is outside the supported bit range');
  return o;
}

/** Per-task sieve table: for each sieve prime r, [r, f], where candidate i is divisible by r exactly when
 * i ≡ f (mod r); f = NEVER when r divides the step (r = p), since then no candidate is divisible by r. */
export function sieveTable(t: FactorTask): Uint32Array {
  const q0 = BigInt(t.q0), step = BigInt(t.step), out = new Uint32Array(SIEVE_PRIMES.length * 2);
  SIEVE_PRIMES.forEach((r, k) => {
    const a = Number(q0 % BigInt(r)), b = Number(step % BigInt(r));
    out[2 * k] = r;
    // q0 + i·b ≡ 0 (mod r)  ⇔  i ≡ −a·b⁻¹ (mod r)
    out[2 * k + 1] = b === 0 ? NEVER : ((r - a) % r) * inverse(b, r) % r;
  });
  return out;
}

/** b⁻¹ mod r for a prime r not dividing b (Fermat: b^(r−2)). */
function inverse(b: number, r: number): number {
  let out = 1, x = b % r, e = r - 2;
  while (e > 0) { if (e & 1) out = out * x % r; x = x * x % r; e >>= 1; }
  return out;
}

/** BigInt reference: the slow, obviously correct version the fast ones are checked against. */
export function reference(t: FactorTask): FactorResult {
  const q0 = BigInt(t.q0), step = BigInt(t.step), R = 1n << 96n, P = BigInt(t.p);
  const factors: string[] = [];
  let tested = 0, check = 0;
  for (let i = 0; i < t.n; i++) {
    const q = q0 + BigInt(i) * step;
    if (SIEVE_PRIMES.some(r => q % BigInt(r) === 0n)) continue;
    tested++;
    const x = (modpow(2n, P, q) * R) % q;
    check = (check + Number(x & 0xffffffffn)) >>> 0;
    if (x === R % q) factors.push(String(q));
  }
  return { factors, tested, check };
}

function modpow(b: bigint, e: bigint, m: bigint): bigint {
  let r = 1n;
  b %= m;
  while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; }
  return r;
}
