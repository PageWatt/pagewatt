// What verification costs (migration 0019): of the results browsers send, how many are useful, and how many are
// second copies, test tasks with a known answer, or refused. Counted from each submission, so it adds no request.
//
// A task's first accepted result is the useful one. Every later result for the same task is a copy, whether it was
// asked because the first came from a new browser, by the random duplicate rate, or for a vote. Private fleets are
// left out: their members are trusted and their results are not compared here.

import type { Db } from './db.ts';

export const KINDS = ['useful', 'copies', 'tests', 'refused'] as const;
export type ResultKind = (typeof KINDS)[number];
export interface Checks { count: Record<ResultKind, number>; milli: Record<ResultKind, number>; /** Results sent by browsers not yet trusted. */ fresh: number }

const zero = () => Object.fromEntries(KINDS.map(k => [k, 0])) as Record<ResultKind, number>;
export const noChecks = (): Checks => ({ count: zero(), milli: zero(), fresh: 0 });
export const checksTotal = (c: Checks) => KINDS.reduce((n, k) => n + c.count[k], 0);

export async function addChecks(db: Db, day: string, c: Checks) {
  const cols = [...KINDS.flatMap(k => [k, `${k}_milli`]), 'fresh'];
  await db.run(`INSERT INTO result_checks (day, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})
    ON CONFLICT (day) DO UPDATE SET ${cols.map(x => `${x} = ${x} + excluded.${x}`).join(', ')}`,
    day, ...KINDS.flatMap(k => [c.count[k], Math.round(c.milli[k])]), c.fresh);
}

export interface ChecksSummary {
  since: string; results: number;
  /** Results and share of the work (reference time; of the results when no model had a reference speed), per kind. */
  kinds: Record<ResultKind, { results: number; share: number }>;
  /** Share of the results sent by browsers not yet trusted. */
  freshShare: number;
}

/** Totals from `since` (YYYY-MM-DD) on, or null when nothing was counted. */
export async function checksSince(db: Db, since: string): Promise<ChecksSummary | null> {
  const r = await db.first<Record<string, number | string | null>>(
    `SELECT MIN(day) AS since, SUM(fresh) AS fresh, ${KINDS.map(k => `SUM(${k}) AS ${k}, SUM(${k}_milli) AS ${k}_milli`).join(', ')} FROM result_checks WHERE day >= ?`, since);
  const n = (k: string) => Number(r?.[k] ?? 0), sum = (suffix: string) => KINDS.reduce((a, k) => a + n(k + suffix), 0);
  const results = sum(''), work = sum('_milli');
  if (!results) return null;
  const share = (k: string) => Math.round((work ? n(`${k}_milli`) / work : n(k) / results) * 1000) / 1000;
  return {
    since: String(r!.since), results, freshShare: Math.round(n('fresh') / results * 1000) / 1000,
    kinds: Object.fromEntries(KINDS.map(k => [k, { results: n(k), share: share(k) }])) as ChecksSummary['kinds']
  };
}
