// Transcript output and page context. SPEC.md §10.4.
// Vocabulary from the episode's public page, a proper-noun correction pass, and the output formats
// (plain text with uncertain words marked, JSON with word confidence and times, SRT and WebVTT).

import type { ConsensusWord } from './consensus.ts';
import { normalizeWords } from './verify.ts';

/** Words from the page's public text worth trusting: names and long words, by normalized key. */
export function contextVocabulary(pageText: string): Map<string, string> {
  const vocab = new Map<string, string>();
  const words = pageText.split(/\s+/);
  for (let i = 0; i < words.length; i++) {
    const raw = words[i]!.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    const key = normalizeWords(raw).join('');
    if (key.length < 4) continue;
    const sentenceStart = i === 0 || /[.!?:]$/.test(words[i - 1]!);
    const capital = /^\p{Lu}/u.test(raw) && !sentenceStart;
    if (capital || key.length >= 7 || /\p{N}/u.test(key)) if (!vocab.has(key)) vocab.set(key, raw);
  }
  return vocab;
}

/** Character edit distance. */
function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur.push(Math.min(prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1), prev[j]! + 1, cur[j - 1]! + 1));
    prev = cur;
  }
  return prev[b.length]!;
}

export interface CorrectionOptions {
  /** Only words below this confidence are corrected. Default 1 (every word not fully agreed). */
  belowConfidence?: number;
  /** Largest edit distance, as a share of the word's length. Default 0.25. */
  maxDistance?: number;
}

/**
 * Replaces a near-miss spelling with the page's word ("Jorindl" → "Jorindel"), only for words the
 * crowd did not fully agree on (or any word, with belowConfidence > 1), only when exactly one
 * vocabulary word is that close. Changed words get `corrected: true`.
 */
export function correctWithContext(words: ConsensusWord[], vocab: Map<string, string>, options: CorrectionOptions = {}): Array<ConsensusWord & { corrected?: boolean }> {
  const below = options.belowConfidence ?? 1, maxD = options.maxDistance ?? 0.25;
  const keys = [...vocab.keys()];
  return words.map(w => {
    if (w.confidence >= below || w.key.length < 4 || vocab.has(w.key)) return w;
    // A voted alternative that the page uses wins first.
    const alt = w.alternatives.find(a => vocab.has(normalizeWords(a.word).join('')));
    if (alt) { const key = normalizeWords(alt.word).join(''); return { ...w, word: keepPunctuation(w.word, vocab.get(key)!), key, corrected: true }; }
    const close = keys.filter(k => Math.abs(k.length - w.key.length) <= 2 && k[0] === w.key[0] && editDistance(k, w.key) <= Math.max(1, Math.floor(maxD * w.key.length)));
    if (close.length !== 1) return w;
    return { ...w, word: keepPunctuation(w.word, vocab.get(close[0]!)!), key: close[0]!, corrected: true };
  });
}

function keepPunctuation(original: string, replacement: string): string {
  const pre = original.match(/^[^\p{L}\p{N}]*/u)![0], post = original.match(/[^\p{L}\p{N}]*$/u)![0];
  return pre + replacement + post;
}

/**
 * A later pass (for example a language-model preset over the page) may rewrite words. It receives
 * the consensus words and the page text and returns words of the same shape. Optional: PageWatt
 * does not depend on one.
 */
export type TranscriptCorrector = (words: ConsensusWord[], pageText: string) => Promise<ConsensusWord[]>;

// ---- Output formats ----

/** Plain text. Words below `threshold` confidence are marked as [word?] when mark is true. */
export function toPlainText(words: ConsensusWord[], options: { mark?: boolean; threshold?: number } = {}): string {
  const t = options.threshold ?? 0.5;
  return words.map(w => (options.mark && w.confidence < t ? `[${w.word}?]` : w.word)).join(' ');
}

/** JSON: one entry per word with its confidence, alternatives and times (seconds). */
export function toJsonTranscript(words: ConsensusWord[]): { text: string; words: Array<{ word: string; confidence: number; start?: number; end?: number; alternatives?: string[] }> } {
  return {
    text: words.map(w => w.word).join(' '),
    words: words.map(w => ({
      word: w.word, confidence: w.confidence,
      ...(w.start !== undefined ? { start: w.start, end: w.end } : {}),
      ...(w.alternatives.length ? { alternatives: w.alternatives.map(a => a.word) } : {})
    }))
  };
}

interface Cue { start: number; end: number; text: string }

/** Groups timed words into subtitle cues: at most `maxChars` characters and `maxSeconds` each. */
export function cues(words: ConsensusWord[], maxChars = 42, maxSeconds = 6): Cue[] {
  const out: Cue[] = [];
  let cur: ConsensusWord[] = [];
  const flush = () => {
    if (cur.length) out.push({ start: cur[0]!.start ?? 0, end: cur[cur.length - 1]!.end ?? 0, text: cur.map(w => w.word).join(' ') });
    cur = [];
  };
  for (const w of words) {
    const len = cur.reduce((s, x) => s + x.word.length + 1, 0) + w.word.length;
    if (cur.length && (len > maxChars || (w.end ?? 0) - (cur[0]!.start ?? 0) > maxSeconds)) flush();
    cur.push(w);
    if (/[.!?]$/.test(w.word)) flush();
  }
  flush();
  return out;
}

function stamp(s: number, sep: string): string {
  const ms = Math.round(s * 1000);
  const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, sec = Math.floor(ms / 1000) % 60;
  const p = (n: number, l = 2) => String(n).padStart(l, '0');
  return `${p(h)}:${p(m)}:${p(sec)}${sep}${p(ms % 1000, 3)}`;
}

export function toSrt(words: ConsensusWord[]): string {
  return cues(words).map((c, i) => `${i + 1}\n${stamp(c.start, ',')} --> ${stamp(c.end, ',')}\n${c.text}\n`).join('\n');
}

export function toVtt(words: ConsensusWord[]): string {
  return 'WEBVTT\n\n' + cues(words).map(c => `${stamp(c.start, '.')} --> ${stamp(c.end, '.')}\n${c.text}\n`).join('\n');
}
