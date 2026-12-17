// Parses the 1912 Vernon Jones translation of Aesop's Fables (public domain) into fables and passages.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Fable { slug: string; title: string; paragraphs: string[]; moral: string | null }
export interface Passage { ref: string; slug: string; title: string; text: string }

/** all-MiniLM-L6-v2 reads 256 tokens; ~170 words stays safely under that. */
const MAX_WORDS = 170;

const titleCase = (s: string) => s.toLowerCase().replace(/(^|[\s(-])([a-z])/g, (_, a, b) => a + b.toUpperCase())
  .replace(/\b(And|The|Of|In|A|An|To|At|With|Who|That|His|Her|By|On|For)\b/g, (w, _a, i) => (i === 0 ? w : w.toLowerCase()));

export function readFables(): Fable[] {
  const raw = readFileSync(join(import.meta.dirname, '..', 'source', 'aesop-fables-vernon-jones-1912.txt'), 'utf8').replace(/\r/g, '');
  const lines = raw.split('\n');
  // The body starts at the second "THE FOX AND THE GRAPES" after the contents lists, and ends at "ILLUSTRATIONS".
  const starts = lines.flatMap((l, i) => (l === 'THE FOX AND THE GRAPES' ? [i] : []));
  const start = starts[starts.length - 1]!;
  const end = lines.findIndex((l, i) => i > start && l === 'ILLUSTRATIONS');
  const body = lines.slice(start, end);

  const fables: Fable[] = [];
  const isTitle = (i: number) => /^[A-Z][A-Z0-9 ,'’\-.()!?;]+$/.test(body[i]!) && body[i + 1] === '' && (i === 0 || body[i - 1] === '');
  let cur: { title: string; lines: string[] } | null = null;
  const flush = () => {
    if (!cur) return;
    const blocks = cur.lines.join('\n').split(/\n\s*\n/).map(b => b.replace(/^\n+|\n+$/g, '')).filter(b => b.trim() && !/^\[Illustration/.test(b.trim()));
    const paragraphs: string[] = [];
    let moral: string | null = null;
    for (const b of blocks) {
      const text = b.split('\n').map(l => l.trim()).join(' ').replace(/\s+/g, ' ').trim();
      if (b.startsWith('    ')) moral = moral ? moral + ' ' + text : text; else paragraphs.push(text);
    }
    if (paragraphs.length) fables.push({ slug: '', title: titleCase(cur.title), paragraphs, moral });
    cur = null;
  };
  for (let i = 0; i < body.length; i++) {
    if (isTitle(i)) { flush(); cur = { title: body[i]!, lines: [] }; continue; }
    cur?.lines.push(body[i]!);
  }
  flush();

  const seen = new Map<string, number>();
  for (const f of fables) {
    let slug = f.title.toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const n = (seen.get(slug) ?? 0) + 1;
    seen.set(slug, n);
    if (n > 1) slug += `-${n}`;
    f.slug = slug;
  }
  return fables;
}

/** One passage per fable, or several for long ones (split at paragraph, then sentence, boundaries). */
export function passages(f: Fable): Passage[] {
  const units = [...f.paragraphs, ...(f.moral ? [f.moral] : [])].flatMap(p =>
    p.split(/\s+/).length <= MAX_WORDS ? [p] : (p.match(/[^.!?]+[.!?]+["”’']*\s*/g) ?? [p]).map(s => s.trim()));
  const out: string[] = [];
  let buf = '';
  for (const u of units) {
    const next = buf ? buf + ' ' + u : u;
    if (buf && next.split(/\s+/).length > MAX_WORDS) { out.push(buf); buf = u; } else buf = next;
  }
  if (buf) out.push(buf);
  return out.map((text, k) => ({ ref: `${f.slug}#${k}`, slug: f.slug, title: f.title, text: k === 0 ? `${f.title}. ${text}` : text }));
}
