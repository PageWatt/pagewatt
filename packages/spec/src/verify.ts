// Comparing two results for the same task (duplicates, known answers). SPEC.md §6.
//
// Tolerances, measured in Dec 2026 (MiniLM, 64 passages): the fp32 (GPU) and q8 (CPU) builds of the
// same model agree at cosine ≥ 0.977; random vectors score ~0 and a vector copied from another
// passage at most 0.76. Text from different builds can legitimately differ (opus-mt: 1 sentence in
// 10), so text is only compared between results from the same backend.

import type { JobSpec, OutputKind } from './index.ts';
import { captionDistance, charErrorRate } from './image.ts';

/** Default tolerance per output kind, used when the job's verification.tolerance is not set. */
export const DEFAULT_TOLERANCE: Record<OutputKind, number> = {
  embedding: 0.05, // 1 − cosine similarity
  text: 0.1, // word error rate
  json: 0.05, // absolute difference on every number; strings must match
  image: 0, // size only (pixels differ between GPUs)
  audio: 0 // sampling rate and length only
};

/** Kinds whose results only compare between the same backend (GPU vs GPU, CPU vs CPU). */
export const SAME_BACKEND_ONLY = new Set<OutputKind>(['text', 'json', 'image', 'audio']);

/**
 * Characters of scripts written without spaces between words (Chinese, Japanese kana and kanji, and
 * the long-vowel mark ー). Each one counts as a word, so a "word" error rate over them is a character
 * error rate, and crowd votes and duplicate checks work character by character.
 */
const NO_SPACE = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\u30FC]/u;
const NO_SPACE_ALL = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\u30FC]/gu;

/**
 * Lowercases, drops punctuation and splits into words. Keeps letters, combining marks (Hindi, Bengali,
 * Arabic vowel signs) and digits in any script; Chinese and Japanese characters are one word each.
 * Unicode NFKC first, so full-width forms and composed/decomposed accents compare equal.
 */
export function normalizeWords(s: string): string[] {
  return s.normalize('NFKC').toLowerCase().replace(/[’']/g, '').replace(NO_SPACE_ALL, ' $& ')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);
}

/** Does the text contain a script written without spaces (Chinese, Japanese)? */
export function hasNoSpaceScript(s: string): boolean {
  return NO_SPACE.test(s);
}

/**
 * Splits a transcript into written words: on spaces, and Chinese / Japanese runs into single
 * characters (punctuation stays attached to its character). joinWords puts them back together.
 */
export function splitWords(text: string): string[] {
  const out: string[] = [];
  for (const w of text.split(/\s+/)) {
    if (!w) continue;
    if (!NO_SPACE.test(w)) { out.push(w); continue; }
    for (const m of w.matchAll(/[^\p{L}\p{N}]*[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\u30FC][^\p{L}\p{N}]*|(?:(?![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\u30FC])[\s\S])+/gu)) out.push(m[0]);
  }
  return out;
}

/** Joins written words with spaces, except next to a Chinese / Japanese character (those scripts use none). */
export function joinWords(words: string[]): string {
  let out = '';
  for (const w of words) {
    if (!w) continue;
    const last = out.match(/[\p{L}\p{N}](?=[^\p{L}\p{N}]*$)/u)?.[0];
    const first = w.match(/[\p{L}\p{N}]/u)?.[0];
    out += out && !((last && NO_SPACE.test(last)) || (first && NO_SPACE.test(first))) ? ' ' + w : w;
  }
  return out;
}

/**
 * A transcript stuck in a loop, a known Whisper failure: the same 1 to 4 words repeated 5 or more
 * times in a row (6 for a single word). Such output is rejected, never stored.
 */
export function isRunaway(text: string): boolean {
  const w = normalizeWords(text);
  for (let n = 1; n <= 4; n++) {
    const need = n === 1 ? 6 : 5;
    for (let i = 0; i + n * need <= w.length; i++) {
      let k = 1;
      while (i + (k + 1) * n <= w.length && w.slice(i + k * n, i + (k + 1) * n).every((x, j) => x === w[i + j])) k++;
      if (k >= need) return true;
    }
  }
  return false;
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

function flatten(x: unknown, out: number[] = []): number[] | null {
  if (typeof x === 'number') { out.push(x); return out; }
  if (!Array.isArray(x)) return null;
  for (const y of x) if (flatten(y, out) === null) return null;
  return out;
}

export function cosine(a: number[], b: number[]): number {
  let d = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) { d += a[i]! * b[i]!; x += a[i]! ** 2; y += b[i]! ** 2; }
  return x === 0 || y === 0 ? 0 : d / Math.sqrt(x * y);
}

function deepClose(a: unknown, b: unknown, tol: number): boolean {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= tol;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((v, i) => deepClose(v, (b as unknown[])[i], tol));
  const ka = Object.keys(a).sort(), kb = Object.keys(b as object).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && deepClose((a as any)[k], (b as any)[k], tol));
}

/** How two text results are compared: word error rate (default), character error rate (OCR), caption word overlap (alt text). */
export type TextMetric = 'wer' | 'cer' | 'caption';

/** The text metric a job's results are compared with. */
export function textMetric(job: Pick<JobSpec, 'preset'>): TextMetric {
  return job.preset === 'ocr' ? 'cer' : job.preset === 'alt-text' ? 'caption' : 'wer';
}

const TEXT_DISTANCE: Record<TextMetric, (a: string, b: string) => number> = { wer: wordErrorRate, cer: charErrorRate, caption: captionDistance };

/** Do two results for the same task agree? */
export function sameResult(kind: OutputKind, a: unknown, b: unknown, tolerance = DEFAULT_TOLERANCE[kind], metric: TextMetric = 'wer'): boolean {
  switch (kind) {
    case 'embedding': {
      const x = flatten(a), y = flatten(b);
      return !!x && !!y && x.length === y.length && x.length > 0 && 1 - cosine(x, y) <= tolerance;
    }
    case 'text':
      return typeof a === 'string' && typeof b === 'string' && TEXT_DISTANCE[metric](a, b) <= tolerance;
    case 'json':
      return deepClose(a, b, tolerance);
    case 'image':
    case 'audio': {
      const pick = (o: any) => (o && typeof o === 'object' ? [o.type, o.width, o.height, o.sampling_rate, typeof o.wav === 'string' ? Math.round(o.wav.length / 1000) : undefined] : null);
      return JSON.stringify(pick(a)) === JSON.stringify(pick(b)) && pick(a) !== null;
    }
  }
}
