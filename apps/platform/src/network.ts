// Public impact of the hosted network (pagewatt.com/impact/):
//   GET /v1/network    work done by readers' browsers, in total and per day, by purpose.
//                      Counts only: no site list, no contributor, no money.
//
// Read from the capacity ledger in D1 (one row per site, day and kind: small). Work done for the open-data
// causes that ran until 18 Dec 2026 ("donated") is left out: causes were removed.
// Cached 2 minutes at the edge, so page views cost nothing past the first.

import type { Env } from './http.ts';
import { json } from './http.ts';
import { checksSince, type ChecksSummary } from './checks.ts';
import { d1, type Db } from './db.ts';

/**
 * Capacity kinds counted once each. "earned" mirrors "bought" and "sold" mirrors "market" (the same work,
 * seen from the other side), so those two are left out.
 */
const PURPOSE: Record<string, 'own' | 'exchange' | 'market' | 'platform'> = {
  own: 'own', bought: 'exchange', market: 'market', platform: 'platform'
};

const DAYS = 30;
const TTL = 120;

export interface NetworkImpact {
  at: number;
  /** Reference hours: 1 h = one hour of work on the reference device (1 credit = 1 s). */
  total: { tasks: number; referenceHours: number; byPurpose: Record<string, { tasks: number; referenceHours: number }> };
  days: Array<{ day: string; own: number; exchange: number; market: number; platform: number }>;
  contributors: { last30Days: number };
  sites: { contributing30Days: number };
  /** What the results of the last 30 days were for: useful, copies, tests, refused (checks.ts). Null before any was counted. */
  checks: ChecksSummary | null;
  /** Tasks of the last 30 days by kind of device (migration 0021, counted since 25 Dec 2026). Null before any was counted. */
  devices: {
    since: string; computers: number; mobile: number;
    /** Real-world speed: reference seconds of work per busy second (× the reference laptop at full GPU), null until 60 busy seconds. */
    speed: { computers: number | null; mobile: number | null };
  } | null;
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
    return { day, own: 0, exchange: 0, market: 0, platform: 0, ...perDay.get(day) };
  });
  const [contributors, sites] = db ? await Promise.all([
    db.first<{ n: number }>("SELECT COUNT(DISTINCT who) AS n FROM contributions WHERE day >= ? AND mode != 'cause'", since),
    db.first<{ n: number }>("SELECT COUNT(DISTINCT site) AS n FROM capacity WHERE day >= ? AND kind IN ('own', 'earned', 'sold', 'platform')", since)
  ]) : [null, null];
  const round = (x: number) => Math.round(x * 1e4) / 1e4; // hours to 0.36 s: small totals still show in minutes
  for (const b of Object.values(byPurpose)) b.referenceHours = round(b.referenceHours);
  return {
    at: now,
    total: { tasks, referenceHours: round(milli / 3.6e6), byPurpose },
    days,
    contributors: { last30Days: contributors?.n ?? 0 },
    sites: { contributing30Days: sites?.n ?? 0 },
    checks: db ? await checksSince(db, since) : null,
    devices: db ? await devicesSince(db, since) : null
  };
}

/** Busy time is recorded from this day (migration 0022): earlier rows have work but no busy time. */
const SPEED_SINCE = '2026-12-26';

async function devicesSince(db: Db, since: string): Promise<NetworkImpact['devices']> {
  const rows = await db.all<{ class: string; tasks: number; first: string; milli: number; busy: number }>(
    'SELECT class, SUM(tasks) AS tasks, MIN(day) AS first, SUM(CASE WHEN day >= ? THEN milli ELSE 0 END) AS milli, SUM(CASE WHEN day >= ? THEN busy_ms ELSE 0 END) AS busy FROM device_work WHERE day >= ? GROUP BY class', SPEED_SINCE, SPEED_SINCE, since).catch(() => []);
  if (!rows.length) return null;
  const row = (c: string) => rows.find(r => r.class === c);
  const speed = (c: string) => { const r = row(c); return r && r.busy >= 60_000 ? Math.round(r.milli / r.busy * 1000) / 1000 : null; };
  return { since: rows.map(r => r.first).sort()[0]!, computers: row('computer')?.tasks ?? 0, mobile: row('mobile')?.tasks ?? 0,
    speed: { computers: speed('computer'), mobile: speed('mobile') } };
}

/** GET /v1/network, cached at the edge. */
export async function networkRoute(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const cache = typeof caches !== 'undefined' ? (caches as unknown as { default: Cache }).default : null;
  // The cache key names the answer's shape: bump it when fields change, so no copy of an older shape is served.
  const key = new Request(new URL('/v1/network?shape=10', req.url).toString(), { method: 'GET' });
  const hit = await cache?.match(key);
  if (hit) return hit;
  const res = json(await networkImpact(env), 200, { 'cache-control': `public, max-age=60, s-maxage=${TTL}` });
  if (cache) { const put = cache.put(key, res.clone()); if (ctx) ctx.waitUntil(put); else await put; }
  return res;
}
