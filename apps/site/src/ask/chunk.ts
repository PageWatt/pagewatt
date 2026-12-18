// "Ask the docs": cuts the site's pages and SPEC.md into short passages, each with its page title, its
// section and a link to the section (URL + anchor). Pure functions: the build runs them in Node, the
// tests run them too. Nothing here runs in the visitor's browser.

export interface Passage {
  /** Page title, e.g. "Glossary". */
  title: string;
  /** Section heading, or "" for the page's introduction. */
  section: string;
  /** Link to the section: "/docs/glossary/#credit", or a full URL for SPEC.md. */
  url: string;
  /** Plain text of the passage. */
  text: string;
}

/** all-MiniLM-L6-v2 reads 256 tokens; ~170 English words stays under that (packages/spec/src/text.ts). */
export const MAX_WORDS = 170;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', rarr: '→', larr: '←', times: '×', middot: '·', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©' };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Markup to plain text: block ends become line breaks, tags go, entities are decoded, spaces collapse. */
export function htmlToText(html: string): string {
  return decodeEntities(html
    .replace(/<(br|\/p|\/li|\/tr|\/h\d|\/div|\/pre|\/dt|\/dd|\/blockquote|\/figcaption)\b[^>]*>/gi, '\n')
    .replace(/<\/t[dh]>/gi, ' · ')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/ ?· ?\n/g, '\n')
    .replace(/ *\n[\n ]*/g, '\n')
    .trim();
}

/** The anchor the site gives a heading without an id (same rule as src/main.ts). */
export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** GitHub's anchor for a Markdown heading. */
export const githubSlug = (s: string) => s.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');

/** Splits a section's text into passages of at most MAX_WORDS words, cutting between lines, then sentences. */
export function split(text: string, maxWords = MAX_WORDS): string[] {
  const units = text.split('\n').flatMap(line => {
    if (words(line) <= maxWords) return [line];
    // A long line: cut at sentence ends, then (a sentence too long on its own) every maxWords words.
    return (line.match(/[^.!?]+(?:[.!?]+(?=\s|$)|$)\s*/g) ?? [line]).flatMap(s => {
      const w = s.trim().split(/\s+/);
      const out: string[] = [];
      for (let i = 0; i < w.length; i += maxWords) out.push(w.slice(i, i + maxWords).join(' '));
      return out;
    });
  }).map(s => s.trim()).filter(Boolean);
  const out: string[] = [];
  let cur: string[] = [], n = 0;
  for (const u of units) {
    const k = words(u);
    if (n + k > maxWords && cur.length) { out.push(cur.join('\n')); cur = []; n = 0; }
    cur.push(u); n += k;
  }
  if (cur.length) out.push(cur.join('\n'));
  return out;
}
const words = (s: string) => s.split(/\s+/).filter(Boolean).length;

/**
 * One built page (after the layout and feature flags are applied, or its source with the same done) into
 * passages. Only <main> is read; navigation, breadcrumbs, the pager, figures' drawings and scripts are left out.
 * Sections start at each <h2> or <h3>.
 */
export function pagePassages(html: string, url: string): Passage[] {
  const title = decodeEntities(html.match(/<title>([^<]*)<\/title>/i)?.[1] ?? '').replace(/\s*[·|]\s*PageWatt( docs)?$/, '').trim() || 'PageWatt';
  let main = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1];
  if (main === undefined) return [];
  main = main
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|svg|template|noscript)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<nav\b[\s\S]*?<\/nav>/gi, '')
    .replace(/<aside\b[^>]*data-toc[^>]*>[\s\S]*?<\/aside>/gi, '')
    .replace(/<(button|select)\b[\s\S]*?<\/\1>/gi, '');
  const out: Passage[] = [];
  const heads = [...main.matchAll(/<h([23])\b([^>]*)>([\s\S]*?)<\/h\1>/gi)];
  const push = (section: string, anchor: string, body: string) => {
    const text = htmlToText(body);
    if (words(text) < 4) return;
    for (const part of split(text)) out.push({ title, section, url: anchor ? `${url}#${anchor}` : url, text: part });
  };
  push('', '', heads.length ? main.slice(0, heads[0]!.index) : main);
  heads.forEach((h, i) => {
    const section = htmlToText(h[3]!).replace(/\s*#$/, '');
    const id = h[2]!.match(/\bid="([^"]+)"/)?.[1] ?? slug(section);
    const end = i + 1 < heads.length ? heads[i + 1]!.index : main!.length;
    push(section, id, main!.slice(h.index! + h[0].length, end));
  });
  return out;
}

/** Markdown to plain text, lightly: links keep their words, emphasis and code marks go, tables become lines. */
export function markdownToText(md: string): string {
  return md
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^```.*$/gm, '')
    .replace(/(\*\*|__|`)/g, '')
    .replace(/^[ \t]*\|?[ \t]*:?-{3,}[-|: \t]*$/gm, '')
    .replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_, row: string) => row.split('|').map(c => c.trim()).join(' · '))
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/^[ \t]*---+[ \t]*$/gm, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n[\n ]*/g, '\n')
    .trim();
}

/**
 * SPEC.md (or any Markdown document) into passages, one section per heading. Top-level sections whose
 * number is in `skip` (e.g. "9" for "## 9. Admin console") are left out with everything under them.
 */
export function markdownPassages(md: string, docTitle: string, baseUrl: string, skip: string[] = []): Passage[] {
  const out: Passage[] = [];
  let skipping = false;
  const parts = md.split(/^(?=#{1,4} )/m);
  for (const part of parts) {
    const head = part.match(/^(#{1,4}) (.*)$/m);
    const level = head && part.startsWith('#') ? head[1]!.length : 0;
    // The document's own title (#) is not a section: its introduction links to the document.
    const section = level > 1 ? head![2]!.trim() : '';
    if (level === 2) skipping = skip.includes(section.match(/^(\d+)\./)?.[1] ?? '');
    if (skipping) continue;
    const body = level ? part.slice(part.indexOf('\n') + 1) : part;
    const text = markdownToText(body);
    if (words(text) < 4) continue;
    const plain = markdownToText(section);
    for (const t of split(text)) out.push({ title: docTitle, section: plain, url: section ? `${baseUrl}#${githubSlug(section)}` : baseUrl, text: t });
  }
  return out;
}
