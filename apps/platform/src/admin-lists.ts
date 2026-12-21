// Admin console: who uses PageWatt (users, organizations, devices, sites) and how it grows.
//   GET /v1/admin/lists/(users|orgs|devices|sites)?days=30   rows with activity in the period
//   GET /v1/admin/growth?days=30                             new and active per day, against the period before
//
// Every row says whether it is the operator's own (`own`): accounts in PROTECTED_ACCOUNTS, the organizations
// they own, and the demo sites. Anonymous browsers cannot be told apart that way: nothing ties them to a person,
// and an enrolled device's account is deliberately not linked to its contributor hash.

import { PLATFORM_SITE } from '@pagewatt/spec';
import { addDays, dayOf } from './admin-db.ts';
import type { Db } from './db.ts';

export const LISTS = ['users', 'orgs', 'devices', 'sites'] as const;
export type ListName = (typeof LISTS)[number];
const LIMIT = 5000;
/** Work done by a site's visitors or devices, and work done for its jobs (kinds of the capacity table). */
const GIVEN = new Set(['own', 'earned', 'platform', 'sold']);
const RECEIVED = new Set(['own', 'bought', 'market']);
/** Sites run by PageWatt without an account. */
const isHouseSite = (id: string) => id === PLATFORM_SITE || id === 'demo' || id === 'buyer-test' || id.endsWith('-pagewatt-com');

export interface Work { tasks: number; seconds: number }
const none = (): Work => ({ tasks: 0, seconds: 0 });
const add = (w: Work, tasks: number, milli: number) => { w.tasks += tasks; w.seconds += milli / 1000; };
const startOf = (day: string) => Date.parse(`${day}T00:00:00Z`);

export class AdminLists {
  private ownUsers: Set<string>;
  constructor(private db: Db, ownUsers: Iterable<string>, private now: () => number = () => Date.now()) { this.ownUsers = new Set(ownUsers); }

  private since(days: number) { return addDays(dayOf(this.now()), -(days - 1)); }

  private async ownOrgs(): Promise<Set<string>> {
    const ids = [...this.ownUsers];
    if (!ids.length) return new Set();
    return new Set((await this.db.all<{ org: string }>(`SELECT DISTINCT org FROM members WHERE role = 'owner' AND owner IN (${ids.map(() => '?').join(',')})`, ...ids)).map(r => r.org));
  }

  /** The organization behind each queue id: websites, private fleets and buyers. */
  private async orgOfSite(): Promise<Map<string, string>> {
    const rows = await this.db.all<{ site: string; org: string | null }>(
      'SELECT id AS site, org FROM sites UNION ALL SELECT site, org FROM fleet_settings UNION ALL SELECT site, owner AS org FROM buyers');
    return new Map(rows.filter(r => r.org).map(r => [r.site, r.org!]));
  }

  async list(name: ListName, days: number) {
    const rows = await this[name](days);
    return { at: this.now(), days, rows, truncated: rows.length >= LIMIT };
  }

  private async deviceWork(days: number) {
    return new Map((await this.db.all<{ contributor: string; tasks: number; milli: number; busy: number }>(
      'SELECT contributor, SUM(tasks) AS tasks, SUM(milli) AS milli, SUM(busy_ms) AS busy FROM fleet_work WHERE day >= ? GROUP BY contributor', this.since(days))).map(r => [r.contributor, r]));
  }

  async users(days: number) {
    const [users, memberships, sites, devices, work] = await Promise.all([
      this.db.all<{ id: string; email: string; name: string | null; created: number; totp_enabled: number | null; deleted_at: number | null; seen: number | null }>(
        `SELECT o.id, o.email, o.name, o.created, o.totp_enabled, o.deleted_at, (SELECT MAX(last_seen) FROM sessions s WHERE s.owner = o.id) AS seen
         FROM owners o ORDER BY o.created DESC LIMIT ${LIMIT}`),
      this.db.all<{ owner: string; org: string; name: string; personal: number; role: string }>('SELECT m.owner, m.org, g.name, g.personal, m.role FROM members m JOIN orgs g ON g.id = m.org'),
      this.db.all<{ owner: string; n: number }>('SELECT owner, COUNT(*) AS n FROM sites GROUP BY owner'),
      this.db.all<{ owner: string; contributor: string }>('SELECT owner, contributor FROM fleet_devices WHERE revoked IS NULL'),
      this.deviceWork(days)
    ]);
    const siteCount = new Map(sites.map(s => [s.owner, s.n]));
    return users.map(u => {
      const mine = devices.filter(d => d.owner === u.id), w = none();
      for (const d of mine) { const x = work.get(d.contributor); if (x) add(w, x.tasks, x.milli); }
      return {
        id: u.id, email: u.email, name: u.name, created: u.created, seen: u.seen, own: this.ownUsers.has(u.id),
        orgs: memberships.filter(m => m.owner === u.id && !m.personal).map(m => `${m.name} (${m.role})`),
        sites: siteCount.get(u.id) ?? 0, devices: mine.length, twoFactor: !!u.totp_enabled, state: u.deleted_at ? 'closing' : 'active', ...w
      };
    });
  }

  async orgs(days: number) {
    const [orgs, members, bySite, orgOf, own, sites, devices] = await Promise.all([
      this.db.all<{ id: string; name: string; personal: number; created: number; deleted_at: number | null }>(`SELECT id, name, personal, created, deleted_at FROM orgs ORDER BY created DESC LIMIT ${LIMIT}`),
      this.db.all<{ org: string; email: string; role: string }>('SELECT m.org, o.email, m.role FROM members m JOIN owners o ON o.id = m.owner ORDER BY m.created'),
      this.siteWork(days), this.orgOfSite(), this.ownOrgs(),
      this.db.all<{ org: string; n: number }>('SELECT org, COUNT(*) AS n FROM sites GROUP BY org'),
      this.db.all<{ org: string; n: number }>('SELECT org, COUNT(*) AS n FROM fleet_devices WHERE revoked IS NULL GROUP BY org')
    ]);
    const work = new Map<string, { given: Work; received: Work; last: string | null }>();
    for (const [site, s] of bySite) {
      const org = orgOf.get(site); if (!org) continue;
      const w = work.get(org) ?? { given: none(), received: none(), last: null };
      add(w.given, s.given.tasks, s.given.seconds * 1000); add(w.received, s.received.tasks, s.received.seconds * 1000);
      if (!w.last || s.last > w.last) w.last = s.last;
      work.set(org, w);
    }
    return orgs.map(o => {
      const people = members.filter(m => m.org === o.id), w = work.get(o.id);
      return {
        id: o.id, name: o.name, personal: !!o.personal, created: o.created, own: own.has(o.id), owner: people.find(m => m.role === 'owner')?.email ?? null,
        members: people.length, sites: sites.find(s => s.org === o.id)?.n ?? 0, devices: devices.find(d => d.org === o.id)?.n ?? 0,
        given: w?.given ?? none(), received: w?.received ?? none(), last: w?.last ?? null, state: o.deleted_at ? 'closing' : 'active'
      };
    });
  }

  /** Work per queue id in the period, and the last day with any. */
  private async siteWork(days: number) {
    const out = new Map<string, { given: Work; received: Work; last: string }>();
    for (const r of await this.db.all<{ site: string; kind: string; tasks: number; milli: number; last: string }>(
      'SELECT site, kind, SUM(tasks) AS tasks, SUM(milli) AS milli, MAX(day) AS last FROM capacity WHERE day >= ? GROUP BY site, kind', this.since(days))) {
      const s = out.get(r.site) ?? { given: none(), received: none(), last: r.last };
      if (GIVEN.has(r.kind)) add(s.given, r.tasks, r.milli);
      if (RECEIVED.has(r.kind)) add(s.received, r.tasks, r.milli);
      if (r.last > s.last) s.last = r.last;
      out.set(r.site, s);
    }
    return out;
  }

  async sites(days: number) {
    const [sites, work, own, stopped] = await Promise.all([
      this.db.all<{ id: string; domain: string; verified: number; created: number; idle: string; org: string | null; org_name: string | null; email: string | null; last: string | null }>(
        `SELECT s.id, s.domain, s.verified, s.created, s.idle, s.org, CASE WHEN g.personal THEN 'Personal' ELSE g.name END AS org_name, o.email, (SELECT MAX(day) FROM capacity c WHERE c.site = s.id) AS last
         FROM sites s LEFT JOIN orgs g ON g.id = s.org LEFT JOIN owners o ON o.id = s.owner ORDER BY s.created DESC LIMIT ${LIMIT}`),
      this.siteWork(days), this.ownOrgs(),
      this.db.all<{ site: string }>('SELECT site FROM stopped_sites')
    ]);
    const off = new Set(stopped.map(s => s.site)), known = new Set(sites.map(s => s.id));
    const out = sites.map(s => ({
      id: s.id, domain: s.domain, org: s.org_name, owner: s.email, created: s.created as number | null, idle: s.idle as string | null, last: s.last,
      own: isHouseSite(s.id) || (!!s.org && own.has(s.org)), state: off.has(s.id) ? 'stopped' : s.verified ? 'verified' : 'unverified',
      given: work.get(s.id)?.given ?? none(), received: work.get(s.id)?.received ?? none()
    }));
    // Queues with work and no registered website: the demo sites. Private fleets and buyers are not websites.
    const orgOf = await this.orgOfSite();
    for (const [id, w] of work) if (!known.has(id) && !orgOf.has(id) && !/^(fleet|buyer)-/.test(id) && id !== PLATFORM_SITE)
      out.push({ id, domain: id, org: null, owner: null, created: null, idle: null, last: w.last, own: isHouseSite(id), state: off.has(id) ? 'stopped' : 'not registered', given: w.given, received: w.received });
    return out;
  }

  /** Enrolled devices (with their owner), then the anonymous browsers that did work in the period (key hash only). */
  async devices(days: number) {
    const [devices, work, own, visitors] = await Promise.all([
      this.db.all<{ id: string; label: string; kind: string; paired: number; created: number; seen: number | null; revoked: number | null; contributor: string; owner: string; org: string; org_name: string; email: string; last: string | null }>(
        `SELECT d.id, d.label, d.kind, d.secret IS NOT NULL AS paired, d.created, d.seen, d.revoked, d.contributor, d.owner, d.org, CASE WHEN g.personal THEN 'Personal' ELSE g.name END AS org_name, o.email,
           (SELECT MAX(day) FROM fleet_work w WHERE w.contributor = d.contributor) AS last
         FROM fleet_devices d JOIN orgs g ON g.id = d.org JOIN owners o ON o.id = d.owner ORDER BY d.created DESC LIMIT ${LIMIT}`),
      this.deviceWork(days), this.ownOrgs(),
      this.db.all<{ who: string; tasks: number; milli: number; busy: number; visits: number; sites: number; last: string; first: string }>(
        `SELECT c.who, SUM(c.tasks) AS tasks, SUM(c.milli) AS milli, SUM(c.busy_ms) AS busy, SUM(c.visits) AS visits, COUNT(DISTINCT c.site) AS sites, MAX(c.day) AS last,
           (SELECT MIN(day) FROM contributions f WHERE f.who = c.who) AS first
         FROM contributions c WHERE c.day >= ? AND c.mode != 'cause' GROUP BY c.who HAVING MAX(c.fleet) = 0 ORDER BY last DESC LIMIT ${LIMIT}`, this.since(days))
    ]);
    return [
      ...devices.map(d => {
        const w = work.get(d.contributor);
        return {
          id: d.id, name: d.label, type: d.kind === 'desktop' ? 'Desktop worker' : d.paired ? 'Overnight app' : 'Enrolled browser', org: d.org_name as string | null, owner: d.email as string | null,
          own: this.ownUsers.has(d.owner) || own.has(d.org), created: d.created, last: Math.max(d.seen ?? 0, d.last ? startOf(d.last) : 0) || null,
          state: d.revoked ? 'removed' : 'enrolled', tasks: w?.tasks ?? 0, seconds: (w?.milli ?? 0) / 1000, busySeconds: (w?.busy ?? 0) / 1000, sites: null as number | null, visits: null as number | null
        };
      }),
      ...visitors.map(v => ({
        id: v.who, name: `Visitor ${v.who.slice(0, 8)}`, type: 'Visitor browser', org: null, owner: null, own: false, created: startOf(v.first), last: startOf(v.last),
        state: 'anonymous', tasks: v.tasks, seconds: v.milli / 1000, busySeconds: v.busy / 1000, sites: v.sites, visits: v.visits
      }))
    ];
  }

  /** New and active per day over the period, and the same totals for the period just before it. */
  async growth(days: number) {
    const today = dayOf(this.now()), since = this.since(days), before = addDays(since, -days);
    const [own, orgOf, users, orgs, sites, devices, visitors, capacity] = await Promise.all([
      this.ownOrgs(), this.orgOfSite(),
      this.db.all<{ id: string; created: number }>('SELECT id, created FROM owners WHERE deleted_at IS NULL'),
      this.db.all<{ id: string; created: number }>('SELECT id, created FROM orgs WHERE personal = 0 AND deleted_at IS NULL'),
      this.db.all<{ id: string; org: string | null; created: number }>('SELECT id, org, created FROM sites WHERE verified = 1'),
      this.db.all<{ owner: string; org: string; created: number }>('SELECT owner, org, created FROM fleet_devices WHERE revoked IS NULL'),
      this.db.all<{ who: string; day: string; first: string }>(
        `SELECT c.who, c.day, (SELECT MIN(day) FROM contributions f WHERE f.who = c.who) AS first FROM contributions c
         WHERE c.day >= ? AND c.mode != 'cause' GROUP BY c.who, c.day HAVING MAX(c.fleet) = 0`, before),
      this.db.all<{ day: string; site: string; tasks: number; milli: number }>(
        `SELECT day, site, SUM(tasks) AS tasks, SUM(milli) AS milli FROM capacity WHERE day >= ? AND kind IN ('own', 'earned', 'platform', 'sold') GROUP BY day, site`, before)
    ]);
    const ownSite = (id: string) => isHouseSite(id) || own.has(orgOf.get(id) ?? '');
    const from = startOf(since), prev = startOf(before);
    const count = (xs: Array<{ created: number }>) => ({ total: xs.length, added: xs.filter(x => x.created >= from).length, addedBefore: xs.filter(x => x.created >= prev && x.created < from).length });
    const out = {
      users: users.filter(u => !this.ownUsers.has(u.id)), orgs: orgs.filter(o => !own.has(o.id)),
      sites: sites.filter(s => !ownSite(s.id)), devices: devices.filter(d => !this.ownUsers.has(d.owner) && !own.has(d.org))
    };
    const work = { outside: none(), outsideBefore: none(), own: none() }, active = new Set<string>(), activeBefore = new Set<string>();
    const perDay = new Map(Array.from({ length: days }, (_, i) => [addDays(since, i), { day: addDays(since, i), users: 0, orgs: 0, sites: 0, devices: 0, visitors: 0, newVisitors: 0, activeSites: 0, outsideSeconds: 0, ownSeconds: 0 }]));
    for (const c of capacity) {
      const mine = ownSite(c.site), d = perDay.get(c.day);
      if (d) d[mine ? 'ownSeconds' : 'outsideSeconds'] += c.milli / 1000;
      if (mine) { if (d) add(work.own, c.tasks, c.milli); continue; }
      add(d ? work.outside : work.outsideBefore, c.tasks, c.milli);
      if (/^(fleet|buyer)-/.test(c.site)) continue; // a private fleet is not a website
      (d ? active : activeBefore).add(c.site);
      if (d) d.activeSites++;
    }
    const seen = new Set<string>(), seenBefore = new Set<string>();
    for (const v of visitors) {
      const d = perDay.get(v.day);
      (d ? seen : seenBefore).add(v.who);
      if (d) { d.visitors++; if (v.first === v.day) d.newVisitors++; }
    }
    for (const k of ['users', 'orgs', 'sites', 'devices'] as const) for (const x of out[k]) { const d = perDay.get(dayOf(x.created)); if (d) d[k]++; }
    return {
      at: this.now(), today, since, days,
      users: count(out.users), orgs: count(out.orgs), sites: count(out.sites), devices: count(out.devices),
      activeSites: { now: active.size, before: activeBefore.size }, visitors: { now: seen.size, before: seenBefore.size }, work,
      perDay: [...perDay.values()]
    };
  }
}
