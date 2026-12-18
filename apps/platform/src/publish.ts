// Publishing cause results where they outlive PageWatt: the Internet Archive.
//
// Once a day (and on demand from the admin console), each cause job with newly finished work is written as one
// gzipped JSON Lines file to the cause's Internet Archive item, through the archive's S3-like API:
//   PUT https://s3.us.archive.org/<item>/<file>   (authorization: LOW <access>:<secret>)
// Anyone may upload to the archive; no one has to approve. The files carry the cause's license (CC0) and are
// kept by the archive whether or not PageWatt keeps running.
//
// Secrets: IA_ACCESS_KEY and IA_SECRET_KEY (archive.org/account/s3.php). Without them nothing is published and the
// impact page says so.

import type { Env } from './http.ts';
import { d1 } from './db.ts';
import { CAUSES } from './network.ts';

const S3 = 'https://s3.us.archive.org';
const CC0 = 'https://creativecommons.org/publicdomain/zero/1.0/';

export interface PublishedFile { job: string; name: string; done: number; at: number; bytes: number; url: string }
export interface Publication { archive: 'Internet Archive'; item: string; itemUrl: string; configured: boolean; files: PublishedFile[] }

export const archiveItem = (site: string) => `pagewatt-${site.replace(/^cause-/, '')}-index`;
const fileName = (jobName: string) => `${jobName}.jsonl.gz`;
const key = (job: string) => `publish:${job}`;

async function getSetting(env: Env, k: string) {
  if (!env.DB) return null;
  return (await d1(env.DB).first<{ value: string }>('SELECT value FROM admin_settings WHERE key = ?', k))?.value ?? null;
}
async function putSetting(env: Env, k: string, v: string, now: number) {
  if (!env.DB) return;
  await d1(env.DB).run('INSERT INTO admin_settings (key, value, updated) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated = excluded.updated', k, v, now);
}

/** What each cause has published so far (for the impact page and the admin console). */
export async function publications(env: Env, jobs: Record<string, string[]>): Promise<Record<string, Publication>> {
  const out: Record<string, Publication> = {};
  for (const c of CAUSES) {
    const item = archiveItem(c.site);
    const files: PublishedFile[] = [];
    for (const j of jobs[c.site] ?? []) {
      const v = await getSetting(env, key(j)).catch(() => null);
      if (v) files.push(JSON.parse(v) as PublishedFile);
    }
    out[c.site] = { archive: 'Internet Archive', item, itemUrl: `https://archive.org/details/${item}`, configured: !!(env.IA_ACCESS_KEY && env.IA_SECRET_KEY), files };
  }
  return out;
}

/** One line per finished passage: where it comes from, its text, the vector a browser computed, and whether a second browser checked it. */
async function buildFile(stub: { catalog(id: string): Promise<Array<{ ref: string; title: string; url: string; text: string }>>; results(id: string, after: number, limit: number): Promise<Array<{ seq: number; ref: string; output: unknown; verified: boolean }>> }, job: string) {
  const catalog = new Map((await stub.catalog(job)).map(p => [p.ref, p]));
  const gzip = new CompressionStream('gzip');
  const writer = gzip.writable.getWriter();
  const bytes = new Response(gzip.readable).arrayBuffer();
  const enc = new TextEncoder();
  let lines = 0;
  for (let after = -1; ;) {
    const page = await stub.results(job, after, 1000);
    for (const r of page) {
      const p = catalog.get(r.ref);
      await writer.write(enc.encode(JSON.stringify({ ref: r.ref, title: p?.title ?? '', source: p?.url ?? '', text: p?.text ?? '', vector: r.output, checkedTwice: r.verified }) + '\n'));
      lines++;
    }
    if (page.length < 1000) break;
    after = page[page.length - 1]!.seq;
  }
  await writer.close();
  return { body: new Uint8Array(await bytes), lines };
}

/**
 * Publishes every cause job whose finished count changed since its last upload. Returns what it did, per job.
 * `fetcher` is the network (tests pass a fake).
 */
export async function publishCauses(env: Env, now = Date.now(), fetcher: typeof fetch = fetch): Promise<Array<{ job: string; result: string }>> {
  if (!env.IA_ACCESS_KEY || !env.IA_SECRET_KEY) return [{ job: '*', result: 'not configured: set IA_ACCESS_KEY and IA_SECRET_KEY' }];
  const report: Array<{ job: string; result: string }> = [];
  for (const c of CAUSES) {
    const item = archiveItem(c.site);
    const stub = env.SITES.get(env.SITES.idFromName(c.site));
    const jobs = (await stub.jobs()).filter(j => j.done > 0);
    for (const j of jobs) {
      const last = await getSetting(env, key(j.id)).then(v => (v ? (JSON.parse(v) as PublishedFile) : null));
      if (last && last.done === j.done) { report.push({ job: j.id, result: 'unchanged' }); continue; }
      const { body, lines } = await buildFile(stub, j.id);
      const name = fileName(j.name);
      const res = await fetcher(`${S3}/${item}/${encodeURIComponent(name)}`, {
        method: 'PUT',
        body,
        headers: {
          authorization: `LOW ${env.IA_ACCESS_KEY}:${env.IA_SECRET_KEY}`,
          'content-type': 'application/gzip',
          'content-length': String(body.byteLength),
          'x-amz-auto-make-bucket': '1',
          'x-archive-keep-old-version': '0',
          'x-archive-meta-mediatype': 'data',
          'x-archive-meta-title': `${c.name} (PageWatt)`,
          'x-archive-meta-description': `${c.what} Each line: a passage of a public-domain book, its source, and the 384-number vector (all-MiniLM-L6-v2) that readers' browsers computed for it on the PageWatt network. Updated as the work goes on. License: CC0.`,
          'x-archive-meta-creator': 'PageWatt',
          'x-archive-meta-licenseurl': CC0,
          'x-archive-meta-subject': 'embeddings;semantic search;public domain;Project Gutenberg;open data',
          'x-archive-meta-language': 'eng'
        }
      });
      if (!res.ok) { report.push({ job: j.id, result: `upload failed: ${res.status} ${(await res.text()).slice(0, 200)}` }); continue; }
      const file: PublishedFile = { job: j.id, name, done: lines, at: now, bytes: body.byteLength, url: `https://archive.org/download/${item}/${encodeURIComponent(name)}` };
      await putSetting(env, key(j.id), JSON.stringify(file), now);
      report.push({ job: j.id, result: `published ${lines} passages (${Math.round(body.byteLength / 1024)} KB)` });
    }
  }
  return report;
}
