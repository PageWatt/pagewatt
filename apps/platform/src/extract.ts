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

/** Title and paragraphs of the page's main content (<main> or <article> when present, else <body>). */
export function extractPage(html: string): PageText {
  let h = html.replace(/<!--[\s\S]*?-->/g, '');
  const titleMatch = h.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  for (const tag of DROP) h = h.replace(new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}>`, 'gi'), ' ');
  const pick = (tag: string) => h.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*)<\\/${tag}>`, 'i'))?.[1];
  const body = pick('main') ?? pick('article') ?? pick('body') ?? h;
  const h1 = body.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1];
  const text = (s: string) => decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  const paragraphs = body.replace(BLOCK, '\n\n').split(/\n\s*\n/).map(text).filter(p => p.length > 1);
  return { title: text(h1 ?? titleMatch?.[1] ?? ''), paragraphs };
}

/** Page and nested sitemap URLs of a sitemap (urlset or sitemapindex). */
export function parseSitemap(xml: string): { pages: string[]; sitemaps: string[] } {
  const locs = (block: string) => [...xml.matchAll(new RegExp(`<${block}\\b[^>]*>([\\s\\S]*?)<\\/${block}>`, 'gi'))]
    .map(m => m[1]!.match(/<loc>\s*([\s\S]*?)\s*<\/loc>/i)?.[1]).filter((x): x is string => !!x).map(x => decodeEntities(x.replace(/<!\[CDATA\[|\]\]>/g, '').trim()));
  return { pages: locs('url'), sitemaps: locs('sitemap') };
}

/** Is this URL on the verified domain (or one of its subdomains), over https? */
export function onDomain(url: string, domain: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (u.hostname === domain || u.hostname.endsWith('.' + domain));
  } catch { return false; }
}
