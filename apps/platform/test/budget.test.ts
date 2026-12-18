import { describe, expect, it } from 'vitest';
import { budgetHeld, budgetState, checkBudget, overage, PLAN, setBudget, type Usage } from '../src/budget.ts';
import { leaseHold } from '../src/admin.ts';
import type { Env } from '../src/http.ts';
import { memoryD1 } from './helpers.ts';

const zero: Usage = { workerRequests: 0, doRequests: 0, doGbSeconds: 0, doRowsRead: 0, doRowsWritten: 0, d1RowsRead: 0, d1RowsWritten: 0 };
const NOW = Date.parse('2026-12-18T12:00:00Z');

/** A fake Cloudflare analytics answer with the given month-to-date numbers. */
function analytics(u: { doRequests?: number; activeTimeUs?: number; doRowsRead?: number; workerRequests?: number }, fail = false): typeof fetch {
  return (async () => fail ? new Response('{"errors":[{"message":"down"}]}', { status: 500 }) : Response.json({ data: { viewer: { accounts: [{
    dp: [{ sum: { activeTime: u.activeTimeUs ?? 0, rowsRead: u.doRowsRead ?? 0, rowsWritten: 0 } }],
    di: [{ sum: { requests: u.doRequests ?? 0 } }],
    w: [{ sum: { requests: u.workerRequests ?? 0 } }],
    d1: [{ sum: { rowsRead: 0, rowsWritten: 0 } }] }] } }, errors: null })) as unknown as typeof fetch;
}
const env = (extra: Partial<Env> = {}) => ({ DB: memoryD1(), CF_ACCOUNT_ID: 'acc', CF_ANALYTICS_TOKEN: 'tok', ...extra }) as unknown as Env;

describe('budget guard', () => {
  it('prices only what goes past the included amounts', () => {
    expect(overage(zero).usd).toBe(0);
    expect(overage({ ...zero, doRowsRead: PLAN.lines.doRowsRead.included }).usd).toBe(0);
    // 2 million DO requests: 1 million past the included one, at $0.15.
    expect(overage({ ...zero, doRequests: 2_000_000 }).usd).toBeCloseTo(0.15);
  });

  it('holds all work when the budget is reached, and emails once at 80%', async () => {
    const e = env();
    const mails: string[] = [];
    const notify = async (s: string) => { mails.push(s); };
    // Under budget: $0.75 of a $5 budget.
    let s = await checkBudget(e, NOW, analytics({ doRequests: 6_000_000 }), notify);
    expect(s.held).toBe(false); expect(s.overageUsd).toBe(0.75); expect(mails).toEqual([]);
    expect(await leaseHold(e, 'demo')).toBeNull();
    // 34 million requests: $4.95, past 80%.
    s = await checkBudget(e, NOW + 3600_000, analytics({ doRequests: 34_000_000 }), notify);
    expect(s.held).toBe(false); expect(mails).toHaveLength(1);
    await checkBudget(e, NOW + 7200_000, analytics({ doRequests: 34_100_000 }), notify);
    expect(mails).toHaveLength(1); // not again
    // Past $5: held. Every lease answers "no work".
    s = await checkBudget(e, NOW + 10800_000, analytics({ doRequests: 40_000_000 }), notify);
    expect(s.held).toBe(true);
    expect(await budgetHeld(e, NOW + 10800_000)).toBe(true);
  });

  it('a hold survives an analytics outage, ends with the month, and lifts when the admin raises the budget', async () => {
    const e = env();
    await checkBudget(e, NOW, analytics({ doRequests: 50_000_000 }));
    const s = await checkBudget(e, NOW + 3600_000, analytics({}, true));
    expect(s.error).toBeTruthy(); expect(s.held).toBe(true);
    expect(await budgetHeld(e, Date.parse('2027-01-01T00:30:00Z'))).toBe(false);
    await setBudget(e, 20, NOW + 7200_000);
    expect(await budgetHeld(e, NOW + 7200_000)).toBe(false);
    expect((await budgetState(e))?.held).toBe(true); // the state of the last check, until the next one
  });

  it('without the secrets it does nothing and says so', async () => {
    const e = env({ CF_ANALYTICS_TOKEN: undefined });
    const s = await checkBudget(e, NOW, analytics({ doRequests: 1e9 }));
    expect(s).toMatchObject({ configured: false, held: false });
  });
});
