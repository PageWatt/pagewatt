// Reading a site's public pages: sitemaps, and the main text of an HTML page.
// Plain string work (no DOM in Workers), tested in Node.

export interface PageText { title: string; paragraphs: string[] }

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Parts of a page that are not its content. */
const DROP = ['script', 'style', 'noscript', 'template', 'svg', 'nav', 'header', 'footer', 'aside', 'form', 'iframe', 'button', 'select', 'pagewatt-search', 'pagewatt-ui'];
const BLOCK = /<\/?(p|div|section|article|main|h[1-6]|li|ul|ol|blockquote|pre|tr|table|dd|dt|figcaption|br|hr)\b[^>]*>/gi;

/** MediaWiki markup inside an article that is not its text: edit links, reference marks, contents box, navigation boxes. */
const WIKI_NOISE = new Set(['mw-editsection', 'reference', 'references', 'mw-references-wrap', 'toc', 'navbox', 'noprint', 'metadata', 'mw-empty-elt']);
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);

/** Where the element whose opening tag ends at `afterOpen` closes: its closing tag's start and end (balanced on the tag name). */
function closing(h: string, name: string, afterOpen: number): { start: number; end: number } {
  if (VOID.has(name.toLowerCase())) return { start: afterOpen, end: afterOpen };
  const tags = new RegExp(`<(/?)${name}\\b[^>]*?(/?)>`, 'gi');
  tags.lastIndex = afterOpen;
  let depth = 1;
  for (let m; (m = tags.exec(h));) {
    if (m[1]) depth--; else if (!m[2]) depth++;
    if (depth === 0) return { start: m.index, end: m.index + m[0].length };
  }
  return { start: h.length, end: h.length };
}

/**
 * Inner HTML of the largest element whose opening tag matches `open` (a global regex capturing the tag name).
 * Wikipedia marks the small page indicators (coordinates, protection icon) above the article with the article's own class.
 */
function largestInner(h: string, open: RegExp): string | null {
  let best: string | null = null;
  for (let m; (m = open.exec(h));) {
    const start = m.index + m[0].length, close = closing(h, m[1]!, start);
    if (best === null || close.start - start > best.length) best = h.slice(start, close.start);
    open.lastIndex = close.end;
  }
  return best;
}

/** Removes every element carrying one of these classes, with its content. */
function dropClasses(h: string, classes: Set<string>): string {
  const open = /<(\w+)\b[^>]*?\bclass\s*=\s*"([^"]*)"[^>]*>/gi;
  for (let m; (m = open.exec(h));) {
    if (!m[2]!.split(/\s+/).some(c => classes.has(c))) continue;
    h = h.slice(0, m.index) + ' ' + h.slice(m[0].endsWith('/>') ? m.index + m[0].length : closing(h, m[1]!, m.index + m[0].length).end);
    open.lastIndex = m.index;
  }
  return h;
}

/**
 * Title and paragraphs of the page's main content: a MediaWiki article's text when the page is one,
 * else <main> or <article> when present, else <body>.
 */
export function extractPage(html: string): PageText {
  // data-* attributes go first: Wikipedia's (data-mw) hold HTML of their own, whose ">" would end the tag early.
  let h = html.replace(/<!--[\s\S]*?-->/g, '').replace(/\sdata-[\w-]+\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');
  const titleMatch = h.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const wiki = largestInner(h, /<(\w+)\b[^>]*?\bclass\s*=\s*"[^"]*\bmw-parser-output\b[^"]*"[^>]*>/gi);
  const wikiTitle = wiki === null ? undefined : h.match(/<h1\b[^>]*\bid="firstHeading"[^>]*>([\s\S]*?)<\/h1>/i)?.[1];
  if (wiki !== null) h = dropClasses(wiki, WIKI_NOISE);
  for (const tag of DROP) h = h.replace(new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}>`, 'gi'), ' ');
  const pick = (tag: string) => h.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*)<\\/${tag}>`, 'i'))?.[1];
  const body = wiki !== null ? h : pick('main') ?? pick('article') ?? pick('body') ?? h;
  const h1 = wikiTitle ?? body.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1];
  const text = (s: string) => decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  const paragraphs = body.replace(BLOCK, '\n\n').split(/\n\s*\n/).map(text).filter(p => p.length > 1);
  return { title: text(h1 ?? titleMatch?.[1] ?? ''), paragraphs };
}

/** Page and nested sitemap URLs of a sitemap (urlset or sitemapindex). */
export function parseSitemap(xml: string): { pages: string[]; sitemaps: string[]; lastmod: Record<string, string> } {
  const locs = (block: string) => [...xml.matchAll(new RegExp(`<${block}\\b[^>]*>([\\s\\S]*?)<\\/${block}>`, 'gi'))]
    .map(m => m[1]!.match(/<loc>\s*([\s\S]*?)\s*<\/loc>/i)?.[1]).filter((x): x is string => !!x).map(x => decodeEntities(x.replace(/<!\[CDATA\[|\]\]>/g, '').trim()));
  // <lastmod> per page URL, when the sitemap gives it (watched jobs re-read only changed pages).
  const lastmod: Record<string, string> = {};
  for (const m of xml.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url>/gi)) {
    const loc = m[1]!.match(/<loc>\s*([\s\S]*?)\s*<\/loc>/i)?.[1], mod = m[1]!.match(/<lastmod>\s*([^<]*?)\s*<\/lastmod>/i)?.[1];
    if (loc && mod) lastmod[decodeEntities(loc.replace(/<!\[CDATA\[|\]\]>/g, '').trim())] = mod;
  }
  return { pages: locs('url'), sitemaps: locs('sitemap'), lastmod };
}

/** Is this URL on the verified domain (or one of its subdomains), over https? */
export function onDomain(url: string, domain: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (u.hostname === domain || u.hostname.endsWith('.' + domain));
  } catch { return false; }
}
