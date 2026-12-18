// Admin console data over the account database (SPEC §9): audit log, platform switches, network and
// work views, and the daily rollups that history and CSV read. Plain queries over the Db interface so
// tests run on node:sqlite.
//
// Cost (Cloudflare free plan): every query here is bounded by an index on day or by small tables
// (sites, buyers). Contributions (one row per contributor, day, site and mode) are only scanned for a
// single day, or by the once-a-day rollup.

import type { Db } from './db.ts';

/** Work per mode: the capacity kind that counts each task once (see work()). */
export const MODE_KIND = { own: 'own', exchange: 'bought', market: 'market', platform: 'platform', cause: 'donated' } as const;
export type Mode = keyof typeof MODE_KIND;
export const MODES = Object.keys(MODE_KIND) as Mode[];
const KIND_MODE = new Map<string, Mode>(MODES.map(m => [MODE_KIND[m], m]));
const JOB_KINDS = `('own', 'bought', 'market', 'platform', 'donated')`;
/** Kinds recorded on the site whose visitors did the work. */
const VISITOR_KINDS = `('own', 'earned', 'donated', 'platform', 'sold')`;

export const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);
export const addDays = (day: string, n: number) => dayOf(Date.parse(`${day}T00:00:00Z`) + n * 864e5);
const dayStart = (day: string) => Date.parse(`${day}T00:00:00Z`);

export interface AuditEntry { id: number; at: number; who: string; action: string; target: string | null; note: string | null; detail: string | null }
export interface ModeTotals { tasks: number; seconds: number }
export type ByMode = Record<Mode, ModeTotals>;

const emptyModes = (): ByMode => Object.fromEntries(MODES.map(m => [m, { tasks: 0, seconds: 0 }])) as ByMode;

/** Market totals for one day, from the market's sales (nano-dollars, millicredits). */
export interface MarketDay { work: number; amount: number; fee: number; trades: number }

export class AdminDb {
  constructor(private db: Db, private now: () => number = () => Date.now()) {}

  // ---- Audit log ----

  async log(action: string, target: string | null, note?: string | null, detail?: unknown) {
    await this.db.run('INSERT INTO admin_audit (at, who, action, target, note, detail) VALUES (?, ?, ?, ?, ?, ?)',
      this.now(), 'admin', action, target, note?.slice(0, 500) || null, detail === undefined ? null : JSON.stringify(detail).slice(0, 2000));
  }

  audit(limit = 100, before?: number): Promise<AuditEntry[]> {
    return before
      ? this.db.all<AuditEntry>('SELECT * FROM admin_audit WHERE id < ? ORDER BY id DESC LIMIT ?', before, Math.min(limit, 500))
      : this.db.all<AuditEntry>('SELECT * FROM admin_audit ORDER BY id DESC LIMIT ?', Math.min(limit, 500));
  }

  // ---- Switches ----

  async setting(key: string): Promise<string | null> {
    return (await this.db.first<{ value: string }>('SELECT value FROM admin_settings WHERE key = ?', key))?.value ?? null;
  }
  async setSetting(key: string, value: string | null) {
    if (value === null) await this.db.run('DELETE FROM admin_settings WHERE key = ?', key);
    else await this.db.run('INSERT INTO admin_settings (key, value, updated) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated = excluded.updated', key, value, this.now());
  }

  /** What the lease route checks: one small query for both switches. */
  async switches(): Promise<{ paused: boolean; stopped: Array<{ site: string; at: number; note: string | null }> }> {
    const rows = await this.db.all<{ kind: string; site: string; at: number; note: string | null }>(
      `SELECT 'pause' AS kind, value AS site, updated AS at, NULL AS note FROM admin_settings WHERE key = 'pause'
       UNION ALL SELECT 'stop', site, at, note FROM stopped_sites`);
    return { paused: rows.some(r => r.kind === 'pause' && r.site === '1'), stopped: rows.filter(r => r.kind === 'stop').map(({ site, at, note }) => ({ site, at, note })) };
  }
  async stopSite(site: string, note: string | null) {
    await this.db.run('INSERT INTO stopped_sites (site, at, note) VALUES (?, ?, ?) ON CONFLICT (site) DO UPDATE SET at = excluded.at, note = excluded.note', site, this.now(), note);
  }
  async startSite(site: string) { await this.db.run('DELETE FROM stopped_sites WHERE site = ?', site); }

  // ---- Live: today so far ----

  /** Work recorded today (UTC) by mode: a handful of rows (sites × kinds). */
  async today(): Promise<{ day: string; tasks: number; seconds: number; byMode: ByMode }> {
    const day = dayOf(this.now());
    const rows = await this.db.all<{ kind: string; tasks: number; milli: number }>(
      `SELECT kind, SUM(tasks) AS tasks, SUM(milli) AS milli FROM capacity WHERE day = ? AND kind IN ${JOB_KINDS} GROUP BY kind`, day);
    const byMode = emptyModes();
    for (const r of rows) { const m = KIND_MODE.get(r.kind); if (m) byMode[m] = { tasks: r.tasks, seconds: r.milli / 1000 }; }
    return { day, tasks: sum(rows.map(r => r.tasks)), seconds: sum(rows.map(r => r.milli)) / 1000, byMode };
  }

  /** Unique contributor keys, visits with work and busy time on one day. Reads that day's contribution rows. */
  async contributorsOn(day: string): Promise<{ unique: number; visits: number; busySeconds: number; tasks: number }> {
    const r = await this.db.first<{ unique: number; visits: number | null; busy: number | null; tasks: number | null }>(
      'SELECT COUNT(DISTINCT who) AS "unique", SUM(visits) AS visits, SUM(busy_ms) AS busy, SUM(tasks) AS tasks FROM contributions WHERE day = ?', day);
    return { unique: r?.unique ?? 0, visits: r?.visits ?? 0, busySeconds: (r?.busy ?? 0) / 1000, tasks: r?.tasks ?? 0 };
  }

  // ---- Network ----

  async network() {
    const today = dayOf(this.now());
    const s = await this.db.first<{ total: number; verified: number | null; new7: number | null; new30: number | null }>(
      'SELECT COUNT(*) AS total, SUM(verified) AS verified, SUM(created >= ?) AS new7, SUM(created >= ?) AS new30 FROM sites',
      dayStart(addDays(today, -6)), dayStart(addDays(today, -29)));
    const a = await this.db.first<{ d1: number; d7: number; d30: number }>(
      `SELECT COUNT(DISTINCT CASE WHEN day >= ? THEN site END) AS d1, COUNT(DISTINCT CASE WHEN day >= ? THEN site END) AS d7, COUNT(DISTINCT site) AS d30
       FROM capacity WHERE day >= ? AND kind IN ${VISITOR_KINDS}`, today, addDays(today, -6), addDays(today, -29));
    const newPerDay = await this.db.all<{ day: string; n: number }>(
      `SELECT date(created / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM sites WHERE created >= ? GROUP BY day ORDER BY day`, dayStart(addDays(today, -29)));
    const top = await this.db.all<{ site: string; tasks: number; milli: number }>(
      `SELECT site, SUM(tasks) AS tasks, SUM(milli) AS milli FROM capacity WHERE day >= ? AND kind IN ${VISITOR_KINDS}
       GROUP BY site ORDER BY milli DESC LIMIT 10`, addDays(today, -6));
    const domains = await this.domains(top.map(t => t.site));
    const buyers = await this.db.all<{ state: string; n: number }>('SELECT state, COUNT(*) AS n FROM buyers GROUP BY state');
    return {
      sites: { total: s?.total ?? 0, verified: s?.verified ?? 0, new7d: s?.new7 ?? 0, new30d: s?.new30 ?? 0, active: { d1: a?.d1 ?? 0, d7: a?.d7 ?? 0, d30: a?.d30 ?? 0 } },
      newPerDay,
      topSites: top.map(t => ({ site: t.site, domain: domains.get(t.site) ?? null, tasks: t.tasks, seconds: t.milli / 1000 })),
      buyers: Object.fromEntries(buyers.map(b => [b.state, b.n])) as Record<string, number>
    };
  }

  // ---- Work ----

  /**
   * Tasks and reference seconds by day and mode, and by site. Each task once: own, exchange and market
   * work on the site whose job ran; cause work and the platform share on the site whose visitors gave it.
   */
  async work(days = 14) {
    const since = addDays(dayOf(this.now()), -(days - 1));
    const rows = await this.db.all<{ day: string; kind: string; tasks: number; milli: number }>(
      `SELECT day, kind, SUM(tasks) AS tasks, SUM(milli) AS milli FROM capacity WHERE day >= ? AND kind IN ${JOB_KINDS} GROUP BY day, kind ORDER BY day`, since);
    const byDay = new Map<string, ByMode>();
    for (const r of rows) {
      const m = KIND_MODE.get(r.kind)!;
      const d = byDay.get(r.day) ?? emptyModes();
      d[m] = { tasks: r.tasks, seconds: r.milli / 1000 };
      byDay.set(r.day, d);
    }
    const sites = await this.db.all<{ site: string; kind: string; tasks: number; milli: number }>(
      `SELECT site, kind, SUM(tasks) AS tasks, SUM(milli) AS milli FROM capacity WHERE day >= ? AND kind IN ${JOB_KINDS} GROUP BY site, kind`, since);
    const bySite = new Map<string, { site: string; tasks: number; seconds: number; byMode: ByMode }>();
    for (const r of sites) {
      const e = bySite.get(r.site) ?? { site: r.site, tasks: 0, seconds: 0, byMode: emptyModes() };
      e.tasks += r.tasks; e.seconds += r.milli / 1000;
      e.byMode[KIND_MODE.get(r.kind)!] = { tasks: r.tasks, seconds: r.milli / 1000 };
      bySite.set(r.site, e);
    }
    const top = [...bySite.values()].sort((x, y) => y.seconds - x.seconds).slice(0, 25);
    const domains = await this.domains(top.map(t => t.site));
    const avg = await this.db.first<{ busy: number | null; tasks: number | null }>(
      `SELECT SUM(CASE WHEN metric = 'busy_seconds' THEN value END) AS busy, SUM(CASE WHEN metric = 'tasks' AND dim = '' THEN value END) AS tasks
       FROM daily_rollup WHERE day >= ?`, since);
    return {
      since, days,
      byDay: [...byDay].map(([day, byMode]) => ({ day, byMode })),
      bySite: top.map(t => ({ ...t, domain: domains.get(t.site) ?? null })),
      /** Average contributor busy seconds per accepted task, over rolled-up days (null before the first rollup). */
      busySecondsPerTask: avg?.tasks ? (avg.busy ?? 0) / avg.tasks : null
    };
  }

  /** Top sites by work their jobs got over the last days (which site queues to ask for quality numbers). */
  async topJobSites(days = 7, limit = 5): Promise<string[]> {
    return (await this.db.all<{ site: string }>(
      `SELECT site FROM capacity WHERE day >= ? AND kind IN ${JOB_KINDS} GROUP BY site ORDER BY SUM(tasks) DESC LIMIT ?`, addDays(dayOf(this.now()), -(days - 1)), limit)).map(r => r.site);
  }

  // ---- Sites ----

  sites(query = '', limit = 200) {
    const q = `%${query.replace(/[%_]/g, '')}%`;
    return this.db.all<{ id: string; domain: string; verified: number; created: number; verified_at: number | null; idle: string; email: string; stopped: number }>(
      `SELECT s.id, s.domain, s.verified, s.created, s.verified_at, s.idle, o.email, (st.site IS NOT NULL) AS stopped
       FROM sites s JOIN owners o ON o.id = s.owner LEFT JOIN stopped_sites st ON st.site = s.id
       WHERE s.id LIKE ? OR s.domain LIKE ? OR o.email LIKE ? ORDER BY s.created DESC LIMIT ?`, q, q, q, limit);
  }
  site(id: string) {
    return this.db.first<{ id: string; domain: string; verified: number; created: number; verified_at: number | null; idle: string; email: string }>(
      'SELECT s.id, s.domain, s.verified, s.created, s.verified_at, s.idle, o.email FROM sites s JOIN owners o ON o.id = s.owner WHERE s.id = ?', id);
  }
  /** Daily capacity of one site (all kinds), for its detail page. */
  siteCapacity(site: string, days = 14) {
    return this.db.all<{ day: string; kind: string; tasks: number; milli: number }>(
      'SELECT day, kind, tasks, milli FROM capacity WHERE site = ? AND day >= ? ORDER BY day DESC', site, addDays(dayOf(this.now()), -(days - 1)));
  }

  async domains(ids: string[]): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const rows = await this.db.all<{ id: string; domain: string }>(`SELECT id, domain FROM sites WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids);
    return new Map(rows.map(r => [r.id, r.domain]));
  }

  /** Buyer names by owner id (market bids carry "buyer:<owner>"). */
  async buyerNames(): Promise<Map<string, { name: string; state: string; email: string }>> {
    const rows = await this.db.all<{ owner: string; name: string; state: string; email: string }>('SELECT b.owner, b.name, b.state, o.email FROM buyers b JOIN owners o ON o.id = b.owner');
    return new Map(rows.map(r => [r.owner, r]));
  }

  async ordersInReview(): Promise<{ n: number; oldest: number | null }> {
    const r = await this.db.first<{ n: number; oldest: number | null }>(`SELECT COUNT(*) AS n, MIN(created) AS oldest FROM orders WHERE state = 'review'`);
    return { n: r?.n ?? 0, oldest: r?.oldest ?? null };
  }

  // ---- Daily rollups ----

  /** Computes one UTC day's numbers and stores them (replacing any earlier rollup of that day). */
  async rollup(day: string, market: MarketDay | null): Promise<Array<{ metric: string; dim: string; value: number }>> {
    const end = dayStart(addDays(day, 1));
    const out: Array<{ metric: string; dim: string; value: number }> = [];
    const put = (metric: string, value: number, dim = '') => out.push({ metric, dim, value: Number(value.toPrecision(12)) });

    const cap = await this.db.all<{ kind: string; tasks: number; milli: number }>(
      `SELECT kind, SUM(tasks) AS tasks, SUM(milli) AS milli FROM capacity WHERE day = ? AND kind IN ${JOB_KINDS} GROUP BY kind`, day);
    for (const m of MODES) {
      const r = cap.find(c => c.kind === MODE_KIND[m]);
      put('tasks', r?.tasks ?? 0, m);
      put('seconds', (r?.milli ?? 0) / 1000, m);
    }
    put('tasks', sum(cap.map(c => c.tasks)));
    put('seconds', sum(cap.map(c => c.milli)) / 1000);

    const c = await this.contributorsOn(day);
    put('contributors', c.unique);
    put('visits', c.visits);
    put('busy_seconds', c.busySeconds);
    const month = await this.db.first<{ n: number }>('SELECT COUNT(DISTINCT who) AS n FROM contributions WHERE day > ? AND day <= ?', addDays(day, -30), day);
    put('contributors_30d', month?.n ?? 0);

    const s = await this.db.first<{ total: number; verified: number | null; created: number | null }>(
      'SELECT COUNT(*) AS total, SUM(verified_at IS NOT NULL AND verified_at < ?) AS verified, SUM(created >= ?) AS created FROM sites WHERE created < ?',
      end, dayStart(day), end);
    put('sites', s?.total ?? 0);
    put('sites_verified', s?.verified ?? 0);
    put('sites_new', s?.created ?? 0);
    const active = await this.db.first<{ n: number }>(`SELECT COUNT(DISTINCT site) AS n FROM capacity WHERE day = ? AND kind IN ${VISITOR_KINDS}`, day);
    put('sites_active', active?.n ?? 0);

    const b = await this.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM buyers WHERE created < ?', end);
    put('buyers', b?.n ?? 0);
    const o = await this.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM orders WHERE created >= ? AND created < ?', dayStart(day), end);
    put('orders_new', o?.n ?? 0);
    const a = await this.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM admin_audit WHERE at >= ? AND at < ?', dayStart(day), end);
    put('admin_actions', a?.n ?? 0);

    if (market) {
      put('market_seconds', market.work / 1000);
      put('market_gmv_usd', market.amount / 1e9);
      put('market_fee_usd', market.fee / 1e9);
      put('market_trades', market.trades);
    }

    await this.db.batch(out.map(r => ['INSERT INTO daily_rollup (day, metric, dim, value) VALUES (?, ?, ?, ?) ON CONFLICT (day, metric, dim) DO UPDATE SET value = excluded.value', day, r.metric, r.dim, r.value]));
    return out;
  }

  /** Past days (before today) in the last `days` with no rollup yet. */
  async missingRollups(days: number): Promise<string[]> {
    const today = dayOf(this.now());
    const have = new Set((await this.db.all<{ day: string }>(`SELECT DISTINCT day FROM daily_rollup WHERE metric = 'tasks' AND dim = '' AND day >= ?`, addDays(today, -days))).map(r => r.day));
    const out: string[] = [];
    for (let i = days; i >= 1; i--) { const d = addDays(today, -i); if (!have.has(d)) out.push(d); }
    return out;
  }

  /** Rolled-up days as one row per day, a column per metric (metric or metric:dim). */
  async history(days = 90): Promise<{ columns: string[]; rows: Array<Record<string, string | number>> }> {
    const rows = await this.db.all<{ day: string; metric: string; dim: string; value: number }>(
      'SELECT day, metric, dim, value FROM daily_rollup WHERE day >= ? ORDER BY day', addDays(dayOf(this.now()), -days));
    const cols = new Set<string>(), byDay = new Map<string, Record<string, string | number>>();
    for (const r of rows) {
      const col = r.dim ? `${r.metric}:${r.dim}` : r.metric;
      cols.add(col);
      const d = byDay.get(r.day) ?? { day: r.day };
      d[col] = r.value;
      byDay.set(r.day, d);
    }
    return { columns: ['day', ...[...cols].sort()], rows: [...byDay.values()] };
  }
}

export function toCsv(h: { columns: string[]; rows: Array<Record<string, string | number>> }): string {
  const cell = (v: unknown) => { const s = v === undefined || v === null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [h.columns.join(','), ...h.rows.map(r => h.columns.map(c => cell(r[c])).join(','))].join('\n') + '\n';
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
