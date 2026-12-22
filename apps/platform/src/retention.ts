// Results of finished jobs are erased RESULT_DAYS after the job ended (Queue.retention), except those in use: the
// search index a site's widget reads, and watched jobs. Owners are emailed WARN_DAYS before; the operator's own
// organizations are not emailed (the demo sites' jobs end every day).
//
// Each site's queue is its own Durable Object, so an hourly run visits up to PER_RUN of them, continuing where the
// previous run stopped, and records each queue's size for the admin console.

import type { Env } from './http.ts';
import { d1, type Db } from './db.ts';
import { dashboard, sendEmail } from './auth.ts';
import { ownOrgs } from './direct-routes.ts';
import { OWN_PAGES } from './own-pages.ts';
import { RESULT_DAYS } from './queue.ts';

const PER_RUN = 200, CURSOR = 'retention_cursor';

/** Every queue: registered sites, buyers' order queues, private fleets, and the platform's own sites. */
async function queues(db: Db): Promise<string[]> {
  const rows = await db.all<{ id: string }>('SELECT id FROM sites UNION SELECT site FROM buyers UNION SELECT site FROM fleet_settings');
  return [...new Set([...rows.map(r => r.id), ...Object.keys(OWN_PAGES), 'demo'])].sort();
}

/** The organization a queue belongs to, for warnings. */
async function orgOf(db: Db, site: string): Promise<string | null> {
  return (await db.first<{ org: string }>('SELECT org FROM sites WHERE id = ? AND org IS NOT NULL UNION SELECT owner FROM buyers WHERE site = ? UNION SELECT org FROM fleet_settings WHERE site = ? LIMIT 1', site, site, site))?.org ?? null;
}

const day = (t: number) => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

export async function retentionRun(env: Env, now = Date.now()) {
  if (!env.DB) return null;
  const db = d1(env.DB), all = await queues(db);
  const after = (await db.first<{ value: string }>('SELECT value FROM admin_settings WHERE key = ?', CURSOR))?.value ?? '';
  const batch = [...all.filter(s => s > after), ...all.filter(s => s <= after)].slice(0, PER_RUN);
  const own = new Set(await ownOrgs(env));
  let visited = 0, erased = 0, warned = 0;
  for (const site of batch) {
    const q = env.SITES.get(env.SITES.idFromName(site));
    const r = await q.retention().catch(e => { console.log('retention', site, (e as Error).message); return null; });
    if (!r) continue;
    visited++; erased += r.erased.length; warned += r.warn.length;
    await db.run(`INSERT INTO queue_storage (site, bytes, jobs, checked) VALUES (?, ?, ?, ?)
      ON CONFLICT (site) DO UPDATE SET bytes = excluded.bytes, jobs = excluded.jobs, checked = excluded.checked`, site, r.bytes, r.jobs, now);
    if (!r.warn.length && !r.erased.length) continue;
    const org = await orgOf(db, site);
    for (const j of r.erased) await db.run(`INSERT INTO audit (org, at, actor, actor_email, action, target, detail) VALUES (?, ?, NULL, NULL, 'job.erased', ?, ?)`,
      org, now, j.name, `${j.id}: results erased ${RESULT_DAYS} days after the job ended`).catch(() => {});
    if (r.warn.length && org && !own.has(org)) await warn(env, db, org, site, r.warn);
  }
  if (batch.length) await db.run(`INSERT INTO admin_settings (key, value, updated) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated = excluded.updated`,
    CURSOR, batch.at(-1)!, now);
  return { queues: all.length, visited, erased, warned };
}

async function warn(env: Env, db: Db, org: string, site: string, jobs: Array<{ name: string; erases: number }>) {
  const to = await db.all<{ email: string }>(`SELECT o.email FROM members m JOIN owners o ON o.id = m.owner WHERE m.org = ? AND m.role IN ('owner', 'admin', 'developer')`, org);
  const domain = (await db.first<{ domain: string }>('SELECT domain FROM sites WHERE id = ?', site))?.domain;
  const where = domain ? ` of ${domain}` : '';
  const list = jobs.map(j => `- ${j.name}: ${day(j.erases)}`).join('\n');
  const text = `The results of ${jobs.length === 1 ? 'a finished job' : `${jobs.length} finished jobs`}${where} will be erased ${RESULT_DAYS} days after the job ended:\n\n${list}\n\n`
    + `Results that are still needed can be downloaded before then from the dashboard or with the API.\n\n${dashboard(env)}`;
  const html = `<p>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n\n/g, '</p><p>').replace(/\n/g, '<br>')}</p>`;
  await Promise.allSettled(to.map(p => sendEmail(env, p.email, `PageWatt: results${where} will be erased on ${day(Math.min(...jobs.map(j => j.erases)))}`, text, html)));
}

export interface StorageRow { site: string; bytes: number; jobs: number; checked: number }
/** Admin console: queues by size, and the total. */
export async function storage(db: Db) {
  const rows = await db.all<StorageRow>('SELECT site, bytes, jobs, checked FROM queue_storage ORDER BY bytes DESC');
  return { total: rows.reduce((n, r) => n + r.bytes, 0), queues: rows.length, top: rows.slice(0, 20) };
}
