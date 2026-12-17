// Cutting page text into passages: small, self-contained tasks (SPEC.md §4.3, fractional work).

/** all-MiniLM-L6-v2 reads 256 tokens; ~170 English words stays under that. */
export const PASSAGE_WORDS = 170;

const words = (s: string) => s.split(/\s+/).filter(Boolean).length;

/**
 * Groups paragraphs into passages of at most maxWords words. Long paragraphs are split at sentence
 * ends; a single sentence longer than the limit is split at word boundaries.
 */
export function chunkParagraphs(paragraphs: string[], maxWords = PASSAGE_WORDS): string[] {
  const units = paragraphs.map(p => p.replace(/\s+/g, ' ').trim()).filter(Boolean).flatMap(p => {
    if (words(p) <= maxWords) return [p];
    const sentences = (p.match(/[^.!?]+[.!?]+["”’')\]]*\s*|[^.!?]+$/g) ?? [p]).map(s => s.trim()).filter(Boolean);
    return sentences.flatMap(s => {
      if (words(s) <= maxWords) return [s];
      const w = s.split(' ');
      const out: string[] = [];
      for (let i = 0; i < w.length; i += maxWords) out.push(w.slice(i, i + maxWords).join(' '));
      return out;
    });
  });
  const out: string[] = [];
  let buf = '';
  for (const u of units) {
    const next = buf ? `${buf} ${u}` : u;
    if (buf && words(next) > maxWords) { out.push(buf); buf = u; } else buf = next;
  }
  if (buf) out.push(buf);
  return out;
}
