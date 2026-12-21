// Contributor impact (SPEC §3.1): what a contributor's lent compute did, with no account.
// Contributors are known only by the SHA-256 of their local random key; the key itself is never stored.

import type { Db } from './db.ts';
import { randomToken, sha256 } from './db.ts';
import { PLATFORM_SITE } from '@pagewatt/spec';

export interface Contribution { who: string; site: string; mode: string; tasks: number; milli: number; busyMs: number; visits: number; /** Work of an enrolled private-fleet device. */ fleet?: boolean }

export interface Impact {
  tasks: number; credits: number; busySeconds: number; visits: number; days: number; since: string | null;
  byMode: Record<string, { tasks: number; credits: number }>;
  sites: Array<{ site: string; domain: string; tasks: number }>;
  daily: Array<{ day: string; tasks: number; credits: number }>;
}

const KEY = /^[A-Za-z0-9_-]{16,128}$/;
export const validKeys = (keys: unknown): string[] | null =>
  Array.isArray(keys) && keys.length > 0 && keys.length <= 20 && keys.every(k => typeof k === 'string' && KEY.test(k)) ? [...new Set(keys as string[])] : null;
export const whoOf = (key: string) => sha256(`contributor:${key}`);

export class Contributors {
  constructor(private db: Db) {}

  async add(c: Contribution) {
    await this.db.run(
      `INSERT INTO contributions (who, day, site, mode, tasks, milli, busy_ms, visits, fleet) VALUES (?, date('now'), ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (who, day, site, mode) DO UPDATE SET tasks = tasks + excluded.tasks, milli = milli + excluded.milli,
         busy_ms = busy_ms + excluded.busy_ms, visits = visits + excluded.visits, fleet = MAX(fleet, excluded.fleet)`,
      c.who, c.site, c.mode, c.tasks, c.milli, c.busyMs, c.visits, c.fleet ? 1 : 0);
  }

  /** Counts an enrolled device's work under its fleet hash (fleet_devices.contributor), which is not the hash above. */
  async addDevice(c: { contributor: string; tasks: number; milli: number; busyMs: number }) {
    await this.db.run(
      `INSERT INTO fleet_work (contributor, day, tasks, milli, busy_ms) VALUES (?, date('now'), ?, ?, ?)
       ON CONFLICT (contributor, day) DO UPDATE SET tasks = tasks + excluded.tasks, milli = milli + excluded.milli, busy_ms = busy_ms + excluded.busy_ms`,
      c.contributor, c.tasks, c.milli, c.busyMs);
  }

  /** Totals for a set of contributor hashes. */
  async impact(whos: string[]): Promise<Impact> {
    const marks = whos.map(() => '?').join(',');
    const rows = whos.length ? await this.db.all<{ day: string; site: string; mode: string; tasks: number; milli: number; busy_ms: number; visits: number }>(
      `SELECT day, site, mode, SUM(tasks) AS tasks, SUM(milli) AS milli, SUM(busy_ms) AS busy_ms, SUM(visits) AS visits
       FROM contributions WHERE who IN (${marks}) GROUP BY day, site, mode ORDER BY day`, ...whos) : [];
    const out: Impact = { tasks: 0, credits: 0, busySeconds: 0, visits: 0, days: 0, since: rows[0]?.day ?? null, byMode: {}, sites: [], daily: [] };
    const sites = new Map<string, number>(), daily = new Map<string, { tasks: number; credits: number }>();
    // Work for the open-data causes that ran until 18 Dec 2026 is left out: causes were removed.
    for (const r of rows.filter(r => r.mode !== 'cause')) {
      out.tasks += r.tasks; out.credits += r.milli; out.busySeconds += r.busy_ms / 1000; out.visits += r.visits;
      const m = (out.byMode[r.mode] ??= { tasks: 0, credits: 0 });
      m.tasks += r.tasks; m.credits += r.milli;
      if (r.mode !== 'platform' && r.site !== PLATFORM_SITE) sites.set(r.site, (sites.get(r.site) ?? 0) + r.tasks);
      const d = daily.get(r.day) ?? { tasks: 0, credits: 0 };
      d.tasks += r.tasks; d.credits += r.milli; daily.set(r.day, d);
    }
    out.days = daily.size;
    out.busySeconds = Math.round(out.busySeconds);
    const ids = [...sites.keys()];
    const domains = new Map<string, string>(ids.length
      ? (await this.db.all<{ id: string; domain: string }>(`SELECT id, domain FROM sites WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids)).map(r => [r.id, r.domain])
      : []);
    domains.set('demo', 'demo.pagewatt.com');
    out.sites = ids.map(site => ({ site, domain: domains.get(site) ?? site, tasks: sites.get(site)! })).sort((a, b) => b.tasks - a.tasks);
    out.daily = [...daily].map(([day, d]) => ({ day, ...d })).slice(-30);
    return out;
  }

  async profileOf(whos: string[]): Promise<string | null> {
    const r = await this.db.first<{ profile: string }>(`SELECT profile FROM impact_keys WHERE who IN (${whos.map(() => '?').join(',')}) LIMIT 1`, ...whos);
    return r?.profile ?? null;
  }

  /** Makes a public page for these keys (adding them to an existing one if any is already public). */
  async share(whos: string[]): Promise<string> {
    let id = await this.profileOf(whos);
    if (!id) { id = randomToken(9); await this.db.run('INSERT INTO impact_profiles (id, created) VALUES (?, ?)', id, Date.now()); }
    for (const who of whos) await this.db.run('INSERT INTO impact_keys (who, profile) VALUES (?, ?) ON CONFLICT (who) DO UPDATE SET profile = excluded.profile', who, id);
    return id;
  }

  /** Removes the public page (anyone holding one of its keys can). */
  async unshare(whos: string[]) {
    const id = await this.profileOf(whos);
    if (!id) return;
    await this.db.run('DELETE FROM impact_keys WHERE profile = ?', id);
    await this.db.run('DELETE FROM impact_profiles WHERE id = ?', id);
  }

  /**
   * Forgets contributors (DELETE /v1/contributors/:key, authenticated by holding the key): removes their
   * per-day stats and any public page. Sites keep the credits already earned (they are the site's, not the key's).
   */
  async forget(whos: string[]) {
    const marks = whos.map(() => '?').join(',');
    await this.unshare(whos);
    await this.db.run(`DELETE FROM impact_keys WHERE who IN (${marks})`, ...whos);
    await this.db.run(`DELETE FROM contributions WHERE who IN (${marks})`, ...whos);
  }

  async publicWhos(id: string): Promise<string[]> {
    return (await this.db.all<{ who: string }>('SELECT who FROM impact_keys WHERE profile = ?', id)).map(r => r.who);
  }
}
