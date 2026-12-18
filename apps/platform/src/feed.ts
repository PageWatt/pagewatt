// Podcast feeds: a site's own RSS/Atom feed lists its episodes' audio files ("enclosures"). Podcasts usually host
// their audio elsewhere (a podcast host or a CDN), so the feed, served from the verified domain, is what proves the
// episodes belong to the site. Only public https audio is accepted: no IP addresses, no localhost, no credentials.

import { decodeEntities, onDomain } from './extract.ts';

export interface FeedEpisode { audio: string; page?: string; title?: string }

const attr = (tag: string, name: string) => new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(tag)?.slice(2).find(v => v !== undefined);
const inner = (block: string, name: string) => {
  const m = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'i').exec(block)?.[1];
  return m === undefined ? undefined : decodeEntities(m.replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1')).trim();
};

/** Episodes of an RSS feed (items with an audio enclosure), or of an Atom feed (entries with rel="enclosure" links). */
export function parseFeed(xml: string): FeedEpisode[] {
  const out: FeedEpisode[] = [];
  for (const [, block] of xml.matchAll(/<(?:item|entry)\b[^>]*>([\s\S]*?)<\/(?:item|entry)>/gi)) {
    let audio: string | undefined, page: string | undefined;
    for (const [tag] of block!.matchAll(/<(?:enclosure|link)\b[^>]*>/gi)) {
      const isEnclosure = /^<enclosure/i.test(tag) || attr(tag, 'rel') === 'enclosure';
      const url = attr(tag, 'url') ?? attr(tag, 'href');
      const type = attr(tag, 'type') ?? '';
      if (isEnclosure && url && (type.startsWith('audio/') || /\.(mp3|m4a|ogg|wav)(\?|$)/i.test(url))) audio ??= decodeEntities(url);
      if (!isEnclosure && /^<link/i.test(tag) && attr(tag, 'href') && (attr(tag, 'rel') ?? 'alternate') === 'alternate') page ??= decodeEntities(attr(tag, 'href')!);
    }
    page ??= inner(block!, 'link');
    if (audio) out.push({ audio, page: page || undefined, title: inner(block!, 'title') || undefined });
  }
  return out;
}

/** A public https URL: no credentials, no IP address or local host name, default port only. */
export function isPublicHttps(url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
  const h = u.hostname.toLowerCase();
  if (!h.includes('.') || h.startsWith('[') || /^[\d.]+$/.test(h)) return false;
  return !/(^|\.)(localhost|local|internal|lan|home|corp|test|invalid|example)$/.test(h);
}

/** Reads a feed on the verified domain and returns its episodes, the newest `max` of them. */
export async function feedEpisodes(feed: string, domain: string, max: number, fetcher: typeof fetch = fetch): Promise<{ episodes: FeedEpisode[] } | { error: string }> {
  if (!onDomain(feed, domain)) return { error: `feed: an https URL on ${domain} (your own feed proves the episodes are yours)` };
  let xml: string;
  try {
    const r = await fetcher(feed, { headers: { accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' }, redirect: 'manual' });
    if (!r.ok) return { error: `feed: ${feed} answered ${r.status}` };
    xml = (await r.text()).slice(0, 5_000_000);
  } catch { return { error: `feed: ${feed} could not be fetched` }; }
  const all = parseFeed(xml);
  if (!all.length) return { error: 'feed: no episodes with an audio file (enclosure) found' };
  const episodes = all.filter(e => isPublicHttps(e.audio)).slice(0, max)
    .map(e => ({ ...e, page: e.page && onDomain(e.page, domain) ? e.page : undefined }));
  if (!episodes.length) return { error: 'feed: no episode audio is on a public https address' };
  return { episodes };
}
