// GET /v1/project: public numbers about the software (npm, PyPI, GitHub, Edge Add-ons), for pagewatt.com.
//
// The platform asks each source at most once an hour, when someone reads the numbers, and keeps the answer in
// admin_settings. Visitors' browsers therefore contact none of these services. A source that does not answer
// keeps its last known numbers.

import type { Db } from './db.ts';

const KEY = 'project_stats', HOUR = 3600_000;
const REPO = 'PageWatt/pagewatt', PACKAGE = 'pagewatt', EDGE = 'haneomdpcjmeennofjdfndkllpnhncpf';

export interface ProjectStats {
  /** Downloads over the last 30 days, as counted by each registry (automated downloads included on npm). */
  npm?: { version: string; downloads30Days: number };
  pypi?: { version: string; downloads30Days: number };
  github?: { stars: number; forks: number; workerDownloads: number };
  edge?: { users: number };
}

export async function readSources(fetcher: typeof fetch): Promise<ProjectStats> {
  const get = async (url: string) => {
    const r = await fetcher(url, { headers: { accept: 'application/json', 'user-agent': 'package-stats' }, signal: AbortSignal.timeout(6000) });
    if (!r.ok) throw new Error(String(r.status));
    return r.json() as Promise<any>;
  };
  const count = (v: unknown) => { if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error('no count'); return Math.round(v); };
  const version = (v: unknown) => { if (typeof v !== 'string' || !/^[\w.+-]{1,40}$/.test(v)) throw new Error('no version'); return v; };
  const sources: { [K in keyof Required<ProjectStats>]: () => Promise<Required<ProjectStats>[K]> } = {
    npm: async () => {
      const [d, p] = await Promise.all([get(`https://api.npmjs.org/downloads/point/last-month/${PACKAGE}`), get(`https://registry.npmjs.org/${PACKAGE}/latest`)]);
      return { version: version(p.version), downloads30Days: count(d.downloads) };
    },
    pypi: async () => {
      const [d, p] = await Promise.all([get(`https://pypistats.org/api/packages/${PACKAGE}/recent`), get(`https://pypi.org/pypi/${PACKAGE}/json`)]);
      return { version: version(p.info?.version), downloads30Days: count(d.data?.last_month) };
    },
    github: async () => {
      const [r, releases] = await Promise.all([get(`https://api.github.com/repos/${REPO}`), get(`https://api.github.com/repos/${REPO}/releases?per_page=100`)]);
      const files = (releases as any[]).flatMap(x => x.assets as any[]).filter(a => /^pagewatt-worker/.test(a.name));
      return { stars: count(r.stargazers_count), forks: count(r.forks_count), workerDownloads: files.reduce((n, a) => n + count(a.download_count), 0) };
    },
    edge: async () => ({ users: count((await get(`https://microsoftedge.microsoft.com/addons/getproductdetailsbycrxid/${EDGE}`)).activeInstallCount) })
  };
  const out: Record<string, unknown> = {};
  await Promise.all(Object.entries(sources).map(async ([k, read]) => { try { out[k] = await read(); } catch (e) { console.log('project stats', k, (e as Error).message); } }));
  return out as ProjectStats;
}

export async function projectStats(db: Db, now = Date.now(), fetcher: typeof fetch = fetch): Promise<ProjectStats & { at: number }> {
  const row = await db.first<{ value: string; updated: number }>('SELECT value, updated FROM admin_settings WHERE key = ?', KEY);
  const last = row ? JSON.parse(row.value) as ProjectStats : {};
  if (row && now - row.updated < HOUR) return { at: row.updated, ...last };
  const stats = { ...last, ...await readSources(fetcher) };
  await db.run('INSERT INTO admin_settings (key, value, updated) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated = excluded.updated', KEY, JSON.stringify(stats), now);
  return { at: now, ...stats };
}
