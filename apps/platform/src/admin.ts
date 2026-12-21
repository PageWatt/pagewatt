// Admin console API (SPEC §9, M6). Admin token only ("Authorization: Bearer <ADMIN_TOKEN>"); the
// console at admin.pagewatt.com adds it server-side behind Cloudflare Access.
//
// Views (GET):
//   /v1/admin/overview                 live numbers: today's work by mode, switches, market, alerts, usage estimate
//   /v1/admin/network                  sites, active sites, contributors per day, buyers
//   /v1/admin/work[?days=14][&refresh=1]  work by day/mode/site; queue quality of the top sites (cached 10 min)
//   /v1/admin/market                   book, bids with buyers, sellers, sales per hour, totals, per-site gross/net
//   /v1/admin/sites[?q=]               sites with owner and stop state;  /v1/admin/sites/:site  one site with its jobs
//   /v1/admin/lists/(users|orgs|devices|sites)[?days=30]  everyone and everything enrolled, with activity (admin-lists.ts)
//   /v1/admin/growth[?days=30]         outside users, sites, devices and work per day, against the period before
//   /v1/admin/controls                 switches: global pause, market pause, stopped sites, fee
//   /v1/admin/alerts                   alerts computed now (includes the ledger audit)
//   /v1/admin/audit[?before=id]        audit log, newest first
//   /v1/admin/history[?days=90][&format=csv]  daily rollups
// Controls (each writes an audit-log row; body may carry {note}):
//   POST /v1/admin/controls/pause                       {paused}   global pause: the lease route hands out no work
//   POST /v1/admin/controls/market                      {paused}   no auctions, no claims
//   POST /v1/admin/controls/sites/:site                 {stopped}  no leases for the site's visitors or its jobs
//   POST /v1/admin/controls/sites/:site/jobs/:job/(cancel|pause|resume)
//   POST /v1/admin/controls/sites/:site/contributors/:who  {banned}  who = SHA-256 hash of the key (impact.ts whoOf)
//   POST /v1/admin/controls/orders/:id/(approve|reject|kill)   (the review routes of buy.ts, logged)
//   PUT  /v1/admin/controls/buyers/:owner               {state: new|trusted|blocked}
//   PUT  /v1/admin/controls/fee                         {fee}  a fraction, 0 to 0.2 (same as PUT /v1/market/fee, logged)
//   POST /v1/admin/rollup                               {day?: YYYY-MM-DD | days?: n}  recompute daily rollups
// House orders (house.ts, logged): GET /v1/admin/house, POST /v1/admin/house/bids, DELETE /v1/admin/house/bids/:id,
//   PUT /v1/admin/house/asks/:site
// Not here: GET /v1/admin/money (Stripe charges and payouts, built with M5 part 3).

import { budgetHeld, budgetState, budgetUsd, checkBudget, setBudget } from './budget.ts';
import { MAX_MARKET_FEE, PLATFORM_SITE, type LeaseResponse } from '@pagewatt/spec';
import { AdminLists, LISTS, type ListName } from './admin-lists.ts';
import { AdminDb, addDays, dayOf, toCsv } from './admin-db.ts';
import { buyRoutes } from './buy.ts';
import { contactAdmin, openMessages } from './contact.ts';
import { d1 } from './db.ts';
import { Direct } from './direct.ts';
import { isDirect } from './direct-routes.ts';
import { body, fail, json, sameSecret, SITE_ID, type Env } from './http.ts';
import { houseRoutes } from './house.ts';
import { Ledger } from './ledger.ts';
import { Owners } from './owners.ts';
import { protectedIds } from './protected.ts';

const queue = (env: Env, id: string) => env.SITES.get(env.SITES.idFromName(id));
const marketDO = (env: Env) => env.MARKET.get(env.MARKET.idFromName('global'));
const HASH = /^[0-9a-f]{64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

// ---- Switches on the lease route ----

const HOLD_TTL = 15_000;
let hold: { paused: boolean; budget: boolean; stopped: Set<string>; until: number } | null = null;

/**
 * Global pause and stopped sites, checked on every lease. One small D1 read per Worker instance every
 * 15 seconds; a switch takes up to that long to reach every instance. If the read fails (database
 * unreachable, migration not applied) work goes on: the switches fail open.
 */
export async function leaseHold(env: Env, site: string): Promise<LeaseResponse | null> {
  if (!env.DB) return null;
  if (!hold || hold.until < Date.now()) {
    try {
      const s = await new AdminDb(d1(env.DB)).switches();
      hold = { paused: s.paused, budget: await budgetHeld(env), stopped: new Set(s.stopped.map(x => x.site)), until: Date.now() + HOLD_TTL };
    } catch { hold = { paused: false, budget: false, stopped: new Set(), until: Date.now() + HOLD_TTL }; }
  }
  if (hold.budget) return { lease: null, retryAfter: 3600, reason: 'The hosted network has used its compute budget for this month. Nothing runs until it resets.' };
  if (hold.paused) return { lease: null, retryAfter: 300, reason: 'PageWatt is paused for maintenance. Nothing runs right now.' };
  if (hold.stopped.has(site)) return { lease: null, retryAfter: 600, reason: 'Work for this site is stopped by the platform.' };
  return null;
}

// ---- Free plan estimate (SPEC §9.1) ----

export const FREE_PLAN = { workerRequests: 100_000, doRowsWritten: 100_000, d1RowsWritten: 100_000 };
/** Assumptions behind the estimate, shown with it. */
export const USAGE_BASIS = {
  tasksPerLease: 4, // leases target ~5 s of work; small devices take 1 task, fast ones up to 32
  doRowsPerTask: 6, // measured 18 Dec 2026 on a site queue
  d1RowsPerSubmit: 3 // contribution + capacity rows, ledger rows for exchange work
};

export function estimateUsage(tasks: number, visits: number, now: number) {
  const leases = Math.ceil(tasks / USAGE_BASIS.tasksPerLease);
  const elapsed = Math.max(600, (now - Date.parse(`${dayOf(now)}T00:00:00Z`)) / 1000);
  const line = (name: string, estimate: number, limit: number, basis: string) => {
    const projected = Math.round(estimate * 86400 / elapsed);
    return { name, estimate, projected, limit, percent: Math.round(estimate / limit * 1000) / 10, projectedPercent: Math.round(projected / limit * 1000) / 10, basis };
  };
  return [
    line('Worker requests', leases * 2 + visits, FREE_PLAN.workerRequests,
      `lease + submit per lease (~${USAGE_BASIS.tasksPerLease} tasks each) plus one consent read per visit with work. Requests that got no work, page loads of the runner and dashboard use are not recorded, so this is a lower bound.`),
    line('Durable Object rows written', tasks * USAGE_BASIS.doRowsPerTask, FREE_PLAN.doRowsWritten,
      `~${USAGE_BASIS.doRowsPerTask} rows per task in site queues (measured 18 Dec 2026). Market claims and sales add a few per market lease.`),
    line('D1 rows written', leases * USAGE_BASIS.d1RowsPerSubmit, FREE_PLAN.d1RowsWritten,
      `~${USAGE_BASIS.d1RowsPerSubmit} rows per submission (impact, capacity, ledger). Logins and dashboard changes not counted.`)
  ];
}

// ---- Cached reads (per Worker instance) ----

let contributorsCache: { day: string; at: number; value: Awaited<ReturnType<AdminDb['contributorsOn']>> } | null = null;
async function contributorsToday(a: AdminDb) {
  const day = dayOf(Date.now());
  if (!contributorsCache || contributorsCache.day !== day || Date.now() - contributorsCache.at > 300_000)
    contributorsCache = { day, at: Date.now(), value: await a.contributorsOn(day) };
  return { ...contributorsCache.value, asOf: contributorsCache.at };
}

type SiteStats = Awaited<ReturnType<ReturnType<typeof queue>['adminStats']>> & { domain?: string | null };
let quality: { at: number; sites: SiteStats[]; previous: SiteStats[] } | null = null;
const QUALITY_TTL = 600_000;
/** Queue health of the top sites by work (each costs a read of that site's task rows): at most every 10 minutes. */
async function qualityOf(env: Env, a: AdminDb, refresh: boolean) {
  if (quality && !refresh && Date.now() - quality.at < QUALITY_TTL) return quality;
  const ids = [...new Set([...(await a.topJobSites(7, 5)), PLATFORM_SITE])].slice(0, 6);
  const domains = await a.domains(ids);
  const sites = (await Promise.all(ids.map(id => queue(env, id).adminStats().catch(() => null))))
    .filter((s): s is SiteStats => !!s).map(s => ({ ...s, domain: domains.get(s.site) ?? null }));
  quality = { at: Date.now(), sites, previous: quality?.sites ?? [] };
  return quality;
}

// ---- Alerts (SPEC §9.6): computed on demand, nothing is sent ----

interface Alert { level: 'critical' | 'warning' | 'info'; code: string; title: string; detail: string; link?: string }

async function alerts(env: Env, a: AdminDb, deep: boolean): Promise<Alert[]> {
  const out: Alert[] = [];
  const sw = await a.switches();
  const b = await budgetState(env).catch(() => null);
  if (!b || !b.configured) out.push({ level: 'warning', code: 'budget-off', title: 'Budget guard not configured', detail: 'Set the CF_ACCOUNT_ID and CF_ANALYTICS_TOKEN secrets: without them nothing caps the Cloudflare bill.', link: '#/controls' });
  else if (b.held) out.push({ level: 'critical', code: 'budget-held', title: 'Monthly budget reached: work is on hold', detail: `$${b.overageUsd} of usage past the plan, budget $${b.budgetUsd}. Raise the budget in Controls to resume.`, link: '#/controls' });
  else if (b.error) out.push({ level: 'warning', code: 'budget-error', title: 'Budget check failed', detail: b.error, link: '#/controls' });
  else if (b.overageUsd >= b.budgetUsd * 0.8) out.push({ level: 'warning', code: 'budget-80', title: '80% of the monthly budget used', detail: `$${b.overageUsd} of $${b.budgetUsd}.`, link: '#/controls' });
  if (sw.paused) out.push({ level: 'critical', code: 'global-pause', title: 'Global pause is on', detail: 'No contributor gets work anywhere until you resume.', link: '#/controls' });
  if (sw.stopped.length) out.push({ level: 'info', code: 'sites-stopped', title: `${sw.stopped.length} site${sw.stopped.length > 1 ? 's' : ''} stopped`, detail: sw.stopped.map(s => s.site).join(', '), link: '#/controls' });

  const review = await a.ordersInReview();
  if (review.n) out.push({ level: 'warning', code: 'review', title: `${review.n} order${review.n > 1 ? 's' : ''} awaiting review`, detail: `Oldest waiting since ${new Date(review.oldest!).toISOString().slice(0, 16).replace('T', ' ')} UTC.`, link: '#/review' });

  const messages = env.DB ? await openMessages(d1(env.DB)) : 0;
  if (messages) out.push({ level: 'warning', code: 'messages', title: `${messages} private request${messages > 1 ? 's' : ''} to answer`, detail: 'Privacy requests must be answered within one month.', link: '#/messages' });
  if (isDirect(env) && env.DB) {
    const t = await new Direct(d1(env.DB)).totals();
    if (t.overdue) out.push({ level: 'warning', code: 'payments-overdue', title: `${t.overdue} overdue payment${t.overdue > 1 ? 's' : ''} from buyers to sites`, detail: 'The bids of these buyers are stopped until they pay.', link: '#/money' });
  }

  const m = marketDO(env);
  if (deep) {
    const v = await m.admin().catch(() => null);
    if (v) {
      if (v.paused) out.push({ level: 'warning', code: 'market-paused', title: 'Market is paused', detail: 'No auctions and no claims until you resume it.', link: '#/controls' });
      const open = v.bids.filter(b => b.state === 'open').length;
      const lastSale = v.lastSaleHour === null ? null : v.lastSaleHour * 1000;
      if (!v.paused && open && v.sellers.length && (lastSale === null || Date.now() - lastSale > 2 * 3_600_000))
        out.push({ level: 'warning', code: 'market-stalled', title: 'Market may be stalled', detail: `${open} open bid${open > 1 ? 's' : ''} and ${v.sellers.length} selling site${v.sellers.length > 1 ? 's' : ''}, but no sale in the last 2 hours${lastSale ? '' : ' (no sale ever)'}. Reserves may be above every bid, or selling sites have no idle visitors.`, link: '#/market' });
      if (v.totals.unsigned > 0 && !env.RECEIPT_KEY) out.push({ level: 'warning', code: 'receipts-unsigned', title: 'Receipts are not signed', detail: `${v.totals.unsigned} receipts wait for a signature: RECEIPT_KEY is not set on the platform.` });
    }
    if (env.DB) {
      const audit = await new Ledger(d1(env.DB)).audit();
      if (audit.total !== 0 || audit.unbalancedTxns !== 0)
        out.push({ level: 'critical', code: 'ledger', title: 'Credits ledger does not balance', detail: `Sum of all entries: ${audit.total} millicredits; ${audit.unbalancedTxns} unbalanced transactions.` });
    }
  } else {
    const paused = await m.isPaused().catch(() => false);
    if (paused) out.push({ level: 'warning', code: 'market-paused', title: 'Market is paused', detail: 'No auctions and no claims until you resume it.', link: '#/controls' });
  }

  // Verification: from the cached queue health of the top sites (not refreshed here).
  if (quality) for (const s of quality.sites) {
    const before = quality.previous.find(p => p.site === s.site);
    const newBans = before ? s.contributors.banned - before.contributors.banned : 0;
    if (newBans >= 3) out.push({ level: 'warning', code: 'verification-spike', title: `Verification failures on ${s.domain ?? s.site}`, detail: `${newBans} contributor keys banned since the previous check (10 minutes apart at most).`, link: `#/sites/${s.site}` });
    else if (s.contributors.flagged >= 5 && s.contributors.flagged / Math.max(1, s.contributors.total) > 0.1)
      out.push({ level: 'warning', code: 'verification-rate', title: `Many flagged contributors on ${s.domain ?? s.site}`, detail: `${s.contributors.flagged} of ${s.contributors.total} keys have strikes (results that disagreed or failed a known answer).`, link: `#/sites/${s.site}` });
  }

  const today = await a.today();
  const c = await contributorsToday(a);
  for (const u of estimateUsage(today.tasks, c.visits, Date.now())) {
    if (u.projectedPercent >= 90) out.push({ level: 'critical', code: 'free-plan', title: `${u.name}: near the free-plan limit`, detail: `About ${u.estimate.toLocaleString('en-US')} so far today, ~${u.projected.toLocaleString('en-US')} by midnight UTC at this rate (limit ${u.limit.toLocaleString('en-US')}). Estimate.`, link: '#/' });
    else if (u.projectedPercent >= 70) out.push({ level: 'warning', code: 'free-plan', title: `${u.name}: ${u.projectedPercent}% of the free-plan limit by midnight`, detail: `Estimate from recorded work: ${u.basis}`, link: '#/' });
  }
  const rank = { critical: 0, warning: 1, info: 2 } as const;
  return out.sort((x, y) => rank[x.level] - rank[y.level]);
}

// ---- Daily rollups ----

/** Rolls up the given UTC days (market sales included). Used by the cron trigger and POST /v1/admin/rollup. */
export async function rollupDays(env: Env, days: string[]) {
  if (!env.DB) return [];
  const a = new AdminDb(d1(env.DB));
  const done: string[] = [];
  for (const day of days) {
    const market = await marketDO(env).day(day).catch(() => null);
    await a.rollup(day, market);
    done.push(day);
  }
  return done;
}

/** Cron trigger (once a day, after midnight UTC): yesterday, and any of the last 7 days not rolled up yet. */
export async function scheduledRollup(env: Env) {
  if (!env.DB) return;
  const a = new AdminDb(d1(env.DB));
  const days = new Set([addDays(dayOf(Date.now()), -1), ...(await a.missingRollups(7))]);
  await rollupDays(env, [...days].sort());
}

// ---- Routes ----

export async function adminRoutes(req: Request, env: Env, parts: string[]): Promise<Response> {
  const bearer = (req.headers.get('authorization') ?? '').replace(/^Bearer /, '');
  if (!env.ADMIN_TOKEN || !(await sameSecret(bearer, env.ADMIN_TOKEN))) return fail(401, 'admin token required');
  if (!env.DB) return fail(501, 'The admin console needs the account database.');
  const a = new AdminDb(d1(env.DB));
  const url = new URL(req.url);
  const [, , what, p3, p4, p5, p6] = parts; // v1 admin what …
  const m = marketDO(env);

  if (req.method === 'GET') {
    if (what === 'contact' && !p3) return contactAdmin(req, env, d1(env.DB), parts, {}, async () => {});
    if (what === 'house' && !p3) return houseRoutes(req, env, d1(env.DB), parts, {}, async () => {});
    if (what === 'overview' && !p3) {
      const [today, contributors, sw, book, paused, review] = await Promise.all([
        a.today(), contributorsToday(a), a.switches(), m.book().catch(() => null), m.isPaused().catch(() => null), a.ordersInReview()]);
      const last = book?.last ?? null;
      return json({
        at: Date.now(), day: today.day,
        switches: { paused: sw.paused, marketPaused: paused, stoppedSites: sw.stopped.length },
        today: { tasks: today.tasks, seconds: today.seconds, byMode: today.byMode },
        contributors,
        market: book && {
          fee: book.fee, usdPerReferenceHour: last === null ? null : last / 1e6,
          openBids: book.bids.reduce((s, b) => s + b.n, 0), sellers: book.asks.reduce((s, x) => s + x.n, 0),
          last24h: { referenceHours: book.day.work / 3.6e6, usd: book.day.amount / 1e9 },
          recent: book.recent.slice(0, 12).map(r => ({ interval: r.n, usdPerHour: r.price === null ? null : r.price / 1e6, tradedSeconds: r.volume / 1000, demandSeconds: r.demand / 1000, supplySeconds: r.supply / 1000 }))
        },
        queues: quality ? { asOf: quality.at, sites: quality.sites.map(s => ({ site: s.site, domain: s.domain, stopped: s.stopped, queued: s.tasks.queued, leased: s.tasks.leased, openLeases: s.openLeases })) } : null,
        reviewWaiting: review.n,
        usage: estimateUsage(today.tasks, contributors.visits, Date.now()),
        alerts: await alerts(env, a, false)
      });
    }
    if (what === 'network' && !p3) {
      const [net, hist, c] = await Promise.all([a.network(), a.history(31), contributorsToday(a)]);
      const perDay = hist.rows.map(r => ({ day: String(r.day), unique: Number(r.contributors ?? 0), visits: Number(r.visits ?? 0) }));
      perDay.push({ day: dayOf(Date.now()), unique: c.unique, visits: c.visits });
      const lastRollup = hist.rows[hist.rows.length - 1];
      return json({ ...net, contributors: { perDay, last30Days: lastRollup ? Number(lastRollup.contributors_30d ?? 0) : null, asOf: c.asOf } });
    }
    if (what === 'work' && !p3) {
      const days = Math.min(Math.max(Number(url.searchParams.get('days') ?? 14) || 14, 1), 90);
      const [work, q] = await Promise.all([a.work(days), qualityOf(env, a, url.searchParams.get('refresh') === '1')]);
      return json({ ...work, quality: { asOf: q.at, sites: q.sites } });
    }
    if (what === 'market' && !p3) {
      const [v, names] = await Promise.all([m.admin(), a.buyerNames()]);
      const domains = await a.domains([...new Set([...v.sellers.map(s => s.site), ...v.sellerTotals.map(s => s.site)])]);
      const who = (owner: string) => { const b = owner.startsWith('buyer:') ? names.get(owner.slice(6)) : undefined; return b ? { name: b.name, email: b.email, state: b.state } : null; };
      const last = v.book.last;
      return json({
        fee: v.fee, maxFee: isDirect(env) ? 0 : MAX_MARKET_FEE, paused: v.paused, usdPerReferenceHour: last === null ? null : last / 1e6,
        book: { bids: v.book.bids.map(b => ({ market: b.market, usdPerHour: b.price / 1e6, orders: b.n })), asks: v.book.asks.map(x => ({ usdPerHour: x.price / 1e6, sellers: x.n, forecastSeconds: Math.round(x.supply / 1000) })) },
        recent: v.book.recent.map(r => ({ interval: r.n, at: r.n * 10_000, usdPerHour: r.price === null ? null : r.price / 1e6, tradedSeconds: r.volume / 1000, demandSeconds: r.demand / 1000, supplySeconds: r.supply / 1000 })),
        bids: v.bids.map(b => ({ id: b.id, owner: b.owner, buyer: who(b.owner), site: b.site, job: b.job, market: b.market, task: b.task, model: b.model, state: b.state, usdPerHour: b.price / 1e6, budgetUsd: b.budget / 1e9, spentUsd: b.spent / 1e9, deadline: b.deadline, created: b.created })),
        sellers: v.sellers.map(s => ({ site: s.site, domain: domains.get(s.site) ?? null, usdPerHour: s.reserve / 1e6 })),
        hours: v.hours.map(h => ({ hour: h.hour * 1000, referenceSeconds: h.work / 1000, usd: h.amount / 1e9, feeUsd: h.fee / 1e9 })),
        // Money as the market knows it (sales). Stripe charges and payouts: GET /v1/admin/money.
        money: {
          gmvUsd: v.totals.amount / 1e9, feesUsd: v.totals.fee / 1e9, sellersNetUsd: (v.totals.amount - v.totals.fee) / 1e9, referenceHours: v.totals.work / 3.6e6,
          receipts: { total: v.totals.receipts, signed: v.totals.signed, unsigned: v.totals.unsigned },
          sellers: v.sellerTotals.map(s => ({ site: s.site, domain: domains.get(s.site) ?? null, referenceSeconds: s.work / 1000, grossUsd: s.gross / 1e9, feeUsd: s.fee / 1e9, netUsd: s.net / 1e9 })),
          buyers: v.buyerTotals.map(b => ({ owner: b.owner, buyer: who(b.owner), bids: b.bids, open: b.open, spentUsd: b.spent / 1e9, openBudgetUsd: b.openBudget / 1e9 }))
        },
        lastSaleHour: v.lastSaleHour === null ? null : v.lastSaleHour * 1000
      });
    }
    if (what === 'sites' && !p3) return json({ sites: (await a.sites(url.searchParams.get('q') ?? '')).map(s => ({ ...s, verified: !!s.verified, stopped: !!s.stopped })) });
    if (what === 'sites' && p3 && !p4) {
      if (!SITE_ID.test(p3)) return fail(400, 'site: invalid');
      const [row, sw, capacity, stats, jobs] = await Promise.all([
        a.site(p3), a.switches(), a.siteCapacity(p3, 14), queue(env, p3).adminStats().catch(() => null), queue(env, p3).jobs().catch(() => [])]);
      return json({ site: p3, account: row, stopped: sw.stopped.find(s => s.site === p3) ?? null, capacity: capacity.map(c => ({ day: c.day, kind: c.kind, tasks: c.tasks, seconds: c.milli / 1000 })), stats, jobs });
    }
    if (what === 'controls' && !p3) {
      const [sw, paused, fee] = await Promise.all([a.switches(), m.isPaused().catch(() => null), m.fee().catch(() => null)]);
      return json({ paused: sw.paused, marketPaused: paused, stoppedSites: sw.stopped, fee, maxFee: isDirect(env) ? 0 : MAX_MARKET_FEE, budget: await budgetState(env), budgetUsd: await budgetUsd(env) });
    }
    if ((what === 'lists' && LISTS.includes(p3 as ListName) && !p4) || (what === 'growth' && !p3)) {
      const days = Math.min(Math.max(Math.floor(Number(url.searchParams.get('days') ?? 30)) || 30, 1), 90);
      const lists = new AdminLists(d1(env.DB), protectedIds(env));
      return json(what === 'growth' ? await lists.growth(days) : await lists.list(p3 as ListName, days));
    }
    if (what === 'alerts' && !p3) return json({ at: Date.now(), alerts: await alerts(env, a, true) });
    if (what === 'audit' && !p3) {
      const before = Number(url.searchParams.get('before') ?? 0) || undefined;
      return json({ entries: await a.audit(Math.min(Number(url.searchParams.get('limit') ?? 100) || 100, 500), before) });
    }
    if (what === 'history' && !p3) {
      const h = await a.history(Math.min(Math.max(Number(url.searchParams.get('days') ?? 90) || 90, 1), 400));
      if (url.searchParams.get('format') === 'csv')
        return new Response(toCsv(h), { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="pagewatt-history-${dayOf(Date.now())}.csv"`, 'cache-control': 'no-store' } });
      return json(h);
    }
    return fail(404, 'not found');
  }

  // ---- Controls ----
  const raw = await req.text();
  let input: Record<string, unknown> = {};
  try { input = raw ? JSON.parse(raw) as Record<string, unknown> : {}; } catch { return fail(400, 'body: JSON'); }
  const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim().slice(0, 500) : null;

  if (what === 'rollup' && !p3 && req.method === 'POST') {
    let days: string[];
    if (typeof input.day === 'string' && DAY.test(input.day)) days = [input.day];
    else {
      const n = Math.min(Math.max(Number(input.days ?? 1) || 1, 1), 31);
      days = Array.from({ length: n }, (_, i) => addDays(dayOf(Date.now()), -(n - i)));
    }
    const done = await rollupDays(env, days);
    await a.log('rollup', null, note, { days: done });
    return json({ ok: true, days: done });
  }
  if (what === 'contact') return contactAdmin(req, env, d1(env.DB), parts, input, (action, target) => a.log(action, target, note));
  if (what === 'house') return houseRoutes(req, env, d1(env.DB), parts, input, (action, target, detail) => a.log(action, target, note, detail));
  if (what !== 'controls') return fail(404, 'not found');

  if (p3 === 'budget' && !p4 && req.method === 'POST') {
    const usd = Number(input.usd);
    if (!Number.isFinite(usd) || usd < 0 || usd > 10_000) return fail(400, 'usd: 0 to 10000 (USD of usage past the plan per month)');
    await setBudget(env, usd);
    hold = null;
    await a.log('budget.set', 'platform', note, { usd });
    return json({ ok: true, usd, state: await budgetState(env) });
  }
  if (p3 === 'budget' && p4 === 'check' && req.method === 'POST') {
    const state = await checkBudget(env);
    hold = null;
    return json({ ok: true, state });
  }
  if (p3 === 'pause' && !p4 && req.method === 'POST') {
    if (typeof input.paused !== 'boolean') return fail(400, 'paused: true or false');
    await a.setSetting('pause', input.paused ? '1' : null);
    hold = null;
    await a.log(input.paused ? 'global.pause' : 'global.resume', 'platform', note);
    return json({ ok: true, paused: input.paused, note: 'Other Worker instances follow within 15 seconds.' });
  }
  if (p3 === 'market' && !p4 && req.method === 'POST') {
    if (typeof input.paused !== 'boolean') return fail(400, 'paused: true or false');
    await m.setPaused(input.paused);
    await a.log(input.paused ? 'market.pause' : 'market.resume', 'market', note);
    return json({ ok: true, marketPaused: input.paused });
  }
  if (p3 === 'fee' && !p4 && req.method === 'PUT') {
    if (isDirect(env)) return fail(409, 'Buyers pay sites directly: there is no fee to set.');
    const fee = input.fee;
    const before = await m.fee();
    if (typeof fee !== 'number' || !(await m.setFee(fee))) return fail(400, `fee: a fraction from 0 to ${MAX_MARKET_FEE} (0.001 = 0.1%)`);
    await a.log('market.fee', 'market', note, { from: before, to: fee });
    return json({ ok: true, fee });
  }
  if (p3 === 'sites' && p4) {
    if (!SITE_ID.test(p4)) return fail(400, 'site: invalid');
    if (!p5 && req.method === 'POST') {
      if (typeof input.stopped !== 'boolean') return fail(400, 'stopped: true or false');
      if (input.stopped) await a.stopSite(p4, note); else await a.startSite(p4);
      await queue(env, p4).setStopped(p4, input.stopped);
      hold = null;
      await a.log(input.stopped ? 'site.stop' : 'site.start', p4, note);
      return json({ ok: true, site: p4, stopped: input.stopped });
    }
    if (p5 === 'jobs' && p6 && req.method === 'POST') {
      const action = parts[7];
      const state = ({ pause: 'paused', resume: 'active', cancel: 'cancelled' } as const)[action as 'pause'];
      if (!state) return fail(404, 'action: pause, resume or cancel');
      if (!(await queue(env, p4).setJobState(p6, state))) return fail(409, 'job not found, still preparing, or already finished');
      await a.log(`job.${action}`, `${p4}/${p6}`, note);
      return json({ ok: true, state });
    }
    if (p5 === 'contributors' && p6 && !parts[7] && req.method === 'POST') {
      if (!HASH.test(p6)) return fail(400, 'who: the 64-character hex hash of a contributor key');
      if (typeof input.banned !== 'boolean') return fail(400, 'banned: true or false');
      const matched = await queue(env, p4).banContributor(p6, input.banned);
      if (!matched) return fail(404, 'No contributor with that key hash on this site.');
      await a.log(input.banned ? 'contributor.ban' : 'contributor.unban', `${p4}/${p6}`, note);
      return json({ ok: true, matched, banned: input.banned });
    }
    return fail(404, 'not found');
  }
  // Buyer review and kill switches: the routes of buy.ts, logged here.
  if ((p3 === 'orders' && p4 && p5 && req.method === 'POST') || (p3 === 'buyers' && p4 && !p5 && req.method === 'PUT')) {
    const inner = new Request(new URL(`/v1/admin/${p3}/${p4}${p5 ? '/' + p5 : ''}`, url), { method: req.method, headers: req.headers, body: raw || undefined });
    const res = await buyRoutes(inner, env, new Owners(d1(env.DB)), ['v1', 'admin', p3, p4, ...(p5 ? [p5] : [])]);
    if (res.ok) await a.log(p3 === 'orders' ? `order.${p5}` : `buyer.${String(input.state)}`, p4, note);
    return res;
  }
  return fail(404, 'not found');
}
