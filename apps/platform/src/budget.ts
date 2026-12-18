// Monthly budget guard: a cap on the Cloudflare bill, enforced in code.
//
// Cloudflare has no spending cap on the Workers Paid plan: usage past the included amounts is billed.
// Every hour (cron) this reads the account's month-to-date usage from Cloudflare's own analytics (the
// numbers billing uses), prices what goes past the plan's included amounts, and when that reaches
// BUDGET_USD (default $5 of usage on top of the $5 plan) it holds all work: /v1/lease answers "no work"
// until the 1st of next month (UTC) or until the admin raises the budget. Websites, dashboards and
// payments keep working; only browsers stop taking tasks, which is what drives usage.
//
// It is a cap with a delay, not a meter: analytics lag a few minutes and the check runs hourly, so the
// bill can pass the budget by at most about an hour of usage. At 80% the admin is emailed.
//
// Needs two secrets: CF_ACCOUNT_ID and CF_ANALYTICS_TOKEN (an API token with "Account Analytics: Read"
// only). Without them the guard does nothing and the admin console says so.

import type { Env } from './http.ts';
import { d1 } from './db.ts';

/** Workers Paid plan: what is included each month, and the price past it (USD), as of Dec 2026. */
export const PLAN = {
  base: 5,
  lines: {
    workerRequests: { included: 10_000_000, perMillion: 0.30, label: 'Worker requests' },
    doRequests: { included: 1_000_000, perMillion: 0.15, label: 'Durable Object requests' },
    doGbSeconds: { included: 400_000, perMillion: 12.50, label: 'Durable Object duration (GB-s)' },
    doRowsRead: { included: 25_000_000_000, perMillion: 0.001, label: 'Durable Object rows read' },
    doRowsWritten: { included: 50_000_000, perMillion: 1.00, label: 'Durable Object rows written' },
    d1RowsRead: { included: 25_000_000_000, perMillion: 0.001, label: 'D1 rows read' },
    d1RowsWritten: { included: 50_000_000, perMillion: 1.00, label: 'D1 rows written' }
  }
} as const;
export type Line = keyof typeof PLAN.lines;
export type Usage = Record<Line, number>;

/**
 * Durable Objects are billed for wall-clock time in memory (128 MB each), which can exceed the active
 * time analytics report (an object waits in memory between requests). Counted double, to stay on the safe side.
 */
const DURATION_SAFETY = 2;
const GB_PER_OBJECT = 0.128;

export const DEFAULT_BUDGET_USD = 5;
const HOLD_KEY = 'budget_hold';
const STATE_KEY = 'budget_state';

/** Price of the usage past the included amounts, per line and in total (USD). */
export function overage(u: Usage) {
  const lines = (Object.keys(PLAN.lines) as Line[]).map(k => {
    const l = PLAN.lines[k];
    const over = Math.max(0, u[k] - l.included);
    return { line: k, label: l.label, used: u[k], included: l.included, usd: (over / 1e6) * l.perMillion };
  });
  return { lines, usd: lines.reduce((a, l) => a + l.usd, 0) };
}

/** Month (UTC) as YYYY-MM. */
export const monthOf = (t: number) => new Date(t).toISOString().slice(0, 7);

/** Month-to-date usage from Cloudflare's GraphQL analytics. */
export async function fetchUsage(env: Env, now: number, fetcher: typeof fetch = fetch): Promise<Usage> {
  const since = `${monthOf(now)}-01`;
  const query = `query($a:String!,$d:Date!){ viewer { accounts(filter:{accountTag:$a}) {
    dp: durableObjectsPeriodicGroups(limit:1, filter:{date_geq:$d}) { sum { activeTime rowsRead rowsWritten } }
    di: durableObjectsInvocationsAdaptiveGroups(limit:1, filter:{date_geq:$d}) { sum { requests } }
    w: workersInvocationsAdaptive(limit:1, filter:{date_geq:$d}) { sum { requests } }
    d1: d1AnalyticsAdaptiveGroups(limit:1, filter:{date_geq:$d}) { sum { rowsRead rowsWritten } } } } }`;
  const r = await fetcher('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables: { a: env.CF_ACCOUNT_ID, d: since } })
  });
  const body = await r.json() as { data?: { viewer: { accounts: Array<Record<string, Array<{ sum: Record<string, number> }>>> } }; errors?: Array<{ message: string }> | null };
  const a = body.data?.viewer.accounts[0];
  if (!r.ok || !a || body.errors?.length) throw new Error(`analytics: ${body.errors?.[0]?.message ?? r.status}`);
  const s = (k: string) => a[k]?.[0]?.sum ?? {};
  return {
    workerRequests: s('w').requests ?? 0,
    doRequests: s('di').requests ?? 0,
    doGbSeconds: ((s('dp').activeTime ?? 0) / 1e6) * GB_PER_OBJECT * DURATION_SAFETY,
    doRowsRead: s('dp').rowsRead ?? 0,
    doRowsWritten: s('dp').rowsWritten ?? 0,
    d1RowsRead: s('d1').rowsRead ?? 0,
    d1RowsWritten: s('d1').rowsWritten ?? 0
  };
}

export interface BudgetState {
  configured: boolean; month: string; checked: number; budgetUsd: number; overageUsd: number;
  projectedUsd: number; held: boolean; error?: string; lines?: ReturnType<typeof overage>['lines'];
}

async function setting(env: Env, key: string): Promise<string | null> {
  if (!env.DB) return null;
  return (await d1(env.DB).first<{ value: string }>('SELECT value FROM admin_settings WHERE key = ?', key))?.value ?? null;
}
async function put(env: Env, key: string, value: string, now: number) {
  if (!env.DB) return;
  await d1(env.DB).run('INSERT INTO admin_settings (key, value, updated) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated = excluded.updated', key, value, now);
}

/** The budget in USD of usage past the plan: admin setting, else BUDGET_USD, else the default. */
export async function budgetUsd(env: Env): Promise<number> {
  const v = Number((await setting(env, 'budget_usd')) ?? env.BUDGET_USD ?? DEFAULT_BUDGET_USD);
  return Number.isFinite(v) && v >= 0 ? v : DEFAULT_BUDGET_USD;
}

/** Hourly: reads usage, prices it, holds work when the budget is reached, emails the admin at 80%. */
export async function checkBudget(env: Env, now = Date.now(), fetcher: typeof fetch = fetch, notify?: (subject: string, text: string) => Promise<unknown>): Promise<BudgetState> {
  const month = monthOf(now);
  const budget = await budgetUsd(env);
  if (!env.CF_ANALYTICS_TOKEN || !env.CF_ACCOUNT_ID) {
    const state: BudgetState = { configured: false, month, checked: now, budgetUsd: budget, overageUsd: 0, projectedUsd: 0, held: false };
    await put(env, STATE_KEY, JSON.stringify(state), now);
    return state;
  }
  let state: BudgetState;
  try {
    const o = overage(await fetchUsage(env, now, fetcher));
    const start = Date.parse(`${month}-01T00:00:00Z`);
    const end = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth() + 1, 1);
    const projected = o.usd * (end - start) / Math.max(3600_000, now - start);
    const held = o.usd >= budget;
    state = { configured: true, month, checked: now, budgetUsd: budget, overageUsd: round(o.usd), projectedUsd: round(projected), held, lines: o.lines };
    const before = JSON.parse((await setting(env, STATE_KEY)) ?? '{}') as Partial<BudgetState>;
    if (held) await put(env, HOLD_KEY, month, now);
    const warned = before.month === month && (before.overageUsd ?? 0) >= budget * 0.8;
    if (notify && !warned && o.usd >= budget * 0.8)
      await notify(held ? 'PageWatt: monthly budget reached, work is on hold' : 'PageWatt: 80% of the monthly budget used',
        `Usage past the Workers Paid plan this month: $${round(o.usd)} of a $${budget} budget (projected $${round(projected)} by month end).\n` +
        (held ? 'Browsers take no work until the 1st (UTC) or until you raise the budget in the admin console.\n' : 'At 100%, browsers stop taking work until the 1st (UTC).\n'));
  } catch (e) {
    // Analytics unreachable: keep the last decision (a hold stays a hold), report the error.
    const before = JSON.parse((await setting(env, STATE_KEY)) ?? '{}') as Partial<BudgetState>;
    state = { configured: true, month, checked: now, budgetUsd: budget, overageUsd: before.overageUsd ?? 0, projectedUsd: before.projectedUsd ?? 0, held: (await setting(env, HOLD_KEY)) === month, error: (e as Error).message };
  }
  await put(env, STATE_KEY, JSON.stringify(state), now);
  return state;
}

/** True while this month's budget hold is on (a hold from an earlier month has expired). */
export async function budgetHeld(env: Env, now = Date.now()): Promise<boolean> {
  return (await setting(env, HOLD_KEY)) === monthOf(now);
}

/** Admin: the last check. */
export async function budgetState(env: Env): Promise<BudgetState | null> {
  const v = await setting(env, STATE_KEY);
  return v ? JSON.parse(v) as BudgetState : null;
}

/** Admin: sets the budget (USD of usage past the plan); lifts this month's hold if usage is now under it. */
export async function setBudget(env: Env, usd: number, now = Date.now()) {
  await put(env, 'budget_usd', String(usd), now);
  const s = await budgetState(env);
  if (env.DB && s && s.month === monthOf(now) && s.overageUsd < usd) await d1(env.DB).run('DELETE FROM admin_settings WHERE key = ?', HOLD_KEY);
}

const round = (x: number) => Math.round(x * 100) / 100;
