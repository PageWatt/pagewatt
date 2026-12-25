// House orders (SPEC §7.4): standing orders the platform owner places from the admin console so the public
// market always shows a real book. With direct payments PageWatt pays no money, so a house bid is matched
// only with sites of the same organization or run by the platform (Market.room), where nothing is owed. Work that
// PageWatt needs from other sites goes through the exchange, paid in credits. A house ask is a selling site's reserve. Trades still happen only when a selling site's reader lends.
//
// Admin token only (admin.ts routes /v1/admin/house…):
//   GET    /v1/admin/house                 house bids (with their job round and payer), asks (selling sites)
//   POST   /v1/admin/house/bids            {site, job?, org?, usdPerHour, dailyUsd, note?}
//            job: a finished or running open job of the site (default: its latest search index). A finished
//            job starts a new round at once. org: who pays (default: the organization that owns the site).
//   DELETE /v1/admin/house/bids/:id        cancels it
//   PUT    /v1/admin/house/asks/:site      {usdPerHour: number | null, auto?, maxUsdPerHour?}  the reserve, the minimum when auto (default true); null: stop selling
//
// usdPerHour is a house bid's base price: what it offers follows its backlog, from 85% to 175% (Market.livePrice).
// A house bid never closes on its own: its budget renews each UTC day (at auction time) and its job gets a
// new round when it is done (market-do.ts, Queue.repeatJob). Self-trades are skipped by the claim (a site never
// sells to its own bid), so the bid's site must differ from the selling site whose readers should run it.

import { levelOf, marketId, unitSeconds, type JobSpec, type JobStatus } from '@pagewatt/spec';
import type { BidInfo } from './market-do.ts';
import type { Db } from './db.ts';
import { fail, json, SITE_ID, type Env } from './http.ts';
import { payProblem } from './pay.ts';
import { syncOwnPayer, syncSeller } from './direct-routes.ts';

const queue = (env: Env, id: string) => env.SITES.get(env.SITES.idFromName(id));
const marketDO = (env: Env) => env.MARKET.get(env.MARKET.idFromName('global'));

/** Highest daily budget of one house bid, in USD (test mode; a guard against typos). */
export const HOUSE_DAILY_MAX_USD = 10;
/** Highest house price, USD per reference hour (the same cap as buyers' orders). */
const MAX_USD_PER_HOUR = 100;

export interface HouseBidRequest { site?: string; job?: string; org?: string; usdPerHour?: number; dailyUsd?: number }

/**
 * Checks a house bid against its job. Returns the bid to place (without its job, which may be a new round),
 * or the problem. The job must be open (strangers' browsers run it), have a reference speed, and be
 * running or finished (a finished job is repeated).
 */
export function houseBidCheck(r: HouseBidRequest | null, spec: JobSpec | null, status: Pick<JobStatus, 'state'> | null):
  { price: number; daily: number; info: BidInfo; market: string; repeat: boolean } | { status: number; error: string } {
  if (!r || typeof r.site !== 'string' || !SITE_ID.test(r.site)) return { status: 400, error: 'site: the site whose job the bid pays for' };
  if (!spec || !status) return { status: 404, error: 'job not found on that site (give job, or the site needs a search index)' };
  if (levelOf(spec) !== 'open') return { status: 422, error: 'Only open jobs (public content) can be house bids: readers of other sites run them.' };
  if (unitSeconds(spec) === null) return { status: 422, error: "This job's model has no reference speed, so it can't be traded." };
  if (status.state !== 'active' && status.state !== 'done') return { status: 409, error: `The job is ${status.state}: give a running or finished job.` };
  if (typeof r.usdPerHour !== 'number' || !(r.usdPerHour > 0) || r.usdPerHour > MAX_USD_PER_HOUR) return { status: 400, error: `usdPerHour: above 0 and at most ${MAX_USD_PER_HOUR} (per reference hour)` };
  if (typeof r.dailyUsd !== 'number' || !(r.dailyUsd >= 0.001) || r.dailyUsd > HOUSE_DAILY_MAX_USD) return { status: 400, error: `dailyUsd: from 0.001 to ${HOUSE_DAILY_MAX_USD}` };
  const info: BidInfo = { runtime: spec.runtime, task: spec.task, preset: spec.preset, model: { id: spec.model.id, sha256: spec.model.sha256, dtype: spec.model.dtype, bytes: spec.model.bytes }, ...(spec.devices === 'computers' ? { devices: 'computers' as const } : {}) };
  return { price: Math.round(r.usdPerHour * 1e6), daily: Math.round(r.dailyUsd * 1e9), info, market: marketId(spec), repeat: status.state === 'done' };
}

/** Routes under /v1/admin/house (the admin token is already checked). log: an admin audit row. */
export async function houseRoutes(req: Request, env: Env, db: Db, parts: string[], input: Record<string, unknown>,
  log: (action: string, target: string, detail?: unknown) => Promise<void>): Promise<Response> {
  const [, , , what, id] = parts; // v1 admin house what id
  const m = marketDO(env);

  if (!what && req.method === 'GET') {
    const [bids, view] = await Promise.all([m.houseBids(), m.admin()]);
    const orgIds = [...new Set(bids.map(b => b.owner.replace(/^buyer:/, '')))];
    const orgs = new Map<string, string>();
    for (const o of orgIds) { const row = await db.first<{ name: string }>('SELECT name FROM orgs WHERE id = ?', o); if (row) orgs.set(o, row.name); }
    return json({
      bids: await Promise.all(bids.map(async b => {
        const org = b.owner.replace(/^buyer:/, '');
        const job = await queue(env, b.site).status(b.job).catch(() => null);
        const sellsToo = view.sellers.some(s => s.site === b.site);
        return {
          id: b.id, site: b.site, job: b.job, template: b.template, market: b.market, task: b.info?.task ?? null, model: b.info?.model.id ?? null,
          payer: { org, name: orgs.get(org) ?? null }, usdPerHour: b.price / 1e6, usdPerHourNow: b.now / 1e6, dailyUsd: b.daily / 1e9,
          today: { budgetUsd: b.budget / 1e9, spentUsd: b.spent / 1e9 }, renewedDay: new Date(b.day * 86_400_000).toISOString().slice(0, 10),
          round: job ? { state: job.state, tasks: job.tasks, done: job.done } : null,
          ...(sellsToo && view.sellers.length === 1 ? { warning: 'Its site is the only selling site: a site never sells to its own bid, so nothing can trade.' } : {}),
          created: b.created
        };
      })),
      // usdPerHour: the minimum; with automatic pricing (auto) the site asks askUsdPerHour now, following the market.
      asks: view.sellers.map(s => ({ site: s.site, usdPerHour: s.reserve / 1e6, auto: s.auto, maxUsdPerHour: s.max === null ? null : s.max / 1e6, askUsdPerHour: s.ask / 1e6 })),
      howToTrade: 'Trades happen when a reader of a selling site lends (for example: open demo.pagewatt.com, accept, and keep the tab visible for a minute).'
    });
  }

  if (what === 'bids' && !id && req.method === 'POST') {
    const r = input as HouseBidRequest;
    const site = typeof r.site === 'string' && SITE_ID.test(r.site) ? r.site : null;
    const q = site ? queue(env, site) : null;
    const jobId = typeof r.job === 'string' && r.job ? r.job : q ? await q.latestSearch() : null;
    const [spec, status] = q && jobId ? await Promise.all([q.spec(jobId), q.status(jobId)]) : [null, null];
    const out = houseBidCheck(r, spec, status);
    if ('error' in out) return fail(out.status, out.error);
    // Who pays: the given organization, else the one that owns the site.
    const org = typeof r.org === 'string' && r.org ? r.org : (await db.first<{ org: string | null }>('SELECT org FROM sites WHERE id = ? AND verified = 1', site))?.org ?? null;
    if (!org || !(await db.first('SELECT 1 FROM orgs WHERE id = ?', org))) return fail(400, 'org: no such organization (give org, or use a verified site that belongs to one)');
    const unpaid = await payProblem(env, org);
    if (unpaid) return fail(402, `That organization cannot pay yet: ${unpaid}`);
    const job = out.repeat ? await q!.repeatJob(jobId!) : jobId!;
    if (!job) return fail(409, 'This finished job has no finished tasks to repeat.');
    await syncOwnPayer(env, org);
    const bid = await m.placeHouseBid({ owner: `buyer:${org}`, payer: org, site: site!, job, market: out.market, price: out.price, info: out.info }, out.daily, jobId!);
    await log('house.bid.place', site!, { bid, job, template: jobId, org, usdPerHour: out.price / 1e6, dailyUsd: out.daily / 1e9 });
    return json({ id: bid, site, job, template: jobId, org, usdPerHour: out.price / 1e6, dailyUsd: out.daily / 1e9 }, 201);
  }

  if (what === 'bids' && id && req.method === 'DELETE') {
    if (!(await m.isHouse(id))) return fail(404, 'no open house bid with that id');
    await m.cancelBid(id);
    await log('house.bid.cancel', id);
    return json({ ok: true });
  }

  if (what === 'asks' && id && req.method === 'PUT') {
    if (!SITE_ID.test(id)) return fail(400, 'site: invalid');
    const reserve = input.usdPerHour, auto = input.auto === undefined ? true : input.auto === true; // PageWatt's own sites follow the market unless told otherwise
    if (reserve !== null && (typeof reserve !== 'number' || !(reserve > 0) || reserve > MAX_USD_PER_HOUR)) return fail(400, `usdPerHour: above 0 and at most ${MAX_USD_PER_HOUR}, or null to stop selling`);
    const max = typeof input.maxUsdPerHour === 'number' && typeof reserve === 'number' && input.maxUsdPerHour > reserve && input.maxUsdPerHour <= MAX_USD_PER_HOUR ? Math.round(input.maxUsdPerHour * 1e6) : null;
    await m.setSeller(id, reserve === null ? null : Math.round(reserve * 1e6), auto, max);
    if (reserve !== null) await syncSeller(env, id);
    await log(reserve === null ? 'house.ask.cancel' : 'house.ask.place', id, { usdPerHour: reserve, auto, maxUsdPerHour: max === null ? null : max / 1e6 });
    return json({ ok: true, site: id, usdPerHour: reserve, auto, note: 'Lease servers pick up a new reserve within a minute.' });
  }
  return fail(404, 'not found');
}
