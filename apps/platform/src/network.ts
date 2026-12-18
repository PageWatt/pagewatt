// Public impact of the hosted network (pagewatt.com/impact/):
//   GET /v1/network    work done by readers' browsers, in total and per day, by purpose; the causes and
//                      their published datasets. Counts only: no site list, no contributor, no money.
//
// Read from the capacity ledger in D1 (one row per site, day and kind: small) and from each cause's queue.
// Cached 10 minutes at the edge, so page views cost nothing past the first.

import { publications, type Publication } from './publish.ts';
import type { JobStatus } from '@pagewatt/spec';
import type { Env } from './http.ts';
import { json } from './http.ts';
import { d1 } from './db.ts';

/** The causes on the hosted network (SPEC §3.3): open data only, results published openly. */
export const CAUSES = [
  { site: 'cause-open-books', name: 'Open books index', what: 'A search-by-meaning index of public-domain books (Project Gutenberg), built passage by passage.', license: 'CC0' }
];

/**
 * Capacity kinds counted once each. "earned" mirrors "bought" and "sold" mirrors "market" (the same work,
 * seen from the other side), so those two are left out.
 */
const PURPOSE: Record<string, 'own' | 'cause' | 'exchange' | 'market' | 'platform'> = {
  own: 'own', donated: 'cause', bought: 'exchange', market: 'market', platform: 'platform'
};

const DAYS = 30;
const TTL = 600;

export interface NetworkImpact {
  at: number;
  /** Reference hours: 1 h = one hour of work on the reference device (1 credit = 1 s). */
  total: { tasks: number; referenceHours: number; byPurpose: Record<string, { tasks: number; referenceHours: number }> };
  days: Array<{ day: string; own: number; cause: number; exchange: number; market: number; platform: number }>;
  contributors: { last30Days: number };
  sites: { contributing30Days: number };
  causes: Array<(typeof CAUSES)[number] & {
    tasks: number; done: number; verified: number;
    jobs: Array<{ id: string; name: string; state: string; tasks: number; done: number; results: string; catalog: string }>;
    /** Source documents (books), with their progress. */
    documents: Array<{ title: string; url: string; total: number; done: number }>;
    /** The most recently finished passages. */
    samples: Array<{ ref: string; title: string; url: string; text: string; verified: boolean; preview: number[]; at: number }>;
    /** Where the results are kept outside PageWatt (the Internet Archive). */
    published: Publication | null;
    /** The latest job: the one the search box opens. */
    searchJob: string | null;
    /** Insights: who gave, how much, how fast. Counts only. */
    insights: { donatingSites: number; contributors30Days: number; referenceHours: number; tasksLast7Days: number; perDay7: number; daysToFinish: number | null };
  }>;
}

export async function networkImpact(env: Env, now = Date.now()): Promise<NetworkImpact> {
  const db = env.DB ? d1(env.DB) : null;
  const since = new Date(now - (DAYS - 1) * 86400_000).toISOString().slice(0, 10);
  const rows = db ? await db.all<{ day: string; kind: string; tasks: number; milli: number; sites: number }>(
    `SELECT day, kind, SUM(tasks) AS tasks, SUM(milli) AS milli, COUNT(DISTINCT site) AS sites FROM capacity GROUP BY day, kind`) : [];
  const byPurpose: NetworkImpact['total']['byPurpose'] = {};
  const perDay = new Map<string, Record<string, number>>();
  let tasks = 0, milli = 0;
  for (const r of rows) {
    const p = PURPOSE[r.kind];
    if (!p) continue;
    const b = (byPurpose[p] ??= { tasks: 0, referenceHours: 0 });
    b.tasks += r.tasks; b.referenceHours += r.milli / 3.6e6;
    tasks += r.tasks; milli += r.milli;
    if (r.day >= since) {
      const d = perDay.get(r.day) ?? {};
      d[p] = (d[p] ?? 0) + r.tasks;
      perDay.set(r.day, d);
    }
  }
  const days = Array.from({ length: DAYS }, (_, i) => {
    const day = new Date(Date.parse(since) + i * 86400_000).toISOString().slice(0, 10);
    return { day, own: 0, cause: 0, exchange: 0, market: 0, platform: 0, ...perDay.get(day) };
  });
  const [contributors, sites] = db ? await Promise.all([
    db.first<{ n: number }>('SELECT COUNT(DISTINCT who) AS n FROM contributions WHERE day >= ?', since),
    db.first<{ n: number }>("SELECT COUNT(DISTINCT site) AS n FROM capacity WHERE day >= ? AND kind IN ('own', 'earned', 'donated', 'sold', 'platform')", since)
  ]) : [null, null];
  const week = new Date(now - 6 * 86400_000).toISOString().slice(0, 10);
  const [donatingSites, causeContributors] = db ? await Promise.all([
    db.first<{ n: number }>("SELECT COUNT(DISTINCT site) AS n FROM capacity WHERE kind = 'donated'"),
    db.first<{ n: number }>("SELECT COUNT(DISTINCT who) AS n FROM contributions WHERE mode = 'cause' AND day >= ?", since)
  ]) : [null, null];
  const causeTasks7 = rows.filter(r => r.kind === 'donated' && r.day >= week).reduce((a, r) => a + r.tasks, 0);
  const causes = await Promise.all(CAUSES.map(async c => {
    const stub = env.SITES.get(env.SITES.idFromName(c.site));
    const list = await stub.jobs().catch(() => [] as JobStatus[]);
    const jobs = list.filter(j => j.state !== 'cancelled' && j.state !== 'failed').map(j => ({
      id: j.id, name: j.name, state: j.state, tasks: j.tasks, done: j.done,
      results: `https://api.pagewatt.com/v1/sites/${c.site}/jobs/${j.id}/results`,
      catalog: `https://api.pagewatt.com/v1/sites/${c.site}/jobs/${j.id}/catalog`
    }));
    const documents = (await Promise.all(jobs.map(j => stub.documents(j.id).catch(() => [])))).flat();
    const samples = (await Promise.all(jobs.map(j => stub.samples(j.id, 6).catch(() => [])))).flat().sort((a, b) => b.at - a.at).slice(0, 6);
    const tasks = jobs.reduce((a, j) => a + j.tasks, 0), done = jobs.reduce((a, j) => a + j.done, 0);
    // One cause today: the donated capacity is all its own. With more causes, split by site.
    const perDay7 = Math.round(causeTasks7 / 7);
    const published = (await publications(env, { [c.site]: jobs.map(j => j.id) }).catch(() => ({} as Record<string, Publication>)))[c.site] ?? null;
    return { ...c, tasks, done, verified: list.reduce((a, j) => a + (j.verified ?? 0), 0), jobs, documents, samples, published, searchJob: jobs.find(j => j.done > 0)?.id ?? null,
      insights: { donatingSites: donatingSites?.n ?? 0, contributors30Days: causeContributors?.n ?? 0, referenceHours: Math.round((byPurpose.cause?.referenceHours ?? 0) * 1000) / 1000,
        tasksLast7Days: causeTasks7, perDay7, daysToFinish: perDay7 > 0 && tasks > done ? Math.ceil((tasks - done) / perDay7) : null } };
  }));
  const round = (x: number) => Math.round(x * 100) / 100;
  for (const b of Object.values(byPurpose)) b.referenceHours = round(b.referenceHours);
  return {
    at: now,
    total: { tasks, referenceHours: round(milli / 3.6e6), byPurpose },
    days,
    contributors: { last30Days: contributors?.n ?? 0 },
    sites: { contributing30Days: sites?.n ?? 0 },
    causes
  };
}

/** GET /v1/network, cached at the edge. */
export async function networkRoute(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const cache = typeof caches !== 'undefined' ? (caches as unknown as { default: Cache }).default : null;
  // The cache key names the answer's shape: bump it when fields change, so no copy of an older shape is served.
  const key = new Request(new URL('/v1/network?shape=5', req.url).toString(), { method: 'GET' });
  const hit = await cache?.match(key);
  if (hit) return hit;
  const res = json(await networkImpact(env), 200, { 'cache-control': `public, max-age=60, s-maxage=${TTL}` });
  if (cache) { const put = cache.put(key, res.clone()); if (ctx) ctx.waitUntil(put); else await put; }
  return res;
}
