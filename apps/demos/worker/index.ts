// Serves two demo sites (and the notes of demo.pagewatt.com) from dist/<site>/ by host name. /notes.json gives what the market's work has produced
// for the site so far: for each job name, the results by text id. Read from the site's queue at most every 5 minutes.

interface Status { id: string; name: string; state: string; created: number; done: number; tasks: number }
interface Queue { jobs(): Promise<Status[]>; results(job: string, after: number, limit: number): Promise<Array<{ seq: number; ref: string; output: unknown }>> }
interface Env { ASSETS: Fetcher; SITES: DurableObjectNamespace }

const SITES: Record<string, { dir: string; id: string; jobs: string[] }> = {
  'poems.pagewatt.com': { dir: 'poems', id: 'poems-pagewatt-com', jobs: ['poem-notes', 'poem-tone'] },
  'candle.pagewatt.com': { dir: 'candle', id: 'candle-pagewatt-com', jobs: ['candle-summaries', 'candle-questions'] },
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

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url), site = SITES[url.hostname];
    if (!site) return new Response('Not found', { status: 404 });
    if (url.pathname === '/notes.json') {
      const key = new Request(`${url.origin}/notes.json`), hit = await caches.default.match(key);
      if (hit) return hit;
      const res = Response.json(await notes(env, site), { headers: { 'cache-control': 'public, max-age=300' } });
      ctx.waitUntil(caches.default.put(key, res.clone()));
      return res;
    }
    const path = url.pathname === '/' ? '/index.html' : /\.[a-z0-9]+$/.test(url.pathname) ? url.pathname : `${url.pathname.replace(/\/$/, '')}.html`;
    const own = await env.ASSETS.fetch(new URL(`/${site.dir}${path}`, url.origin));
    return own.status === 404 ? env.ASSETS.fetch(new URL(`/shared${path}`, url.origin)) : own;
  }
} satisfies ExportedHandler<Env>;
