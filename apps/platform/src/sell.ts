// The site side of the market (SPEC §3.3, §7.2, M5 part 4), for site owners in the dashboard:
//   GET    /v1/me/sites/:id/market                 reserve, last price, open markets, earnings, receipts, speedrun bids
//   POST   /v1/me/sites/:id/jobs/:job/speedrun     {usdPerHour | usdPerUnit, budgetUsd, deadline?} a cash bid on the site's own job
//   DELETE /v1/me/sites/:id/jobs/:job/speedrun     cancels it
// Selling itself (the reserve) is PUT /v1/me/sites/:id/sell in index.ts.
// Roles (iam.ts): reading needs site.view; speedrun bids spend the organization's money: market.spend.

import { hourFromPerUnit, marketId, perUnitFromHour, unitSeconds, workUnit, type JobSpec } from '@pagewatt/spec';
import type { NewBid } from './market.ts';
import type { BidInfo } from './market-do.ts';
import { body, fail, json, type Env } from './http.ts';
import { denied, type Action } from './iam.ts';
import type { Site } from './owners.ts';
import { payProblem } from './pay.ts';
import { isDirect, syncOwnPayer } from './direct-routes.ts';

const queue = (env: Env, id: string) => env.SITES.get(env.SITES.idFromName(id));
const marketDO = (env: Env) => env.MARKET.get(env.MARKET.idFromName('global'));

/** Most a site may have open in speedrun bids, in USD. */
export const SPEEDRUN_LIMIT_USD = 100;
/** Highest price per reference hour (the same cap as buyers' orders). */
const MAX_USD_PER_HOUR = 100;

type Priced = Pick<JobSpec, 'runtime' | 'task' | 'preset' | 'model'>;
const usd = (nano: number) => nano / 1e9;
const unitPrice = (job: Priced, microPerHour: number) => {
  const s = unitSeconds(job);
  return { unit: workUnit(job).marketUnitLabel, usdPerUnit: s === null ? null : perUnitFromHour(microPerHour, s) };
};

export interface SpeedrunRequest { usdPerHour?: number; usdPerUnit?: number; budgetUsd?: number; deadline?: string }

/**
 * Checks a speedrun request against the site's job. Returns the bid to place, or the problem.
 * The job must be running (a paused or preparing job has no work to hand out, so its bid would close at once)
 * and its model must have a reference speed (the market trades reference seconds).
 */
export function speedrunBid(site: string, jobId: string, r: SpeedrunRequest | null, spec: JobSpec | null, state: string | null, now = Date.now()):
  { bid: NewBid } | { status: number; error: string } {
  if (!spec || !state) return { status: 404, error: 'job not found' };
  if (state !== 'active') return { status: 409, error: state === 'paused' ? 'Resume the job first: a paused job has no work to hand out.' : `The job is ${state}: only a running job can be sped up.` };
  const seconds = unitSeconds(spec);
  if (seconds === null) return { status: 422, error: "This job's model has no measured reference speed yet, so it can't be traded." };
  if (!r) return { status: 400, error: 'body: {usdPerHour or usdPerUnit, budgetUsd, deadline?}' };
  const price = typeof r.usdPerHour === 'number' ? Math.round(r.usdPerHour * 1e6) : typeof r.usdPerUnit === 'number' ? hourFromPerUnit(r.usdPerUnit, seconds) : NaN;
  if (!(price > 0) || price > MAX_USD_PER_HOUR * 1e6) return { status: 400, error: `usdPerHour (per reference hour) or usdPerUnit (per ${workUnit(spec).marketUnitLabel}): a price above 0 and at most $${MAX_USD_PER_HOUR} per reference hour` };
  if (typeof r.budgetUsd !== 'number' || !(r.budgetUsd >= 0.01) || r.budgetUsd > SPEEDRUN_LIMIT_USD) return { status: 400, error: `budgetUsd: from 0.01 to ${SPEEDRUN_LIMIT_USD}` };
  const deadline = r.deadline ? Date.parse(r.deadline) : null;
  if (deadline !== null && !(deadline > now)) return { status: 400, error: 'deadline: a future date (ISO 8601)' };
  const info: BidInfo = { runtime: spec.runtime, task: spec.task, preset: spec.preset, model: { id: spec.model.id, sha256: spec.model.sha256, dtype: spec.model.dtype, bytes: spec.model.bytes }, ...(spec.devices === 'computers' ? { devices: 'computers' as const } : {}) };
  return { bid: { owner: `site:${site}`, site, job: jobId, market: marketId(spec), price, budget: Math.round(r.budgetUsd * 1e9), deadline, info } };
}

/**
 * Routes under /v1/me/sites/:id/… for a verified site of the current organization (or shared with it);
 * null when the path isn't one of them. may: the member's permission check on this site; log: audit entry.
 */
export async function sellRoutes(req: Request, env: Env, site: Site, parts: string[], may: (a: Action) => boolean = () => true,
  log: (action: string, detail: string) => Promise<void> = async () => {}): Promise<Response | null> {
  const [, , , , what, job, action] = parts; // v1 me sites :id what job action
  const m = marketDO(env);

  if (what === 'market' && !job && req.method === 'GET') {
    if (!may('site.view')) return fail(403, denied('site.view'));
    const v = await m.siteMarket(site.id);
    const totals = (t: { work: number; amount: number; fee: number }) => ({ referenceHours: t.work / 3.6e6, usd: usd(t.amount), feeUsd: usd(t.fee), netUsd: usd(t.amount - t.fee) });
    // Open markets (task + model), so a reserve per reference hour can be read in each market's own unit.
    const markets = new Map<string, { market: string; model: string; task: string; unit: string; unitSeconds: number | null; bids: number }>();
    for (const w of v.work) {
      if (!w.info) continue;
      const e = markets.get(w.market) ?? { market: w.market, model: w.info.model.id, task: w.info.task, unit: workUnit(w.info as Priced).marketUnitLabel, unitSeconds: unitSeconds(w.info as Priced), bids: 0 };
      e.bids++;
      markets.set(w.market, e);
    }
    const open = v.bids.filter(b => b.state === 'open').reduce((s, b) => s + Math.max(0, b.budget - b.spent), 0);
    // The newest bid per job (open or closed): what the Workload table shows.
    const latest = new Map<string, (typeof v.bids)[number]>();
    for (const b of v.bids) if (!latest.has(b.job)) latest.set(b.job, b);
    return json({
      // usdPerHour: the price, or the minimum with automatic pricing (auto); askUsdPerHour: what the site asks now.
      sell: { usdPerHour: v.reserve === null ? null : v.reserve / 1e6, auto: v.auto ?? false, maxUsdPerHour: v.max == null ? null : v.max / 1e6, askUsdPerHour: v.ask == null ? null : v.ask / 1e6 },
      fee: v.fee,
      lastUsdPerHour: v.last === null ? null : v.last / 1e6,
      markets: [...markets.values()],
      earnings: { today: totals(v.totals.today), week: totals(v.totals.week), all: totals(v.totals.all), pending: totals(v.totals.pending) },
      receipts: v.receipts,
      speedruns: [...latest.values()].map(b => ({
        id: b.id, job: b.job, state: b.state, usdPerHour: b.price / 1e6, ...(b.info ? unitPrice(b.info as Priced, b.price) : { unit: null, usdPerUnit: null }),
        budgetUsd: usd(b.budget), spentUsd: usd(b.spent), deadline: b.deadline, created: b.created
      })),
      limits: { speedrunOpenUsd: usd(open), speedrunMaxUsd: SPEEDRUN_LIMIT_USD },
      settlement: isDirect(env) ? 'direct' : 'stripe'
    });
  }

  if (what === 'jobs' && job && action === 'speedrun') {
    if (!may('market.spend')) return fail(403, denied('market.spend'));
    if (req.method === 'DELETE') {
      if (!(await m.cancelOwnBid(`site:${site.id}`, job))) return fail(404, 'This job has no open speedrun bid.');
      await log('speedrun.cancel', `job ${job.slice(0, 8)}`);
      return json({ ok: true });
    }
    if (req.method !== 'POST') return fail(405, 'POST or DELETE');
    const unpaid = await payProblem(env, site.org);
    if (unpaid) return fail(402, unpaid);
    const [spec, status] = await Promise.all([queue(env, site.id).spec(job), queue(env, site.id).status(job)]);
    const out = speedrunBid(site.id, job, await body<SpeedrunRequest>(req), spec, status?.state ?? null);
    if ('error' in out) return fail(out.status, out.error);
    if (site.org) await syncOwnPayer(env, site.org);
    const placed = await m.placeOwnBid({ ...out.bid, payer: site.org }, SPEEDRUN_LIMIT_USD * 1e9);
    if ('error' in placed) return fail(409, placed.error);
    await log('speedrun.place', `job ${job.slice(0, 8)}: $${out.bid.price / 1e6} per reference hour, budget $${usd(out.bid.budget)}`);
    return json({ id: placed.id, usdPerHour: out.bid.price / 1e6, ...unitPrice(spec!, out.bid.price), budgetUsd: usd(out.bid.budget), deadline: out.bid.deadline }, 201);
  }
  return null;
}
