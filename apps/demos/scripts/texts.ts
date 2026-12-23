// The texts of the two demo sites, from Project Gutenberg's public-domain editions in source/.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (f: string) => readFileSync(join(import.meta.dirname, '..', 'source', f), 'utf8').replace(/\r/g, '');
const slugOf = (s: string) => s.toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60).replace(/-$/, '');

export interface Poem { slug: string; title: string; lines: string[] }
/** Emily Dickinson, Poems (three series, 1890 to 1896). A poem without a title goes by its first line. */
export function poems(): Poem[] {
  const all = read('dickinson-poems.txt').split('*** END OF THE PROJECT')[0]!;
  const text = all.slice(all.search(/^I\. LIFE\.$/m));
  const out: Poem[] = [], seen = new Set<string>();
  for (const part of text.split(/^ *[IVXLC]+\. *$/m).slice(1)) {
    const body = part.split(/\n{6,}/)[0]!.replace(/^\s*\[[^\]]*\]\s*$/gm, '').split('\n');
    while (body.length && !body[0]!.trim()) body.shift();
    while (body.length && !body.at(-1)!.trim()) body.pop();
    let title = '';
    if (body[0] && /[A-Z]/.test(body[0]) && body[0] === body[0].toUpperCase() && !body[1]?.trim()) title = body.shift()!.trim().replace(/\.$/, '');
    while (body.length && !body[0]!.trim()) body.shift();
    const lines = body.map(l => l.trim().replace(/ ?-- ?/g, ' – ').replace(/_/g, '').trimEnd());
    if (lines.filter(Boolean).length < 3) continue;
    const name = title ? title[0] + title.slice(1).toLowerCase() : lines[0]!.replace(/[\s,;:.!–-]+$/, '');
    let slug = slugOf(name); while (seen.has(slug)) slug += '-2';
    seen.add(slug); out.push({ slug, title: name, lines });
  }
  return out;
}

export interface Lecture { slug: string; title: string; about: string; parts: Array<{ ref: string; paragraphs: string[] }> }
/** Michael Faraday, The Chemical History of a Candle (1861): six lectures, cut into parts of about 1,400 characters. */
export function lectures(): Lecture[] {
  const all = read('faraday-candle.txt');
  const text = all.slice(all.indexOf('LECTURE I.', all.indexOf('THE CHEMICAL HISTORY OF A CANDLE', all.indexOf('CONTENTS.') + 60)), all.lastIndexOf('\nLECTURE ON PLATINUM.'));
  return text.split(/^LECTURE [IVX]+\.$/m).slice(1).map((body, i) => {
    const blocks = body.replace(/\[Illustration[^\]]*\]/g, '').replace(/\[\d+\]|_/g, '').split(/\n\s*\n/).map(p => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const about = blocks.shift()!.toLowerCase().replace(/\.$/, '').split('—').map(s => s.trim()).join(', ');
    const parts: Lecture['parts'] = [], slug = `lecture-${i + 1}`;
    let cur: string[] = [];
    const flush = () => { if (cur.length) parts.push({ ref: `${slug}#${parts.length + 1}`, paragraphs: cur }); cur = []; };
    // Long paragraphs are cut at sentence ends, so that each part fits one short task.
    const pieces = blocks.flatMap(p => (p.length <= 1500 ? [p] : p.match(/[^.!?]+[.!?]+[”"’)]*\s*|[^.!?]+$/g)!.reduce<string[]>((a, x) => { if (a.length && a.at(-1)!.length + x.length <= 1500) a[a.length - 1] += x; else a.push(x); return a; }, []).map(x => x.trim())));
    for (const p of pieces) { if (cur.length && cur.join(' ').length + p.length > 1500) flush(); cur.push(p); }
    flush();
    return { slug, title: `Lecture ${i + 1}`, about: about[0]!.toUpperCase() + about.slice(1), parts };
  });
}

export interface Chapter { slug: string; title: string; paragraphs: string[] }
const WALDEN_CHAPTERS = ['Economy', 'Where I Lived, and What I Lived For', 'Reading', 'Sounds', 'Solitude', 'Visitors', 'The Bean-Field', 'The Village',
  'The Ponds', 'Baker Farm', 'Higher Laws', 'Brute Neighbors', 'House-Warming', 'Former Inhabitants and Winter Visitors', 'Winter Animals',
  'The Pond in Winter', 'Spring', 'Conclusion'];
/** Henry David Thoreau, Walden (1854): the eighteen chapters, without the essay printed after them. */
export function walden(): Chapter[] {
  const lines = read('thoreau-walden.txt').split('\n');
  const start = lines.indexOf('Economy', lines.indexOf('WALDEN', 70)), end = lines.indexOf('ON THE DUTY OF CIVIL DISOBEDIENCE', start);
  const body = lines.slice(start, end), heads: number[] = [];
  for (const t of WALDEN_CHAPTERS) heads.push(body.indexOf(t, heads.at(-1) ?? 0));
  if (heads.some(h => h < 0)) throw new Error('Walden: a chapter heading was not found');
  return WALDEN_CHAPTERS.map((title, i) => {
    const text = body.slice(heads[i]! + 1, heads[i + 1] ?? body.length).join('\n');
    const paragraphs = text.split(/\n\s*\n/).map(p => p.replace(/\s+/g, ' ').replace(/_([^_]+)_/g, '$1').trim()).filter(p => p.length > 1);
    return { slug: slugOf(title), title, paragraphs };
  });
}
