// Crowd voting for transcripts (ROVER-style). SPEC.md §6.3.
//
// Several browsers transcribe the same chunk, ideally with different models. Their word sequences
// are aligned into one word network by dynamic programming, then each slot is decided by a weighted
// vote. The result is a consensus transcript with a confidence per word, and an agreement score per
// contributor: a contributor far from the consensus is an outlier (broken model, or cheating).
// Pure functions, no dependencies.

import { hasNoSpaceScript, joinWords, normalizeWords, splitWords } from './verify.ts';

/** One transcript of a chunk, from one contributor. */
export interface Hypothesis {
  text: string;
  /** Vote weight: the model's measured quality (e.g. 1 − WER). Default 1. */
  weight?: number;
}

export interface ConsensusWord {
  /** The word as written by the best-weighted contributor that chose it (case, punctuation). */
  word: string;
  /** Normalized form used for voting. */
  key: string;
  /** Share of the total vote weight behind this word, 0..1. */
  confidence: number;
  /** Other words proposed for this slot, with their share of the vote. */
  alternatives: Array<{ word: string; confidence: number }>;
  /** Set by timeWords: seconds from the start of the audio. */
  start?: number;
  end?: number;
}

export interface Consensus {
  words: ConsensusWord[];
  text: string;
  /** Per hypothesis, in input order: word error rate against the consensus (0 = identical). */
  distance: number[];
  /** Per hypothesis: its word count divided by the consensus's (1 = same length). */
  lengthRatio: number[];
}

export interface ConsensusOptions {
  /** Weight given to "no word here" relative to a word vote. 1 = plain majority. Default 1. */
  nullWeight?: number;
  /**
   * Known words from the page's public text (normalized keys). A candidate in it gains this share of
   * the total weight, so a vote between near-equal spellings goes to the one the page uses. Default 0.
   */
  vocabulary?: Set<string>;
  vocabularyBoost?: number;
}

interface Token { word: string; key: string }

/**
 * Splits a transcript into tokens, keeping the written form and a normalized key. Chinese and
 * Japanese characters are one token each (splitWords), so votes there are per character.
 */
export function tokenize(text: string): Token[] {
  const out: Token[] = [];
  for (const word of splitWords(text)) {
    const key = normalizeWords(word).join('');
    if (key) out.push({ word, key });
  }
  return out;
}

/** A slot of the word network: what each hypothesis put there (null = nothing). */
type Slot = Array<Token | null>;

/**
 * Aligns tokens against the network (minimum edit cost) and adds them as one more column.
 * Matching a slot that already holds the same key costs 0, any other word 1; a word with no slot
 * opens a new slot (cost 1); a slot with no word gets null (cost 1, or 0.5 if others skipped it too).
 */
function addToNetwork(net: Slot[], tokens: Token[], column: number): Slot[] {
  const n = net.length, m = tokens.length;
  const cost = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  const move = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1)); // 0 diag, 1 skip slot, 2 new slot
  const skipCost = (s: Slot) => (s.some(t => t === null) ? 0.5 : 1);
  const subCost = (s: Slot, t: Token) => (s.some(x => x?.key === t.key) ? 0 : 1);
  for (let i = 1; i <= n; i++) { cost[i]![0] = cost[i - 1]![0]! + skipCost(net[i - 1]!); move[i]![0] = 1; }
  for (let j = 1; j <= m; j++) { cost[0]![j] = j; move[0]![j] = 2; }
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const d = cost[i - 1]![j - 1]! + subCost(net[i - 1]!, tokens[j - 1]!);
      const s = cost[i - 1]![j]! + skipCost(net[i - 1]!);
      const w = cost[i]![j - 1]! + 1;
      if (d <= s && d <= w) { cost[i]![j] = d; move[i]![j] = 0; }
      else if (s <= w) { cost[i]![j] = s; move[i]![j] = 1; }
      else { cost[i]![j] = w; move[i]![j] = 2; }
    }
  }
  const out: Slot[] = [];
  let i = n, j = m;
  while (i > 0 || j > 0) {
    const mv = move[i]![j]!;
    if (i > 0 && j > 0 && mv === 0) { out.push([...net[i - 1]!, tokens[j - 1]!]); i--; j--; }
    else if (i > 0 && (j === 0 || mv === 1)) { out.push([...net[i - 1]!, null]); i--; }
    else { const s: Slot = Array(column).fill(null); s.push(tokens[j - 1]!); out.push(s); j--; }
  }
  return out.reverse();
}

/** Word error rate between two token lists (by key). */
function tokenWer(ref: Token[], hyp: Token[]): number {
  if (ref.length === 0) return hyp.length === 0 ? 0 : 1;
  let prev = Array.from({ length: hyp.length + 1 }, (_, j) => j);
  for (let i = 1; i <= ref.length; i++) {
    const cur = [i];
    for (let j = 1; j <= hyp.length; j++) cur.push(Math.min(prev[j - 1]! + (ref[i - 1]!.key === hyp[j - 1]!.key ? 0 : 1), prev[j]! + 1, cur[j - 1]! + 1));
    prev = cur;
  }
  return prev[hyp.length]! / ref.length;
}

/**
 * Combines several transcripts of the same audio into one. With one hypothesis, returns it with
 * confidence 1 per word. Order of inputs does not change the result except to break exact ties
 * (the heavier, then earlier, hypothesis wins).
 */
export function consensus(hyps: Hypothesis[], options: ConsensusOptions = {}): Consensus {
  const nullWeight = options.nullWeight ?? 1;
  const boost = options.vocabularyBoost ?? 0;
  const toks = hyps.map(h => tokenize(h.text));
  const weights = hyps.map(h => (h.weight === undefined ? 1 : Math.max(0, h.weight)));
  if (hyps.length === 0) return { words: [], text: '', distance: [], lengthRatio: [] };

  // Start from the medoid (closest to all others): alignment errors then cost least.
  const order = hyps.map((_, i) => i);
  const spread = order.map(i => order.reduce((s, j) => s + (i === j ? 0 : tokenWer(toks[j]!, toks[i]!) * weights[j]!), 0));
  order.sort((a, b) => spread[a]! - spread[b]! || weights[b]! - weights[a]! || a - b);

  let net: Slot[] = toks[order[0]!]!.map(t => [t]);
  for (let c = 1; c < order.length; c++) net = addToNetwork(net, toks[order[c]!]!, c);

  const total = weights.reduce((a, b) => a + b, 0) || 1;
  const words: ConsensusWord[] = [];
  for (const slot of net) {
    const votes = new Map<string, { w: number; word: string; best: number }>();
    let none = 0;
    slot.forEach((t, c) => {
      const w = weights[order[c]!]!;
      if (!t) { none += w; return; }
      const v = votes.get(t.key);
      if (!v) votes.set(t.key, { w, word: t.word, best: w });
      else { v.w += w; if (w > v.best) { v.best = w; v.word = t.word; } }
    });
    const scored = [...votes.entries()].map(([key, v]) => ({
      key, word: v.word, share: v.w / total,
      score: v.w / total + (options.vocabulary?.has(key) ? boost : 0)
    }));
    scored.sort((a, b) => b.score - a.score);
    const top = scored[0];
    if (!top || top.score <= (none * nullWeight) / total) continue;
    words.push({
      word: top.word, key: top.key, confidence: round(top.share),
      alternatives: scored.slice(1).map(s => ({ word: s.word, confidence: round(s.share) }))
    });
  }
  const consTokens = words.map(w => ({ word: w.word, key: w.key }));
  return {
    words,
    text: joinWords(words.map(w => w.word)),
    distance: toks.map(t => round(tokenWer(consTokens, t))),
    lengthRatio: toks.map(t => round(consTokens.length ? t.length / consTokens.length : t.length ? Infinity : 1))
  };
}

const round = (x: number) => Math.round(x * 1000) / 1000;

/**
 * Indexes of contributors whose transcript does not match the audio the others heard. Two signs,
 * tuned on the bench (bench/RESULTS.md, "Verification by consensus"):
 * - far from the consensus: WER against it above `floor` (0.6) and above `factor` (3) times the median;
 * - a transcript of the wrong length: under 0.6 or over 1.7 times the consensus's word count, once the
 *   consensus has at least 8 words (a half-done or padded transcript).
 * Only meaningful with 3 or more hypotheses.
 */
export function outliers(c: Consensus, floor = 0.6, factor = 3): number[] {
  if (c.distance.length < 3) return [];
  const sorted = [...c.distance].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  const long = c.words.length >= 8;
  return c.distance.flatMap((d, i) => {
    const far = d > floor && d > factor * Math.max(median, 0.02);
    const r = c.lengthRatio[i]!;
    return far || (long && (r < 0.6 || r > 1.7)) ? [i] : [];
  });
}

/**
 * Joins the transcripts of two overlapping windows. The end of `a` and the start of `b` cover the
 * same audio; the words both agree on there are the seam. The cut is made in the middle of the
 * longest agreed run, so each side keeps the words it heard with the most context.
 * `overlapShare` is the overlap's share of b's duration, used when no words agree.
 */
export function mergeOverlap(a: string, b: string, overlapShare: number): string {
  return joinWords(mergeOverlapWords(splitWords(a), splitWords(b), overlapShare));
}

/** mergeOverlap on written words (splitWords): the words kept, in order. */
export function mergeOverlapWords(ta: string[], tb: string[], overlapShare: number): string[] {
  if (ta.length === 0) return tb;
  if (tb.length === 0) return ta;
  const ka = ta.map(w => normalizeWords(w).join('')), kb = tb.map(w => normalizeWords(w).join(''));
  // Search only where the overlap can be: the last/first words, with generous margin.
  const span = Math.max(4, Math.ceil(tb.length * overlapShare * 1.6) + 2);
  const a0 = Math.max(0, ta.length - span), bEnd = Math.min(tb.length, span);
  let best = 0, bestI = -1, bestJ = -1;
  for (let i = a0; i < ta.length; i++) {
    for (let j = 0; j < bEnd; j++) {
      let k = 0;
      while (i + k < ta.length && j + k < bEnd && ka[i + k] && ka[i + k] === kb[j + k]) k++;
      if (k > best) { best = k; bestI = i; bestJ = j; }
    }
  }
  // Chinese / Japanese tokens are single characters: a seam needs a longer agreed run there.
  const cjk = hasNoSpaceScript(ka[bestI] ?? '');
  if (best >= (cjk ? 4 : 2) || (!cjk && best === 1 && (ka[bestI]?.length ?? 0) >= 4)) {
    const mid = Math.floor(best / 2);
    return [...ta.slice(0, bestI + mid), ...tb.slice(bestJ + mid)];
  }
  // No agreement: drop b's words that fall in the overlap, by duration.
  return [...ta, ...tb.slice(Math.round(tb.length * overlapShare))];
}

/** Spreads a chunk's time range over its words, by length (approximate word timestamps). */
export function timeWords(words: ConsensusWord[], start: number, end: number): ConsensusWord[] {
  const len = words.reduce((s, w) => s + w.word.length + 1, 0) || 1;
  let t = start;
  return words.map(w => {
    const d = ((end - start) * (w.word.length + 1)) / len;
    const out = { ...w, start: round(t), end: round(t + d) };
    t += d;
    return out;
  });
}
