// Links that leave pagewatt.com (GitHub, npm, GIMPS, Hugging Face…) open in a new tab. Pages on PageWatt's
// own subdomains (dashboard.pagewatt.com, the demo sites) open in the same tab, like links within the site.

/** True for an http(s) address outside pagewatt.com and its subdomains. */
export function isExternal(href: string): boolean {
  const m = /^https?:\/\/([^/:?#]+)/i.exec(href.trim());
  if (!m) return false;
  const host = m[1]!.toLowerCase();
  return host !== 'pagewatt.com' && !host.endsWith('.pagewatt.com');
}

/** Adds target="_blank" rel="noopener" to every external link of a page that does not choose a target itself. */
export function externalLinks(html: string): string {
  return html.replace(/<a\b[^>]*>/gi, tag => {
    const href = /\bhref="([^"]*)"/i.exec(tag)?.[1];
    if (!href || !isExternal(href) || /\btarget=/i.test(tag)) return tag;
    return tag.replace(/>$/, ' target="_blank" rel="noopener">');
  });
}
