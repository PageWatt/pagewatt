import { describe, expect, it } from 'vitest';
import { AdminLists } from '../src/admin-lists.ts';
import { dayOf } from '../src/admin-db.ts';
import { sha256 } from '../src/db.ts';
import { Contributors, whoOf } from '../src/impact.ts';
import { memoryDb } from './helpers.ts';

const NOW = Date.now(), DAY = 864e5;
async function world() {
  const db = memoryDb();
  for (const [id, email, created] of [['me', 'operator@example.org', NOW - 40 * DAY], ['ada', 'ada@example.org', NOW - 2 * DAY]] as const) {
    await db.run('INSERT INTO owners (id, email, created) VALUES (?, ?, ?)', id, email, created);
    await db.run('INSERT INTO orgs (id, name, personal, created) VALUES (?, ?, 1, ?)', id, email, created);
    await db.run(`INSERT INTO members (org, owner, role, created) VALUES (?, ?, 'owner', ?)`, id, id, created);
  }
  await db.run(`INSERT INTO sessions (hash, owner, expires, last_seen) VALUES ('s', 'ada', ?, ?)`, NOW + DAY, NOW - 1000);
  for (const [id, org] of [['mine-org', 'me'], ['ada-org', 'ada']] as const)
    await db.run('INSERT INTO sites (id, owner, org, domain, verify_token, verified, created) VALUES (?, ?, ?, ?, ?, 1, ?)', id, org, org, id.replace('-', '.'), 't', NOW - DAY);
  await db.run(`INSERT INTO fleet_settings (org, site, updated) VALUES ('ada', 'fleet-0123456789abcdef', ?)`, NOW);
  const key = 'ada-desktop-key-0001';
  await db.run(`INSERT INTO fleet_devices (id, org, owner, label, public_key, contributor, created, kind, seen) VALUES ('d1', 'ada', 'ada', 'Desk', '{}', ?, ?, 'desktop', ?)`, await sha256(key), NOW - DAY, NOW);
  const c = new Contributors(db);
  // The desktop worker sells idle time to another site; a reader works for ada's site.
  await c.add({ who: await whoOf(key), site: 'mine-org', mode: 'market', tasks: 5, milli: 5000, busyMs: 4000, visits: 0, fleet: true });
  await c.addDevice({ contributor: await sha256(key), tasks: 5, milli: 5000, busyMs: 4000 });
  await c.addDevice({ contributor: await sha256(key), tasks: 1, milli: 1000, busyMs: 500 });
  await c.add({ who: await whoOf('a-reader-key-000001'), site: 'ada-org', mode: 'own', tasks: 3, milli: 3000, busyMs: 2000, visits: 1 });
  const cap = (site: string, kind: string, tasks: number, ago = 0) => db.run('INSERT INTO capacity (site, day, kind, milli, tasks) VALUES (?, ?, ?, ?, ?)', site, dayOf(NOW - ago * DAY), kind, tasks * 1000, tasks);
  await cap('ada-org', 'own', 3); await cap('ada-org', 'own', 2, 40); await cap('fleet-0123456789abcdef', 'sold', 5); await cap('mine-org', 'market', 5); await cap('demo', 'own', 9);
  return { db, lists: new AdminLists(db, ['me']) };
}

describe('admin lists', () => {
  it('lists users with what they enrolled and marks the operator\'s own account', async () => {
    const { rows } = await (await world()).lists.list('users', 30) as any;
    expect(rows.map((r: any) => [r.email, r.own])).toEqual([['ada@example.org', false], ['operator@example.org', true]]);
    expect(rows[0]).toMatchObject({ sites: 1, devices: 1, tasks: 6, seconds: 6, seen: NOW - 1000, state: 'active' });
  });

  it('adds up an organization\'s websites and private fleet', async () => {
    const rows = await (await world()).lists.orgs(30);
    expect(rows.find(r => r.id === 'ada')).toMatchObject({ members: 1, sites: 1, devices: 1, given: { tasks: 8 }, received: { tasks: 3 }, own: false });
  });

  it('lists enrolled devices and anonymous browsers, each once, without linking the two hashes', async () => {
    const { lists } = await world();
    const rows = await lists.devices(30);
    expect(rows.map(r => [r.type, r.tasks, r.owner])).toEqual([['Desktop worker', 6, 'ada@example.org'], ['Visitor browser', 3, null]]);
    expect(JSON.stringify(rows)).not.toContain(await whoOf('ada-desktop-key-0001'));
  });

  it('lists sites with their work, including unregistered demo sites', async () => {
    const rows = await (await world()).lists.sites(30);
    expect(rows.find(r => r.id === 'ada-org')).toMatchObject({ domain: 'ada.org', owner: 'ada@example.org', own: false, given: { tasks: 3 }, last: dayOf(NOW) });
    expect(rows.find(r => r.id === 'demo')).toMatchObject({ own: true, state: 'not registered' });
    expect(rows.some(r => r.id.startsWith('fleet-'))).toBe(false);
  });

  it('growth counts outside activity apart from the operator\'s, against the period before', async () => {
    const g = await (await world()).lists.growth(30);
    expect(g).toMatchObject({
      users: { total: 1, added: 1, addedBefore: 0 }, sites: { total: 1, added: 1 }, devices: { total: 1 }, visitors: { now: 1, before: 0 },
      activeSites: { now: 1, before: 1 }, work: { outside: { tasks: 8 }, outsideBefore: { tasks: 2 }, own: { tasks: 9 } }
    });
    expect(g.perDay).toHaveLength(30);
    expect(g.perDay.at(-1)).toMatchObject({ visitors: 1, newVisitors: 1, outsideSeconds: 8, ownSeconds: 9 });
  });
});
