// One Durable Object per site: its queue lives in the object's own SQLite database.
// Every call for a site runs here, one at a time, so leases never hand out the same task twice.
// Sitemap jobs are read in steps, one alarm at a time; webhooks go out when a job finishes.

import { DurableObject } from 'cloudflare:workers';
import type { CreateJobRequest, JobSpec, JobStatus, LeaseRequest, SubmitRequest } from '@pagewatt/spec';
import { randomToken } from './db.ts';
import { Queue } from './queue.ts';
import { sendWebhook } from './webhook.ts';

const MAX_PAGE_BYTES = 2_000_000;
const UA = 'PageWatt-Collector/0.1 (+https://pagewatt.com)';

/** Fetches a public page or sitemap of the site. Refuses redirects to another host, non-text and huge files. */
async function fetchText(url: string): Promise<string | null> {
  const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,application/xml,text/xml;q=0.9' }, redirect: 'follow' });
  if (!r.ok || new URL(r.url).hostname !== new URL(url).hostname) return null;
  const type = r.headers.get('content-type') ?? '';
  if (!/text\/|xml/.test(type)) return null;
  if (Number(r.headers.get('content-length') ?? 0) > MAX_PAGE_BYTES) return null;
  const text = await r.text();
  return text.length > MAX_PAGE_BYTES ? null : text;
}

export class SiteQueue extends DurableObject<Record<string, unknown>> {
  private queue: Queue;
  private site = '';

  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    this.queue = new Queue({ exec: (q, ...p) => sql.exec(q, ...p).toArray() as any[] });
    this.queue.onJobDone = status => this.ctx.waitUntil(this.notify({ event: 'job.done', site: this.siteId(), job: status }).catch(() => {}));
  }

  private siteId() { return this.site || this.queue.getConfig('site_id') || ''; }
  /** Remembers which site this object is (for webhook payloads). */
  private seen(site: string) { if (site && !this.site) { this.site = site; if (!this.queue.getConfig('site_id')) this.queue.setConfig('site_id', site); } }

  createJob(site: string, req: CreateJobRequest) { this.seen(site); return this.queue.createJob(req); }

  async createSitemapJob(site: string, spec: JobSpec, sitemap: string, domain: string) {
    this.seen(site);
    const out = await this.queue.createSitemapJob(spec, sitemap, domain);
    if ('id' in out) await this.ctx.storage.setAlarm(Date.now());
    return out;
  }

  override async alarm() {
    const more = await this.queue.crawlStep(fetchText);
    if (more) await this.ctx.storage.setAlarm(Date.now() + 1000);
  }

  setJobState(id: string, state: 'active' | 'paused' | 'cancelled') { return this.queue.setJobState(id, state); }
  jobs() { return this.queue.jobs(); }
  spec(id: string) { return this.queue.spec(id); }
  status(id: string) { return this.queue.status(id); }
  catalog(id: string) { return this.queue.catalog(id); }
  results(id: string, after: number, limit: number) { return this.queue.results(id, after, limit); }
  info() { return this.queue.info(); }
  lease(req: LeaseRequest) { this.seen(req.site); return this.queue.lease(req); }
  submit(req: SubmitRequest) { return this.queue.submit(req); }

  // ---- Webhook ----

  webhook() { return { url: this.queue.getConfig('webhook_url') }; }

  /** Sets the webhook URL and returns a new signing secret (shown once). */
  setWebhook(site: string, url: string | null): { secret?: string } {
    this.seen(site);
    if (url === null) { this.queue.setConfig('webhook_url', null); this.queue.setConfig('webhook_secret', null); return {}; }
    const secret = `whsec_${randomToken(24)}`;
    this.queue.setConfig('webhook_url', url);
    this.queue.setConfig('webhook_secret', secret);
    return { secret };
  }

  async testWebhook(): Promise<{ status: number } | { error: string }> {
    try { return { status: await this.notify({ event: 'ping', site: this.siteId() }) }; }
    catch (e) { return { error: String((e as Error).message ?? e) }; }
  }

  private async notify(event: { event: string; site: string; job?: JobStatus }): Promise<number> {
    const url = this.queue.getConfig('webhook_url'), secret = this.queue.getConfig('webhook_secret');
    if (!url || !secret) throw new Error('no webhook set');
    return sendWebhook(url, secret, { ...event, at: new Date().toISOString() });
  }
}
