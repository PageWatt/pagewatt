// Serves the demo sites (and the notes of demo.pagewatt.com) from dist/<site>/ by host name. /notes.json gives what the market's work has produced
// for the site so far: for each job name, the results by text id. Read from the site's queue at most every 5 minutes.
// audiobooks.pagewatt.com also serves /transcripts/<book>.json (one book's part of /notes.json); space-images.pagewatt.com
// serves /img/<nasa id>: the image from NASA's server with a CORS header, so that readers' browsers can describe it;
// artworks.pagewatt.com does the same for the Cleveland Museum of Art's images (/img/<accession>/<file>_web.jpg).

interface Status { id: string; name: string; state: string; created: number; done: number; tasks: number }
interface Queue { jobs(): Promise<Status[]>; results(job: string, after: number, limit: number): Promise<Array<{ seq: number; ref: string; output: unknown }>> }
interface Env { ASSETS: Fetcher; SITES: DurableObjectNamespace }

const SITES: Record<string, { dir: string; id: string; jobs: string[] }> = {
  'poems.pagewatt.com': { dir: 'poems', id: 'poems-pagewatt-com', jobs: ['poem-notes', 'poem-tone'] },
  'candle.pagewatt.com': { dir: 'candle', id: 'candle-pagewatt-com', jobs: ['candle-summaries', 'candle-questions'] },
  'audiobooks.pagewatt.com': { dir: 'audiobooks', id: 'audiobooks-pagewatt-com', jobs: ['audiobook-transcripts'] },
  'space-images.pagewatt.com': { dir: 'space-images', id: 'space-images-pagewatt-com', jobs: ['space-image-descriptions'] },
  'artworks.pagewatt.com': { dir: 'artworks', id: 'artworks-pagewatt-com', jobs: ['artwork-descriptions'] },
  // Static copies of a WordPress site and a MediaWiki wiki that run PageWatt's plugin and extension (scripts/wordpress.ts, scripts/wiki.ts).
  'wordpress.pagewatt.com': { dir: 'wordpress', id: 'wordpress-pagewatt-com', jobs: [] },
  'wiki.pagewatt.com': { dir: 'wiki', id: 'wiki-pagewatt-com', jobs: [] },
  // One page that runs the trial-factoring program on demand; no jobs.
  'math.pagewatt.com': { dir: 'math', id: 'math-pagewatt-com', jobs: [] },
  // Only /notes.json: the pages are served by apps/demo.
  'demo.pagewatt.com': { dir: 'shared', id: 'demo-pagewatt-com', jobs: ['fable-notes', 'fable-tone'] }
};

async function notes(env: Env, site: { id: string; jobs: string[] }) {
  const q = env.SITES.get(env.SITES.idFromName(site.id)) as unknown as Queue;
  const all = (await q.jobs()).sort((a, b) => b.created - a.created), out: Record<string, { at: number; results: Record<string, unknown> }> = {};
  for (const name of site.jobs) {
    // The latest complete round, with the results of the round in progress over it.
    const rounds = all.filter(j => j.name === name && j.done > 0);
    const use = [rounds.find(j => j.state === 'done'), rounds.find(j => j.state === 'active')].filter(j => j !== undefined);
    const results: Record<string, unknown> = {};
    for (const j of use) for (let after = -1; ;) {
      const page = await q.results(j.id, after, 500);
      for (const r of page) results[r.ref] = r.output;
      if (page.length < 500) break;
      after = page[page.length - 1]!.seq;
    }
    out[name] = { at: rounds[0]?.created ?? 0, results };
  }
  return out;
}

/** The site's notes, cached for 5 minutes. */
async function cachedNotes(env: Env, ctx: ExecutionContext, origin: string, site: { id: string; jobs: string[] }): Promise<Response> {
  const key = new Request(`${origin}/notes.json`), hit = await caches.default.match(key);
  if (hit) return hit;
  const res = Response.json(await notes(env, site), { headers: { 'cache-control': 'public, max-age=300' } });
  ctx.waitUntil(caches.default.put(key, res.clone()));
  return res;
}

/** A NASA image (only from images-assets.nasa.gov), with the largest preview size that exists, cached for a day. */
async function nasaImage(id: string, ctx: ExecutionContext): Promise<Response> {
  if (!/^[\w.-]{1,100}$/.test(id)) return new Response('Not found', { status: 404 });
  const key = new Request(`https://space-images.pagewatt.com/img/${id}`), hit = await caches.default.match(key);
  if (hit) return hit;
  for (const size of ['medium', 'small', 'thumb']) {
    const r = await fetch(`https://images-assets.nasa.gov/image/${id}/${id}~${size}.jpg`);
    if (!r.ok || !(r.headers.get('content-type') ?? '').startsWith('image/jpeg')) continue;
    const res = new Response(r.body, { headers: { 'content-type': 'image/jpeg', 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' } });
    ctx.waitUntil(caches.default.put(key, res.clone()));
    return res;
  }
  return new Response('Not found', { status: 404 });
}

/** An image of the Cleveland Museum of Art's open-access CDN (only that host and its _web.jpg files), cached for a day. */
async function artImage(path: string, ctx: ExecutionContext): Promise<Response> {
  const key = new Request(`https://artworks.pagewatt.com/img/${path}`), hit = await caches.default.match(key);
  if (hit) return hit;
  const r = await fetch(`https://openaccess-cdn.clevelandart.org/${path}`);
  if (!r.ok || !(r.headers.get('content-type') ?? '').startsWith('image/jpeg')) return new Response('Not found', { status: 404 });
  const res = new Response(r.body, { headers: { 'content-type': 'image/jpeg', 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' } });
  ctx.waitUntil(caches.default.put(key, res.clone()));
  return res;
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url), site = SITES[url.hostname];
    if (!site) return new Response('Not found', { status: 404 });
    if (url.pathname === '/notes.json') return cachedNotes(env, ctx, url.origin, site);
    if (site.dir === 'wiki' && url.pathname === '/') return Response.redirect(`${url.origin}/wiki/Main_Page`, 301);
    const book = url.hostname === 'audiobooks.pagewatt.com' && url.pathname.match(/^\/transcripts\/([a-z0-9-]{1,80})\.json$/);
    if (book) {
      // One book's windows: refs of https://audiobooks.pagewatt.com/b/<book>?c=<chapter>#t=<start>,<end>.
      const all = await (await cachedNotes(env, ctx, url.origin, site)).json() as Record<string, { results: Record<string, unknown> }>;
      const prefix = `https://audiobooks.pagewatt.com/b/${book[1]}?`, results = all['audiobook-transcripts']?.results ?? {};
      return Response.json(Object.fromEntries(Object.entries(results).filter(([ref]) => ref.startsWith(prefix))), { headers: { 'cache-control': 'public, max-age=300' } });
    }
    const img = url.hostname === 'space-images.pagewatt.com' && url.pathname.match(/^\/img\/([^/]+)$/);
    if (img) return nasaImage(decodeURIComponent(img[1]!), ctx);
    const art = url.hostname === 'artworks.pagewatt.com' && url.pathname.match(/^\/img\/([\w.-]{1,40}\/[\w.-]{1,80}_web\.jpg)$/);
    if (art) return artImage(art[1]!, ctx);
    // A colon is saved as a tilde (scripts/snapshot.ts): MediaWiki's Special: pages.
    const named = url.pathname.replace(/:|%3A/gi, '~');
    const path = named === '/' ? '/index.html' : /\.[a-z0-9]+$/.test(named) ? named : `${named.replace(/\/$/, '')}.html`;
    const own = await env.ASSETS.fetch(new URL(`/${site.dir}${path}`, url.origin));
    if (own.status !== 404) return own;
    // Image pages whose NASA id has a dot (/i/abc.def): the page is /i/abc.def.html.
    if (path !== url.pathname || !url.pathname.startsWith('/i/')) return env.ASSETS.fetch(new URL(`/shared${path}`, url.origin));
    const page = await env.ASSETS.fetch(new URL(`/${site.dir}${path}.html`, url.origin));
    return page.status === 404 ? env.ASSETS.fetch(new URL(`/shared${path}`, url.origin)) : page;
  }
} satisfies ExportedHandler<Env>;
