// A transcription job's results as one document per audio file (SPEC §10.4):
// plain text, text with unsure words marked, JSON with word confidence and times, SRT or WebVTT.
// Windows come back in input order; each names its time range (#t=start,end) in its ref.

import { mergeOverlapWords, parseAudioRef, splitWords, timeWords, toJsonTranscript, toPlainText, toSrt, toVtt, type ConsensusWord } from '@pagewatt/spec';

export type TranscriptFormat = 'text' | 'marked' | 'json' | 'srt' | 'vtt';
export const TRANSCRIPT_FORMATS: TranscriptFormat[] = ['text', 'marked', 'json', 'srt', 'vtt'];

export interface WindowResult { ref: string; output: unknown; words?: Array<[string, number]> }

/** Words of one window, timed by spreading the window's range over them (approximate). */
function windowWords(r: WindowResult, from: number): ConsensusWord[] {
  const t = parseAudioRef(r.ref);
  const start = Math.max(t.start ?? 0, from), end = t.end ?? start + 30;
  const words: ConsensusWord[] = r.words
    ? r.words.map(([word, confidence]) => ({ word, key: word.toLowerCase(), confidence, alternatives: [] }))
    // Not crowd-voted: no confidence to give, so none is claimed.
    // Chinese and Japanese: one character per word (splitWords), so times and joins work there too.
    : splitWords(String(r.output ?? '')).map(word => ({ word, key: word.toLowerCase(), confidence: 1, alternatives: [] }));
  return timeWords(words, start, Math.max(start, end));
}

/** Groups windows by audio file. Overlapping windows (start before the previous end) are joined on their agreed words. */
export function transcriptFiles(results: WindowResult[]): Map<string, ConsensusWord[]> {
  const files = new Map<string, { words: ConsensusWord[]; end: number }>();
  for (const r of results) {
    if (typeof r.output !== 'string') continue;
    const file = r.ref.split('#')[0]!;
    const t = parseAudioRef(r.ref);
    const prev = files.get(file);
    if (prev && t.start !== undefined && t.end !== undefined && t.start < prev.end) {
      // Merge text on agreed words, then keep the new window's words that the merge kept.
      const overlap = (prev.end - t.start) / Math.max(1, t.end - t.start);
      const merged = mergeOverlapWords(prev.words.map(w => w.word), splitWords(r.output), overlap);
      // Prefix of `merged` that comes from the earlier windows.
      let keep = 0;
      while (keep < prev.words.length && keep < merged.length && merged[keep] === prev.words[keep]!.word) keep++;
      const fresh = windowWords(r, prev.end);
      const tail = merged.slice(keep);
      prev.words = [...prev.words.slice(0, keep), ...fresh.slice(Math.max(0, fresh.length - tail.length))];
      prev.end = t.end;
      continue;
    }
    const words = windowWords(r, prev?.end ?? 0);
    if (prev) { prev.words.push(...words); prev.end = t.end ?? prev.end; }
    else files.set(file, { words, end: t.end ?? 0 });
  }
  return new Map([...files].map(([f, v]) => [f, v.words]));
}

/** `file` picks one audio file (by URL or page); subtitles always cover one file, the first by default. */
export function renderTranscript(results: WindowResult[], format: TranscriptFormat, file?: string): { body: string; type: string } {
  const files = transcriptFiles(file ? results.filter(r => r.ref.split('#')[0] === file) : results);
  switch (format) {
    case 'json':
      return { body: JSON.stringify({ files: [...files].map(([file, words]) => ({ file, ...toJsonTranscript(words) })) }), type: 'application/json' };
    case 'srt':
    case 'vtt': {
      const [first] = files.values();
      return { body: format === 'srt' ? toSrt(first ?? []) : toVtt(first ?? []), type: format === 'srt' ? 'application/x-subrip; charset=utf-8' : 'text/vtt; charset=utf-8' };
    }
    default: {
      const text = [...files].map(([file, words]) => `${file}\n\n${toPlainText(words, { mark: format === 'marked', threshold: 0.6 })}\n`).join('\n');
      return { body: text || 'No transcript yet.\n', type: 'text/plain; charset=utf-8' };
    }
  }
}
