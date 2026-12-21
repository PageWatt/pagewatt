// Dashboard overview (GET /v1/me/overview): the admin console's overview, scoped to the session's
// current organization only. Personal organization: "Your account"; others: "Organization: <name>".
//
// Scope: the organization's own sites (not sites shared with it: those belong to another organization),
// its private fleet, its credits, its money. Never another organization's numbers, never platform totals.
//
// Roles (iam.ts can()): every member sees work, jobs, credits and market work (site.view, org.view).
// Money tiles and charges/payouts need billing.view. The per-member table needs members.manage (owners
// and admins) and only shows what the Members page already shows (email, role) plus counts.
//
// Cost (Cloudflare free plan, DO rows_read is billed): D1 queries are bounded by primary keys or indexes
// (capacity by site and day, ledger by account, usage by payer/payee and hour, audit by org and id, charges
// by payer). Each verified site's queue answers from its jobs_state index and the tasks of running jobs only.
// The answer is cached per organization and role for 60 seconds in each Worker instance.

import { ONLINE_MS } from './desktop.ts';
import { Direct } from './direct.ts';
import type { Db } from './db.ts';
import { can, type Action, type Role } from './iam.ts';
import type { Me, Owners, Site } from './owners.ts';
import { fleetSite } from './fleet.ts';
import { sha256 } from './db.ts';
import { siteAccount } from './ledger.ts';
import type { Env } from './http.ts';
import type { JobKind } from './queue.ts';

const DAYS = 14;
const MAX_SITES = 40;
/** Capacity kinds: work a site's own jobs got (own visitors, exchange, market). */
const JOB_KINDS = new Set(['own', 'bought', 'market']);
/** Capacity kinds recorded on the site whose readers did the work. */
const READER_KINDS = new Set(['own', 'earned', 'platform', 'sold']);
const NANO_PER_USD = 1e9;
const MILLI_PER_HOUR = 3_600_000;

const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);
const addDays = (day: string, n: number) => dayOf(Date.parse(`${day}T00:00:00Z`) + n * 864e5);

export interface OverviewJob {
  site: string; domain: string; id: string; name: string; kind: JobKind; state: string;
  tasks?: number; done?: number; created?: number;
}
export interface OverviewEvent { at: number; kind: string; title: string; detail: string | null; level: 'ok' | 'warn' | 'info' }

/** What one site queue answers (SiteQueue.overview), or what a test provides instead. */
export type QueueOverview = { running: Array<{ id: string; name: string; state: string; tasks: number; done: number; created?: number; kind: JobKind }>; finished: Array<{ id: string; name: string; state: string; created: number; kind: JobKind }> };
export interface OverviewSources {
  jobs(site: string): Promise<QueueOverview | null>;
  /** The private fleet: online contributor key hashes and results per contributor key in 24 h (raw keys). */
  fleet(org: string): Promise<{ online: Set<string>; work: Map<string, number> } | null>;
}

/** Live sources: site queues and the fleet queue (Durable Objects). */
export function liveSources(env: Env): OverviewSources {
  const queue = (id: string) => env.SITES.get(env.SITES.idFromName(id));
  return {
    jobs: site => queue(site).overview().catch(() => null) as Promise<QueueOverview | null>,
    fleet: async org => {
      const site = await fleetSite(org);
      const q = queue(site);
      try {
        const [stats, work] = await Promise.all([q.fleetStats(), q.fleetWork()]);
        const online = new Set(await Promise.all(stats.online.map(k => sha256(k))));
        const byHash = new Map<string, number>();
        for (const w of work) byHash.set(await sha256(w.contributor), w.n);
        return { online, work: byHash };
      } catch { return null; }
    }
  };
}

export type Overview = Awaited<ReturnType<typeof build>>;
const cache = new Map<string, { until: number; value: Overview }>();
/** Forget cached overviews (tests). */
export const clearOverviewCache = () => cache.clear();

export async function overview(me: Me, db: Db, owners: Owners, src: OverviewSources, now = Date.now()): Promise<Overview & { cached: boolean }> {
  const key = `${me.org}|${me.role}`;
  const hit = cache.get(key);
  if (hit && hit.until > now) return { ...hit.value, cached: true };
  const value = await build(me, db, owners, src, now);
  cache.set(key, { until: now + 60_000, value });
  if (cache.size > 500) for (const [k, v] of cache) if (v.until <= now) cache.delete(k);
  return { ...value, cached: false };
}

async function build(me: Me, db: Db, owners: Owners, src: OverviewSources, now: number) {
  const may = (a: Action) => can(me, a);
  const money = may('billing.view');
  const today = dayOf(now), since = addDays(today, -(DAYS - 1)), weekStart = addDays(today, -6);
  const sites: Site[] = (await owners.sites(me.org)).slice(0, MAX_SITES);
  const verified = sites.filter(s => s.verified);
  const fleetId = await fleetSite(me.org);
  const ids = [...sites.map(s => s.id), fleetId];
  const marks = ids.map(() => '?').join(', ');

  // ---- Work: capacity rows by (site, day, kind), primary-key range ----
  const cap = await db.all<{ site: string; day: string; kind: string; milli: number; tasks: number }>(
    `SELECT site, day, kind, milli, tasks FROM capacity WHERE site IN (${marks}) AND day >= ?`, ...ids, since);
  const perDay = new Map<string, { tasks: number; milli: number }>();
  for (let i = 0; i < DAYS; i++) perDay.set(addDays(since, i), { tasks: 0, milli: 0 });
  const sum = { todayTasks: 0, weekTasks: 0, todayMilli: 0, weekMilli: 0, readersToday: 0, readersWeek: 0, earned: 0, spent: 0, marketBought: 0, sold: 0 };
  for (const r of cap) {
    const week = r.day >= weekStart, isToday = r.day === today;
    if (JOB_KINDS.has(r.kind)) {
      const d = perDay.get(r.day);
      if (d) { d.tasks += r.tasks; d.milli += r.milli; }
      if (week) { sum.weekTasks += r.tasks; sum.weekMilli += r.milli; }
      if (isToday) { sum.todayTasks += r.tasks; sum.todayMilli += r.milli; }
    }
    if (READER_KINDS.has(r.kind) && r.site !== fleetId) {
      if (week) sum.readersWeek += r.milli;
      if (isToday) sum.readersToday += r.milli;
    }
    if (!week) continue;
    if (r.kind === 'earned') sum.earned += r.milli;
    if (r.kind === 'bought') sum.spent += r.milli;
    if (r.kind === 'market') sum.marketBought += r.milli;
    if (r.kind === 'sold') sum.sold += r.milli;
  }
  const hours = (milli: number) => milli / MILLI_PER_HOUR;

  // ---- Credits: balance of the organization's site accounts (ledger by account) ----
  const balance = sites.length
    ? (await db.first<{ b: number | null }>(`SELECT SUM(amount) AS b FROM ledger WHERE account IN (${sites.map(() => '?').join(', ')})`, ...sites.map(s => siteAccount(s.id))))?.b ?? 0
    : 0;

  // ---- Jobs: each verified site's queue (index reads) ----
  const jobs: OverviewJob[] = [], finished: OverviewJob[] = [];
  const answers = await Promise.all(verified.map(async s => ({ s, o: await src.jobs(s.id) })));
  for (const { s, o } of answers) {
    if (!o) continue;
    for (const j of o.running) jobs.push({ site: s.id, domain: s.domain, id: j.id, name: j.name, kind: j.kind, state: j.state, tasks: j.tasks, done: j.done, created: j.created });
    for (const j of o.finished) finished.push({ site: s.id, domain: s.domain, id: j.id, name: j.name, kind: j.kind, state: j.state, created: j.created });
  }
  jobs.sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
  finished.sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
  const byKind = (kind: JobKind) => ({
    running: jobs.filter(j => j.kind === kind).length,
    finished: finished.filter(j => j.kind === kind && j.state === 'done').length,
    latest: [...jobs, ...finished].filter(j => j.kind === kind).sort((a, b) => (b.created ?? 0) - (a.created ?? 0))[0] ?? null
  });

  // ---- Private fleet: devices (D1, by org) and who is online (fleet queue, only if there are devices) ----
  const devices = may('fleet.view')
    ? await db.all<{ id: string; owner: string; contributor: string; kind: string; seen: number | null }>('SELECT id, owner, contributor, kind, seen FROM fleet_devices WHERE org = ? AND revoked IS NULL', me.org)
    : [];
  const fleet = devices.length ? await src.fleet(me.org) : null;
  // Taking private work, or a desktop worker that checked in (it does so every minute, also while it waits).
  const isOnline = (d: (typeof devices)[number]) => !!fleet?.online.has(d.contributor) || (d.kind === 'desktop' && !!d.seen && now - d.seen < ONLINE_MS);

  // ---- Money (billing.view): usage by payer/payee and hour, charges and transfers by party ----
  let market: { boughtReferenceHours: number; soldReferenceHours: number; spendUsd?: number; earningsUsd?: number } = { boughtReferenceHours: hours(sum.marketBought), soldReferenceHours: hours(sum.sold) };
  const events: OverviewEvent[] = [];
  let openDisputes = 0, failedCharges = 0, paymentsDue = 0, paymentsToConfirm = 0;
  if (money) {
    const fromHour = Math.floor(Date.parse(`${weekStart}T00:00:00Z`) / 1000);
    const [spend, earn, charges, transfers, disputes] = await Promise.all([
      db.first<{ s: number | null }>('SELECT SUM(amount) AS s FROM usage WHERE payer = ? AND hour >= ?', me.org, fromHour),
      db.first<{ s: number | null }>('SELECT SUM(amount - fee) AS s FROM usage WHERE payee = ? AND hour >= ?', me.org, fromHour),
      db.all<{ id: string; cents: number; state: string; error: string | null; created: number }>('SELECT id, cents, state, error, created FROM charges WHERE payer = ? ORDER BY created DESC LIMIT 5', me.org),
      db.all<{ id: string; cents: number; state: string; error: string | null; created: number }>('SELECT id, cents, state, error, created FROM transfers WHERE payee = ? ORDER BY created DESC LIMIT 5', me.org),
      db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM disputes WHERE state = 'open' AND payer = ?`, me.org)
    ]);
    market = { ...market, spendUsd: (spend?.s ?? 0) / NANO_PER_USD, earningsUsd: (earn?.s ?? 0) / NANO_PER_USD };
    openDisputes = disputes?.n ?? 0;
    // Direct payments (direct.ts): what waits for this organization, and the last payments either way.
    const direct = new Direct(db, () => now);
    const [owe, owed, out, received] = await Promise.all([direct.tabs({ payer: me.org }), direct.tabs({ payee: me.org }), direct.payments({ payer: me.org }, 5), direct.payments({ payee: me.org }, 5)]);
    paymentsDue = owe.filter(t => t.since !== null && !t.sent).length;
    paymentsToConfirm = owed.filter(t => t.sent).length;
    const said = { sent: 'waiting for confirmation', confirmed: 'confirmed', rejected: 'not received' };
    for (const [list, way] of [[out, 'to a site'], [received, 'from a buyer']] as const) for (const p of list)
      events.push({ at: p.decided ?? p.created, kind: 'payment', title: p.kind === 'waived' ? `$${(p.cents / 100).toFixed(2)} written off` : `Payment of $${(p.cents / 100).toFixed(2)} ${way}: ${said[p.state]}`, detail: null, level: p.state === 'rejected' ? 'warn' : p.state === 'confirmed' ? 'ok' : 'info' });
    failedCharges = charges.filter(c => c.state === 'failed').length;
    for (const c of charges) events.push({ at: c.created, kind: 'charge', title: `Charge of $${(c.cents / 100).toFixed(2)} ${c.state}`, detail: c.error, level: c.state === 'failed' ? 'warn' : c.state === 'succeeded' ? 'ok' : 'info' });
    for (const t of transfers) events.push({ at: t.created, kind: 'payout', title: `Payout of $${(t.cents / 100).toFixed(2)} ${t.state}`, detail: t.error, level: t.state === 'failed' ? 'warn' : t.state === 'succeeded' ? 'ok' : 'info' });
  }

  // ---- Events: system entries of the organization's audit log (org, id index, newest 50) ----
  const sys = await db.all<{ at: number; action: string; target: string | null; detail: string | null }>(
    `SELECT at, action, target, detail FROM audit WHERE org = ? ORDER BY id DESC LIMIT 50`, me.org);
  let webhookFailures = 0;
  for (const e of sys) {
    if (e.action === 'job.done') events.push({ at: e.at, kind: 'job', title: `Job finished: ${e.target ?? ''}`, detail: e.detail, level: 'ok' });
    if (e.action === 'webhook.fail') {
      if (e.at >= now - 7 * 864e5) webhookFailures++;
      events.push({ at: e.at, kind: 'webhook', title: `Webhook failed: ${e.target ?? ''}`, detail: e.detail, level: 'warn' });
    }
  }
  events.sort((a, b) => b.at - a.at);

  // ---- Members (owners and admins of a shared organization): counts only ----
  let members: Array<{ email: string; role: Role; sitesAdded: number; devices: number; devicesOnline: number; fleetTasks24h: number }> | null = null;
  if (!me.personal && may('members.manage')) {
    const rows = await db.all<{ owner: string; email: string; role: Role }>(
      'SELECT m.owner, o.email, m.role FROM members m JOIN owners o ON o.id = m.owner WHERE m.org = ? ORDER BY o.email', me.org);
    members = rows.map(m => {
      const mine = devices.filter(d => d.owner === m.owner);
      return {
        email: m.email, role: m.role,
        sitesAdded: sites.filter(s => s.owner === m.owner).length,
        devices: mine.length,
        devicesOnline: mine.filter(isOnline).length,
        fleetTasks24h: mine.reduce((n, d) => n + (fleet?.work.get(d.contributor) ?? 0), 0)
      };
    });
  }

  return {
    at: now,
    scope: { org: me.org, name: me.personal ? 'Your account' : me.orgName, personal: me.personal, role: me.role, label: me.personal ? 'Your account' : `Organization: ${me.orgName}` },
    sites: { total: sites.length, verified: verified.length },
    work: {
      today: { tasks: sum.todayTasks, referenceHours: hours(sum.todayMilli) },
      week: { tasks: sum.weekTasks, referenceHours: hours(sum.weekMilli) },
      readers: { todayReferenceHours: hours(sum.readersToday), weekReferenceHours: hours(sum.readersWeek) },
      perDay: [...perDay].map(([day, d]) => ({ day, tasks: d.tasks, referenceHours: hours(d.milli) }))
    },
    jobs: { active: jobs.length, running: jobs.slice(0, 8), search: byKind('search'), transcript: byKind('transcript') },
    credits: { balance: balance / 1000, earnedWeek: sum.earned / 1000, spentWeek: sum.spent / 1000 },
    market,
    fleet: devices.length ? { devices: devices.length, online: devices.filter(isOnline).length } : null,
    alerts: { webhookFailures, ...(money ? { openDisputes, failedCharges, paymentsDue, paymentsToConfirm } : {}) },
    events: events.slice(0, 12),
    members,
    permissions: { money, members: members !== null }
  };
}
