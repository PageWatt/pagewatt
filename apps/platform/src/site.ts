// One Durable Object per site: its queue lives in the object's own SQLite database.
// Every call for a site runs here, one at a time, so leases never hand out the same task twice.
// It also settles credits in the ledger (D1), keeps the exchange directory current, reads sitemap
// jobs in steps (alarms), and sends webhooks when a job finishes.

import { DurableObject } from 'cloudflare:workers';
import type { CreateJobRequest, JobSpec, JobStatus, LeaseRequest, LeaseResponse, OrderSource, SubmitRequest, SubmitResponse } from '@pagewatt/spec';
import { addChecks, checksTotal, type Checks } from './checks.ts';
import { d1, randomToken, sha256 } from './db.ts';
import type { Directory } from './directory.ts';
import { taskInfo } from '@pagewatt/spec';
import { expandAudio } from './audio.ts';
import { Contributors, whoOf } from './impact.ts';
import { escrowAccount, Ledger, siteAccount } from './ledger.ts';
import type { MarketDO } from './market-do.ts';
import { LEASE_TTL_SECONDS, Queue, type Outside, type Settlement } from './queue.ts';
import { sendWebhook } from './webhook.ts';
import { recordSpeedSample, refreshSpeeds } from './models.ts';

const MAX_PAGE_BYTES = 2_000_000;
const UA = 'PageWatt-Collector/0.1 (+https://pagewatt.com)';

interface SiteEnv { DB?: D1Database; DIRECTORY?: DurableObjectNamespace<Directory>; MARKET?: DurableObjectNamespace<MarketDO> }

/** Fetches a public page or sitemap of the site. Refuses redirects to another host, non-text and huge files. */
async function fetchText(url: string): Promise<string | null> {
  const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,application/xml,text/xml;q=0.9' }, redirect: 'follow' });
  if (!r.ok || new URL(r.url).hostname !== new URL(url).hostname) return null;
  const type = r.headers.get('content-type') ?? '';
  if (!/text\/|xml|json/.test(type)) return null; // pages, sitemaps, and order source lists (text or JSON Lines)
  if (Number(r.headers.get('content-length') ?? 0) > MAX_PAGE_BYTES) return null;
  const text = await r.text();
  return text.length > MAX_PAGE_BYTES ? null : text;
}

/** A ledger movement or capacity count, as kept for retry. */
type LedgerItem =
  | { op: 'transfer'; from: string; to: string; milli: number; kind: string; memo: string }
  | { op: 'record'; site: string; kind: 'own' | 'earned' | 'bought' | 'donated' | 'platform' | 'sold' | 'market' | 'math'; milli: number; tasks: number }
  | { op: 'contribution'; who: string; site: string; mode: string; tasks: number; milli: number; busyMs: number; visits: number; fleet?: boolean }
  | { op: 'device'; contributor: string; tasks: number; milli: number; busyMs: number }
  | { op: 'checks'; day: string; checks: Checks }
  | { op: 'devclass'; day: string; mobile: boolean; tasks: number; milli: number; busy: number };

export class SiteQueue extends DurableObject<SiteEnv> {
  private queue: Queue;
  private site = '';
  private ledger: Ledger | null;
  private contributors: Contributors | null;

  constructor(ctx: DurableObjectState, env: SiteEnv) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    this.queue = new Queue({ exec: (q, ...p) => sql.exec(q, ...p).toArray() as any[] });
    this.ledger = env.DB ? new Ledger(d1(env.DB)) : null;
    this.contributors = env.DB ? new Contributors(d1(env.DB)) : null;
    this.queue.onJobDone = status => this.ctx.waitUntil(this.jobEnded(status));
  }

  private siteId() { return this.site || this.queue.getConfig('site_id') || ''; }
  /** Remembers which site this object is (for webhooks, the ledger and the directory). */
  private seen(site: string) { if (site && !this.site) { this.site = site; if (!this.queue.getConfig('site_id')) this.queue.setConfig('site_id', site); } }

  // ---- Jobs ----

  async createJob(site: string, req: CreateJobRequest) {
    this.seen(site);
    // Long audio files become windows of chunking.max seconds (30 by default).
    let audio = false;
    try { audio = taskInfo(req.spec).input === 'audio'; } catch { /* invalid spec: createJob reports it */ }
    if (audio && Array.isArray(req.inputs)) {
      const max = req.spec.chunking?.unit === 'seconds' ? req.spec.chunking.max : 30;
      const expanded = await expandAudio(req.inputs, max, undefined, req.spec.chunking?.overlap ?? 0);
      if ('errors' in expanded) return expanded;
      req = { ...req, inputs: expanded.inputs };
    }
    const out = await this.queue.createJob(req);
    if ('id' in out) await this.syncDirectory();
    return out;
  }

  /** A buyer order's job reading its inputs from a source (OrderSource); the crawl starts now. */
  async createSourceJob(site: string, spec: JobSpec, from: OrderSource) {
    this.seen(site);
    const out = this.queue.createSourceJob(spec, from);
    if ('id' in out) await this.ctx.storage.setAlarm(Date.now());
    return out;
  }

  async createSitemapJob(site: string, spec: JobSpec, sitemap: string, domain: string, watchHours?: number, opts: { onlyMissingAlt?: boolean } = {}) {
    this.seen(site);
    const out = await this.queue.createSitemapJob(spec, sitemap, domain, watchHours, opts);
    if ('id' in out) await this.ctx.storage.setAlarm(Date.now());
    return out;
  }

  /** Crawl steps, leftover credits of ended jobs, and ledger writes to retry. */
  override async alarm() {
    // Erasing a large job: one step per alarm, so no call runs long.
    if (this.queue.eraseStep()) await this.ctx.storage.setAlarm(Date.now() + 1000);
    this.queue.dueWatches();
    const more = await this.queue.crawlStep(fetchText);
    if (!more) await this.syncDirectory();
    for (const job of this.queue.exchangeJobs()) await this.refund(job);
    for (const u of this.queue.unsettled()) if (await this.apply(u.item, false)) this.queue.dropUnsettled(u.id);
    if (more) await this.ctx.storage.setAlarm(Date.now() + 1000);
    else if (this.queue.unsettled().length) await this.ctx.storage.setAlarm(Date.now() + 60_000);
  }

  async setJobState(id: string, state: 'active' | 'paused' | 'cancelled') {
    const ok = this.queue.setJobState(id, state);
    if (ok) {
      if (state === 'cancelled') await this.endExchange(id);
      await this.syncDirectory();
    }
    return ok;
  }

  jobs() { return this.queue.jobs(); }

  // ---- Retention (retention.ts) ----

  /** Marks expired results for erasing, erases a first part, and reports the queue's size. */
  async retention() {
    const out = this.queue.retention();
    if (out.erased.length && this.queue.eraseStep()) await this.ctx.storage.setAlarm(Date.now() + 1000);
    return { ...out, bytes: this.ctx.storage.sql.databaseSize, jobs: this.queue.jobs().length };
  }
  /** The owner deletes a finished job: erased now, in steps. */
  async deleteJob(id: string) {
    const out = this.queue.deleteJob(id);
    if ('ok' in out && this.queue.eraseStep()) await this.ctx.storage.setAlarm(Date.now() + 1000);
    return out;
  }
  /** Running and recently finished jobs, for the dashboard overview (index reads only). */
  overview() { return this.queue.overview(); }
  /** Private fleet: results per contributor key in the last 24 hours (dashboard overview, admins). */
  fleetWork() { return this.queue.fleetWork(Date.now() - 864e5); }
  spec(id: string) { return this.queue.spec(id); }
  status(id: string) { return this.queue.status(id); }
  putFheKey(b64: string) { return this.queue.putFheKey(b64); }
  fheKey(sha: string) { return this.queue.fheKey(sha); }
  latestSearch() { return this.queue.latestSearch(); }
  catalog(id: string) { return this.queue.catalog(id); }
  results(id: string, after: number, limit: number) { return this.queue.results(id, after, limit); }
  sources(id: string, after: number, limit: number) { return this.queue.sources(id, after, limit); }
  skipped(id: string) { return this.queue.skipped(id); }
  info() { return this.queue.info(); }
  remainingMilli(job: string) { return this.queue.remainingMilli(job); }
  /** A new round of a finished open job, for a house bid (market.ts). */
  repeatJob(job: string) { return this.queue.repeatJob(job); }
  closeStalledRound(id: string) { return this.queue.closeStalledRound(id); }

  // ---- Private fleet (SPEC §6.5): one queue per organization, named by its fleet site id ----

  /** Makes this object an organization's fleet queue (idempotent). */
  setFleet(site: string, org: string) { this.seen(site); this.queue.setFleetOrg(org); return this.queue.fleetOrg() === org; }
  fleetOrg() { return this.queue.fleetOrg(); }
  /** Devices seen in the last 10 minutes (by contributor key hash) and tasks done in the last hour. Reads, no writes. */
  fleetStats() { return this.queue.fleetStats(Date.now()); }
  fleetDuplicates(job: string) { return this.queue.fleetDuplicates(job); }

  // ---- Work ----

  private watchChecked = 0;

  lease(req: LeaseRequest, outside?: Outside, fleetOrg: string | null = null): LeaseResponse & { cost?: number } {
    if (!outside) this.seen(req.site);
    // Watched (perpetual) jobs are checked on demand: when visitors come, at most every 10 minutes per site.
    if (Date.now() - this.watchChecked > 600_000) {
      this.watchChecked = Date.now();
      if (this.queue.dueWatches()) void this.ctx.storage.setAlarm(Date.now());
    }
    const out = this.queue.lease(req, outside, fleetOrg);
    return out.lease === null ? out : { ...out, site: this.siteId() };
  }

  async submit(req: SubmitRequest): Promise<SubmitResponse> {
    await refreshSpeeds(this.env.DB);
    const { settlement, ...result } = this.queue.submit(req);
    // Market work is paid by the market (always told, so an unused claim is released).
    if (settlement?.mode === 'market' && this.env.MARKET)
      await this.env.MARKET.get(this.env.MARKET.idFromName('global')).settle(req.lease, settlement.milli).catch(() => null);
    if (settlement && (settlement.tasks > 0 || settlement.visit)) await this.settle(settlement);
    if (settlement && checksTotal(settlement.checks) > 0) await this.apply({ op: 'checks', day: new Date().toISOString().slice(0, 10), checks: settlement.checks }, true);
    if (settlement && settlement.mode !== 'own') await this.syncDirectory();
    if (settlement?.sample && settlement.busySeconds > 0 && this.env.DB)
      await recordSpeedSample(this.env.DB, { ...settlement.sample, seconds: settlement.busySeconds, tasks: settlement.tasks }).catch(() => {});
    return result;
  }

  /** Records the work in the ledger: own traffic is counted, exchange and market work is paid. */
  private async settle(s: Settlement) {
    const site = this.siteId();
    const items: LedgerItem[] = [];
    // The contributor's impact: work for this site, whichever site they were reading.
    // An enrolled device works in its organization's fleet queue, or elsewhere with a lease marked as a device's.
    const fleet = s.device || /^fleet-[0-9a-f]{16}$/.test(site);
    items.push({ op: 'contribution', who: await whoOf(s.contributor), site, mode: s.mode, tasks: s.tasks, milli: s.milli, busyMs: Math.round(s.busySeconds * 1000), visits: s.visit ? 1 : 0, fleet });
    if (fleet && s.tasks > 0) items.push({ op: 'device', contributor: await sha256(s.contributor), tasks: s.tasks, milli: s.milli, busyMs: Math.round(s.busySeconds * 1000) });
    if (s.tasks > 0) items.push({ op: 'devclass', day: new Date().toISOString().slice(0, 10), mobile: s.mobile, tasks: s.tasks, milli: s.milli, busy: s.busySeconds });
    if (s.tasks === 0) { /* a visit with no accepted work: impact only */ }
    else if (s.mode === 'own' || !s.via) items.push({ op: 'record', site, kind: 'own', milli: s.milli, tasks: s.tasks });
    else if (s.mode === 'exchange') {
      if (s.milli > 0) items.push({ op: 'transfer', from: escrowAccount(site, s.job), to: siteAccount(s.via), milli: s.milli, kind: 'exchange', memo: `${s.tasks} tasks for ${site}` });
      items.push({ op: 'record', site: s.via, kind: 'earned', milli: s.milli, tasks: s.tasks });
      items.push({ op: 'record', site, kind: 'bought', milli: s.milli, tasks: s.tasks });
    } else if (s.mode === 'market') {
      items.push({ op: 'record', site: s.via, kind: 'sold', milli: s.milli, tasks: s.tasks });
      items.push({ op: 'record', site, kind: 'market', milli: s.milli, tasks: s.tasks });
    } else if (s.mode === 'math') items.push({ op: 'record', site: s.via, kind: 'math', milli: s.milli, tasks: s.tasks });
    else if (s.mode === 'platform') items.push({ op: 'record', site: s.via, kind: 'platform', milli: s.milli, tasks: s.tasks });
    for (const item of items) await this.apply(item, true);
  }

  /** Applies one ledger item; on failure keeps it for the alarm to retry. Returns whether it was applied. */
  private async apply(item: LedgerItem, keepOnFailure: boolean): Promise<boolean> {
    if (!this.ledger) return true;
    try {
      if (item.op === 'record') await this.ledger.record(item.site, item.kind, item.milli, item.tasks);
      else if (item.op === 'contribution') await this.contributors?.add(item);
      else if (item.op === 'checks') await addChecks(d1(this.env.DB!), item.day, item.checks);
      else if (item.op === 'devclass') await d1(this.env.DB!).run(`INSERT INTO device_work (day, class, tasks, milli, busy_ms) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (day, class) DO UPDATE SET tasks = tasks + excluded.tasks, milli = milli + excluded.milli, busy_ms = busy_ms + excluded.busy_ms`,
        item.day, item.mobile ? 'mobile' : 'computer', item.tasks, Math.round(item.milli), Math.round((item.busy ?? 0) * 1000));
      else if (item.op === 'device') await this.contributors?.addDevice(item);
      else if (!(await this.ledger.transfer(item.from, item.to, item.milli, item.kind, item.memo))) throw new Error('not covered');
      return true;
    } catch {
      if (keepOnFailure) { this.queue.keepUnsettled(item); await this.ctx.storage.setAlarm(Date.now() + 60_000); }
      return false;
    }
  }

  // ---- Exchange credits ----

  /** Credits now in the job's escrow, added to what it may spend on outside capacity. */
  async addBudget(job: string, milli: number) {
    const ok = this.queue.addBudget(job, milli);
    if (ok) await this.syncDirectory();
    return ok;
  }

  /** Returns a finished job's unspent credits to the site; retries later for credits still reserved by open leases. */
  private async endExchange(job: string) {
    await this.refund(job);
    if (this.queue.exchangeJobs().includes(job)) await this.ctx.storage.setAlarm(Date.now() + (LEASE_TTL_SECONDS + 5) * 1000);
  }

  private async refund(job: string) {
    const milli = this.queue.takeRefund(job);
    if (milli > 0) await this.apply({ op: 'transfer', from: escrowAccount(this.siteId(), job), to: siteAccount(this.siteId()), milli, kind: 'refund', memo: `unspent credits of job ${job.slice(0, 8)}` }, true);
  }

  private async jobEnded(status: JobStatus) {
    await this.endExchange(status.id).catch(() => {});
    await this.syncDirectory().catch(() => {});
    // The organization's overview and audit log show finished jobs and failed webhooks (one D1 row each).
    await this.orgEvent('job.done', status.name, `${status.id}: ${status.done} of ${status.tasks} tasks`).catch(() => {});
    if (this.queue.getConfig('webhook_url')) {
      const sent = await this.notify({ event: 'job.done', site: this.siteId(), job: status }).catch((e: Error) => e);
      if (typeof sent !== 'number' || sent >= 300)
        await this.orgEvent('webhook.fail', status.name, typeof sent === 'number' ? `job.done webhook answered HTTP ${sent}` : `job.done webhook failed: ${sent.message}`.slice(0, 300)).catch(() => {});
    }
  }

  /** A system entry ("PageWatt" as actor) in the audit log of the organization that owns this site or fleet. */
  private async orgEvent(action: string, target: string, detail: string) {
    if (!this.env.DB || !this.siteId()) return;
    await this.env.DB.prepare(`INSERT INTO audit (org, at, actor, actor_email, action, target, detail)
      SELECT org, ?, NULL, NULL, ?, ?, ? FROM (SELECT org FROM sites WHERE id = ? AND org IS NOT NULL UNION SELECT org FROM fleet_settings WHERE site = ?) LIMIT 1`)
      .bind(Date.now(), action, target, detail, this.siteId(), this.siteId()).run();
  }

  /** Publishes this site's open work (exchange credits left) to the directory. */
  private async syncDirectory() {
    if (!this.env.DIRECTORY || !this.siteId()) return;
    const dir = this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName('global'));
    await dir.sync(this.siteId(), this.queue.openWork());
  }

  // ---- Admin console (SPEC §9.3, §9.5) ----

  /** Queue health and flagged contributors, by key hash only (raw keys never leave this object). */
  async adminStats() {
    const flagged = await Promise.all(this.queue.flaggedContributors(20).map(async c => ({ who: await whoOf(c.key), accepted: c.accepted, strikes: c.strikes, banned: !!c.banned })));
    return { site: this.siteId(), ...this.queue.adminStats(), flagged };
  }
  /** Stops (or restarts) all work of this site, and takes its jobs off the exchange directory. */
  async setStopped(site: string, stopped: boolean) {
    this.seen(site);
    this.queue.setStopped(stopped);
    await this.syncDirectory();
  }
  /** Deletes everything this site's queue holds (jobs, results, crawl, webhook): its organization was purged. */
  async wipe(site: string) {
    await this.setStopped(site, true);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
  banContributor(who: string, banned: boolean) { return this.queue.banByHash(who, whoOf, banned); }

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
