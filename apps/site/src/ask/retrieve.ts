// "Ask the docs": finding the passages that answer a question. Runs in the visitor's browser (and in the
// tests). Two scores, combined: BM25 over words (always available, no download) and the cosine similarity
// of MiniLM embeddings (the passages' vectors were computed at build time; the question is embedded on
// the device once the visitor starts the assistant).

import type { Passage } from './chunk.ts';

/** The file the build writes (dist/ask/index.json). */
export interface AskIndex {
  v: 1;
  /** sha256 of the embedding model (packages/spec/examples/embed-minilm.job.json), or "" without vectors. */
  model: string;
  dims: number;
  passages: Passage[];
  /**
   * One vector per passage, unit length, quantized to int8 with one scale per vector, base64.
   * Empty string for a passage without a vector (the build could not embed it): BM25 only.
   */
  vectors: string[];
  scales: number[];
}

const STOP = new Set(('a an the and or of to in on at by for with from as is are was were be been it its this that these those ' +
  'i you we they he she my your our their me us them do does did can could should would will shall may might must ' +
  'how what when where which who whom why there here not no yes if then than so into out up about over also only just ' +
  'have has had get got any all some each every more most other such own same very too please tell explain').split(' '));

/** Lowercase words of 2+ letters, stop words out, a light English plural/verb ending stripped. */
export function tokens(s: string): string[] {
  return (s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').match(/[a-z0-9]+/g) ?? [])
    .filter(w => w.length > 1 && !STOP.has(w))
    .map(stem);
}
function stem(w: string): string {
  if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
  if (w.length > 4 && /(ches|shes|sses|xes)$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !/(ss|us|is)$/.test(w)) return w.slice(0, -1);
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2);
  return w;
}

/** BM25 statistics over the passages (title and section count as part of the text). */
export class Bm25 {
  private docs: Map<string, number>[];
  private lengths: number[];
  private avg: number;
  private df = new Map<string, number>();
  constructor(passages: Passage[], private k1 = 1.2, private b = 0.75) {
    this.docs = passages.map(p => {
      const tf = new Map<string, number>();
      // The title and section weigh twice: a question naming a page's subject should find that page.
      for (const t of [...tokens(`${p.title} ${p.section}`), ...tokens(`${p.title} ${p.section}`), ...tokens(p.text)]) tf.set(t, (tf.get(t) ?? 0) + 1);
      return tf;
    });
    this.lengths = this.docs.map(d => [...d.values()].reduce((a, b) => a + b, 0));
    this.avg = this.lengths.reduce((a, b) => a + b, 0) / Math.max(1, this.lengths.length);
    for (const d of this.docs) for (const t of d.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
  }
  scores(query: string): Float32Array {
    const n = this.docs.length;
    const out = new Float32Array(n);
    for (const t of new Set(tokens(query))) {
      const df = this.df.get(t);
      if (!df) continue;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      for (let i = 0; i < n; i++) {
        const f = this.docs[i]!.get(t);
        if (!f) continue;
        out[i]! += idf * (f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + this.b * this.lengths[i]! / this.avg));
      }
    }
    return out;
  }
}

// ---- Vectors ----

/** Unit vector → int8 + scale (what the build stores). */
export function quantize(v: ArrayLike<number>): { q: Int8Array; scale: number } {
  let max = 0;
  for (let i = 0; i < v.length; i++) max = Math.max(max, Math.abs(v[i]!));
  const scale = max / 127 || 1;
  const q = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++) q[i] = Math.round(v[i]! / scale);
  return { q, scale };
}

export function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/** The stored vectors back to floats (unit length again); null where a passage has none. */
export function decodeVectors(index: AskIndex): (Float32Array | null)[] {
  return index.vectors.map((b64, i) => {
    if (!b64) return null;
    const bin = atob(b64);
    const v = new Float32Array(bin.length);
    const scale = index.scales[i] ?? 1;
    for (let j = 0; j < bin.length; j++) v[j] = ((bin.charCodeAt(j) << 24) >> 24) * scale; // byte → signed
    return unit(v);
  });
}

export function unit(v: Float32Array): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return v.map(x => x / n);
}
export function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

// ---- Ranking ----

export interface Hit { index: number; score: number; bm25: number; cosine: number | null }

/** Cosine below this, and no shared word: the passage is not about the question. */
export const MIN_COSINE = 0.3;

/**
 * Top passages for a question. BM25 is scaled by the best BM25 score of this question (0…1); with a question
 * vector, the final score is 0.65 × cosine + 0.35 × scaled BM25, else scaled BM25 alone. At most `perPage`
 * passages from one page, so the answer can draw on several pages.
 */
export function rank(bm25: Float32Array, vectors: (Float32Array | null)[] | null, query: Float32Array | null, k = 5, perPage = 2, urls?: string[]): Hit[] {
  let best = 0;
  for (const s of bm25) best = Math.max(best, s);
  const hits: Hit[] = [];
  for (let i = 0; i < bm25.length; i++) {
    const b = best > 0 ? bm25[i]! / best : 0;
    const v = query && vectors ? vectors[i] : null;
    const cosine = v ? dot(query!, v) : null;
    const score = cosine === null ? (query && vectors ? 0.35 * b : b) : 0.65 * cosine + 0.35 * b;
    if (b === 0 && (cosine === null || cosine < MIN_COSINE)) continue;
    hits.push({ index: i, score, bm25: b, cosine });
  }
  hits.sort((a, b) => b.score - a.score);
  if (!urls) return hits.slice(0, k);
  const count = new Map<string, number>();
  const out: Hit[] = [];
  for (const h of hits) {
    const page = urls[h.index]!.split('#')[0]!;
    const c = count.get(page) ?? 0;
    if (c >= perPage) continue;
    count.set(page, c + 1);
    out.push(h);
    if (out.length === k) break;
  }
  return out;
}
