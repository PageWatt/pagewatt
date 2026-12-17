// Quality helpers used by the bench (and later by verification).

/** Lowercases, drops punctuation and splits into words. Keeps letters and digits in any script. */
export function normalizeWords(s: string): string[] {
  return s.toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

/** Word error rate: word-level edit distance divided by the reference length. 0 is perfect. */
export function wordErrorRate(reference: string, hypothesis: string): number {
  const r = normalizeWords(reference), h = normalizeWords(hypothesis);
  if (r.length === 0) return h.length === 0 ? 0 : 1;
  let prev = Array.from({ length: h.length + 1 }, (_, j) => j);
  for (let i = 1; i <= r.length; i++) {
    const cur = [i];
    for (let j = 1; j <= h.length; j++) {
      const sub = prev[j - 1]! + (r[i - 1] === h[j - 1] ? 0 : 1);
      cur.push(Math.min(sub, prev[j]! + 1, cur[j - 1]! + 1));
    }
    prev = cur;
  }
  return prev[h.length]! / r.length;
}
