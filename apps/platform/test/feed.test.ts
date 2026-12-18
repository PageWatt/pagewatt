import { describe, expect, it } from 'vitest';
import { feedEpisodes, isPublicHttps, parseFeed } from '../src/feed.ts';

const rss = `<?xml version="1.0"?><rss><channel><title>Show</title>
<item><title><![CDATA[Episode 2 & more]]></title><link>https://pod.example.org/ep-2</link>
  <enclosure url="https://cdn.podhost.com/show/ep2.mp3?x=1&amp;y=2" length="1" type="audio/mpeg"/></item>
<item><title>Episode 1</title><link>https://elsewhere.com/ep-1</link><enclosure url="https://cdn.podhost.com/show/ep1.mp3" type="audio/mpeg"/></item>
<item><title>Video</title><enclosure url="https://cdn.podhost.com/v.mp4" type="video/mp4"/></item>
<item><title>Private</title><enclosure url="https://192.168.1.2/a.mp3" type="audio/mpeg"/></item>
</channel></rss>`;
const atom = `<feed><entry><title>A</title><link href="https://pod.example.org/a"/><link rel="enclosure" href="https://media.host.net/a.m4a" type="audio/mp4"/></entry></feed>`;
const serve = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch;

describe('podcast feeds', () => {
  it('reads RSS enclosures, titles and links', () => {
    expect(parseFeed(rss).slice(0, 2)).toEqual([
      { audio: 'https://cdn.podhost.com/show/ep2.mp3?x=1&y=2', page: 'https://pod.example.org/ep-2', title: 'Episode 2 & more' },
      { audio: 'https://cdn.podhost.com/show/ep1.mp3', page: 'https://elsewhere.com/ep-1', title: 'Episode 1' }
    ]);
    expect(parseFeed(rss)).toHaveLength(3); // the video is skipped
  });
  it('reads Atom enclosures', () => {
    expect(parseFeed(atom)).toEqual([{ audio: 'https://media.host.net/a.m4a', page: 'https://pod.example.org/a', title: 'A' }]);
  });
  it('accepts only public https audio', () => {
    expect(isPublicHttps('https://cdn.podhost.com/a.mp3')).toBe(true);
    for (const u of ['http://cdn.podhost.com/a.mp3', 'https://10.0.0.1/a.mp3', 'https://localhost/a.mp3', 'https://u:p@host.com/a.mp3', 'https://host.com:8443/a.mp3', 'https://nas.local/a.mp3', 'https://[::1]/a.mp3'])
      expect(isPublicHttps(u), u).toBe(false);
  });
  it('needs the feed on the verified domain, keeps pages only when on it', async () => {
    expect(await feedEpisodes('https://other.com/feed.xml', 'pod.example.org', 10, serve(rss))).toHaveProperty('error');
    const out = await feedEpisodes('https://pod.example.org/feed.xml', 'pod.example.org', 10, serve(rss));
    if ('error' in out) throw new Error(out.error);
    expect(out.episodes.map(e => e.audio)).toEqual(['https://cdn.podhost.com/show/ep2.mp3?x=1&y=2', 'https://cdn.podhost.com/show/ep1.mp3']);
    expect(out.episodes[1]!.page).toBeUndefined();
  });
  it('reports a feed without episodes or a failing feed', async () => {
    expect(await feedEpisodes('https://pod.example.org/feed.xml', 'pod.example.org', 10, serve('<rss/>'))).toHaveProperty('error');
    expect(await feedEpisodes('https://pod.example.org/feed.xml', 'pod.example.org', 10, serve('', 404))).toHaveProperty('error');
  });
});
