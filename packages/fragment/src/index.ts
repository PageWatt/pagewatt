// @pagewatt/fragment: the customer side of the fragmented privacy level (SPEC.md §6.5).
//
//   const { inputs, key } = fragmentDocs(docs, { maxChars: 400, entities: ['Acme'] });
//   // send `inputs` as the job's inputs (privacy "fragmented"); keep `key` on your side
//   const restored = restore(key, results);      // results: [{ ref, output }] from the platform
//
// Partial privacy, not encryption: contributors read pseudonymized fragments. See the docs for limits.

import { pseudonymize, restoreText, newMapping, type Mapping, type PseudoOptions } from './pseudonymize.ts';

export { pseudonymize, restoreText, newMapping, type Mapping, type PseudoOptions, type Kind } from './pseudonymize.ts';

export const FORMAT = 'pagewatt/pseudo@1' as const;

export interface Doc { id: string; text: string }

export interface FragmentOptions extends PseudoOptions {
  /** Longest fragment in characters (default 400, at most 2000). */
  maxChars?: number;
}

/** Everything needed to put results back together. Never send it anywhere: it holds the real values. */
export interface FragmentKey {
  format: typeof FORMAT;
  docs: Array<{ id: string; map: Mapping; refs: string[] }>;
}

/** Splits text into pieces of at most maxChars, at sentence ends when possible, else at spaces. */
export function split(text: string, maxChars: number): string[] {
  const sentences = text.replace(/\s+/g, ' ').trim().split(/(?<=[.!?…])\s+/).filter(Boolean);
  const out: string[] = [];
  let cur = '';
  const push = () => { if (cur) out.push(cur); cur = ''; };
  for (const s of sentences) {
    if (s.length > maxChars) {
      push();
      let rest = s;
      while (rest.length > maxChars) {
        let cut = rest.lastIndexOf(' ', maxChars);
        if (cut <= 0) cut = maxChars;
        out.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
      }
      cur = rest;
      continue;
    }
    if (cur && cur.length + 1 + s.length > maxChars) push();
    cur = cur ? `${cur} ${s}` : s;
  }
  push();
  return out;
}

const randomRef = () => {
  const b = new Uint8Array(9);
  crypto.getRandomValues(b);
  return Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
};

function shuffle<T>(a: T[]): T[] {
  for (let i = a.length - 1; i > 0; i--) {
    const r = new Uint32Array(1); crypto.getRandomValues(r);
    const j = r[0]! % (i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/**
 * Pseudonymizes each document (one mapping per document), cuts it into fragments and interleaves the
 * fragments of all documents: in input order, two fragments of one document are as far apart as there
 * are documents still in play, so a lease of consecutive tasks rarely holds two of them. Refs are random.
 */
export function fragmentDocs(docs: Doc[], opts: FragmentOptions = {}): { inputs: Array<{ ref: string; input: string }>; key: FragmentKey } {
  const maxChars = Math.min(Math.max(opts.maxChars ?? 400, 40), 2000);
  const key: FragmentKey = { format: FORMAT, docs: [] };
  const pieces: Array<Array<{ ref: string; input: string }>> = [];
  for (const d of docs) {
    const { text, map } = pseudonymize(d.text, opts, newMapping());
    const parts = split(text, maxChars).map(input => ({ ref: randomRef(), input }));
    key.docs.push({ id: d.id, map, refs: parts.map(p => p.ref) });
    pieces.push(parts);
  }
  const order = shuffle(pieces.map((_, i) => i));
  const inputs: Array<{ ref: string; input: string }> = [];
  for (let round = 0; inputs.length < pieces.reduce((s, p) => s + p.length, 0); round++)
    for (const i of order) { const p = pieces[i]![round]; if (p) inputs.push(p); }
  return { inputs, key };
}

/** Smallest distance in input order between two fragments of the same document (Infinity if none share one). */
export function spacing(inputs: Array<{ ref: string }>, key: FragmentKey): number {
  const docOf = new Map<string, number>();
  key.docs.forEach((d, i) => d.refs.forEach(r => docOf.set(r, i)));
  const lastAt = new Map<number, number>();
  let min = Infinity;
  inputs.forEach((x, pos) => {
    const d = docOf.get(x.ref);
    if (d === undefined) return;
    const prev = lastAt.get(d);
    if (prev !== undefined) min = Math.min(min, pos - prev);
    lastAt.set(d, pos);
  });
  return min;
}

/** Restores one output: placeholders in strings (also inside JSON) get their real values back. */
export function restoreValue(v: unknown, map: Mapping): unknown {
  if (typeof v === 'string') return restoreText(v, map);
  if (Array.isArray(v)) return v.every(x => typeof x === 'number') ? v : v.map(x => restoreValue(x, map));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, restoreValue(x, map)]));
  return v;
}

/**
 * Puts results back per document, in the document's order. `text` joins string outputs (translations,
 * summaries); `outputs` keeps one restored output per fragment (null when missing).
 */
export function restore(key: FragmentKey, results: Array<{ ref: string; output: unknown }>): Array<{ id: string; outputs: unknown[]; text: string | null; missing: number }> {
  const byRef = new Map(results.map(r => [r.ref, r.output]));
  return key.docs.map(d => {
    const outputs = d.refs.map(r => byRef.has(r) ? restoreValue(byRef.get(r), d.map) : null);
    const strings = outputs.every(o => typeof o === 'string' || o === null);
    return { id: d.id, outputs, text: strings ? outputs.filter(o => o !== null).join(' ') : null, missing: outputs.filter(o => o === null).length };
  });
}
