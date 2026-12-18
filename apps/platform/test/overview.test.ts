import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));
import worker from '../src/index.ts';
import { clearOverviewCache, overview, type OverviewSources } from '../src/overview.ts';
import { isPlatformAdmin } from '../src/protected.ts';
import { Owners } from '../src/owners.ts';
import { memoryD1, memoryDb, sqlite } from './helpers.ts';

/** Durable Object namespaces that answer every call with null (these tests never reach a queue's data). */
const stubNamespace = () => ({
  idFromName: () => 'id',
  get: () => new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : async () => (k === 'webhook' ? { url: null } : null)) })
});

function platform(vars: Record<string, string> = {}) {
  const raw = sqlite();
  const env = { DB: memoryD1(raw), SITES: stubNamespace(), MARKET: stubNamespace(), DIRECTORY: stubNamespace(), DASHBOARD_ORIGIN: 'https://dash.test', DEV_MODE: '1', ...vars } as any;
  const db = memoryDb(raw), owners = new Owners(db);
  const login = async (email: string) => owners.createSession((await owners.ownerFor(email)).id);
  const call = async (token: string, method: string, path: string, body?: unknown) => {
    const r = await worker.fetch(new Request(`https://api.test${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { cookie: `__Host-pw_session=${token}`, 'x-pagewatt': 'dashboard' }
    }), env);
    return { status: r.status, data: await r.json() as any };
  };
  return { raw, env, db, owners, login, call };
}

const today = new Date().toISOString().slice(0, 10);

beforeEach(() => clearOverviewCache());

describe('GET /v1/me/overview', () => {
  it('shows only the current organization: org A never sees org B', async () => {
    const p = platform();
    const ada = await p.login('ada@example.org'), bob = await p.login('bob@example.org');
    const acme = (await p.call(ada, 'POST', '/v1/me/orgs', { name: 'Acme Press' })).data.id;
    const globex = (await p.call(bob, 'POST', '/v1/me/orgs', { name: 'Globex' })).data.id;
    const a = (await p.call(ada, 'POST', '/v1/me/sites', { domain: 'acme.example' })).data;
    const b = (await p.call(bob, 'POST', '/v1/me/sites', { domain: 'globex.example' })).data;
    for (const s of [a, b]) await p.owners.markVerified((await p.owners.site(s.id))!);

    // Work, credits, market money and events on both organizations.
    p.raw.exec(`INSERT INTO capacity (site, day, kind, milli, tasks) VALUES
      ('${a.id}', '${today}', 'own', 7200000, 40), ('${a.id}', '${today}', 'earned', 3600000, 10),
      ('${b.id}', '${today}', 'own', 99000000, 9000), ('${b.id}', '${today}', 'sold', 50000000, 500)`);
    p.raw.exec(`INSERT INTO ledger (txn, at, account, amount, kind) VALUES ('t1', 1, 'site:${a.id}', 5000, 'welcome'), ('t2', 1, 'site:${b.id}', 777000, 'welcome')`);
    const hour = Math.floor(Date.now() / 3600_000) * 3600;
    p.raw.exec(`INSERT INTO usage (hour, bid, seller, payer, payee, work, amount, fee) VALUES
      (${hour}, 'bid1', '${b.id}', '${acme}', '${globex}', 3600000, 2000000000, 2000000)`);
    p.raw.exec(`INSERT INTO charges (id, payer, cents, state, created) VALUES ('ch_b', '${globex}', 9999, 'failed', ${Date.now()})`);
    p.raw.exec(`INSERT INTO audit (org, at, action, target, detail) VALUES ('${acme}', ${Date.now()}, 'job.done', 'search-index', 'j1'),
      ('${globex}', ${Date.now()}, 'webhook.fail', 'secret-job', 'HTTP 500')`);

    const oa = (await p.call(ada, 'GET', '/v1/me/overview')).data;
    expect(oa.scope).toMatchObject({ org: acme, label: 'Organization: Acme Press', personal: false });
    expect(oa.sites).toEqual({ total: 1, verified: 1 });
    expect(oa.work.today).toEqual({ tasks: 40, referenceHours: 2 });
    expect(oa.work.readers.todayReferenceHours).toBe(3);
    expect(oa.work.perDay).toHaveLength(14);
    expect(oa.credits).toMatchObject({ balance: 5, earnedWeek: 3600 });
    expect(oa.market).toMatchObject({ soldReferenceHours: 0, spendUsd: 2, earningsUsd: 0 });
    expect(oa.alerts).toMatchObject({ webhookFailures: 0, failedCharges: 0 });
    expect(oa.events.map((e: any) => e.title)).toEqual(['Job finished: search-index']);
    expect(oa.members).toEqual([{ email: 'ada@example.org', role: 'owner', sitesAdded: 1, devices: 0, devicesOnline: 0, fleetTasks24h: 0 }]);
    const text = JSON.stringify(oa);
    for (const leak of [b.id, 'globex', 'Globex', 'secret-job', 'ch_b', 'bob@example.org', '9000', '"balance":777']) expect(text).not.toContain(leak);

    const ob = (await p.call(bob, 'GET', '/v1/me/overview')).data;
    expect(ob.scope.org).toBe(globex);
    expect(ob.work.today.tasks).toBe(9000);
    expect(ob.market).toMatchObject({ earningsUsd: 1.998, spendUsd: 0 });
    expect(ob.alerts).toMatchObject({ webhookFailures: 1, failedCharges: 1 });
    expect(JSON.stringify(ob)).not.toContain(a.id);

    // Switching to the personal organization: "Your account", none of Acme's numbers.
    const personal = (await p.owners.ownerFor('ada@example.org')).id;
    expect((await p.call(ada, 'POST', `/v1/me/orgs/${personal}/switch`)).status).toBe(200);
    const mine = (await p.call(ada, 'GET', '/v1/me/overview')).data;
    expect(mine.scope).toMatchObject({ org: personal, label: 'Your account', personal: true });
    expect(mine.work.today.tasks).toBe(0);
    expect(mine.events).toEqual([]);
    expect(mine.members).toBeNull();
  });

  it('follows roles: viewers see totals only, no money and no member table', async () => {
    const p = platform();
    const ada = await p.login('ada@example.org'), vic = await p.login('vic@example.org');
    await p.call(ada, 'POST', '/v1/me/orgs', { name: 'Acme Press' });
    const inv = await p.call(ada, 'POST', '/v1/me/org/invites', { email: 'vic@example.org', role: 'viewer' });
    await p.call(vic, 'POST', '/v1/me/invites/accept', { token: new URL(inv.data.link).hash.replace('#token=', '') });
    const site = (await p.call(ada, 'POST', '/v1/me/sites', { domain: 'acme.example' })).data;
    await p.owners.markVerified((await p.owners.site(site.id))!);
    p.raw.exec(`INSERT INTO capacity (site, day, kind, milli, tasks) VALUES ('${site.id}', '${today}', 'own', 3600000, 12)`);

    const v = (await p.call(vic, 'GET', '/v1/me/overview')).data;
    expect(v.scope).toMatchObject({ role: 'viewer', label: 'Organization: Acme Press' });
    expect(v.work.today.tasks).toBe(12);
    expect(v.market.spendUsd).toBeUndefined();
    expect(v.alerts.failedCharges).toBeUndefined();
    expect(v.members).toBeNull();
    expect(v.permissions).toEqual({ money: false, members: false });

    const o = (await p.call(ada, 'GET', '/v1/me/overview')).data;
    expect(o.members.map((m: any) => [m.email, m.role])).toEqual([['ada@example.org', 'owner'], ['vic@example.org', 'viewer']]);
    expect((await p.call('nobody', 'GET', '/v1/me/overview')).status).toBe(401);
  });

  it('asks only its own sites\' queues, and lists running jobs with progress; cached for 60 s', async () => {
    const raw = sqlite(), db = memoryDb(raw), owners = new Owners(db);
    const ada = await owners.ownerFor('ada@example.org'), bob = await owners.ownerFor('bob@example.org');
    const sa = await owners.addSite(ada.id, 'acme.example', ada.id), sb = await owners.addSite(bob.id, 'globex.example', bob.id);
    if ('error' in sa || 'error' in sb) throw new Error('site');
    await owners.markVerified(sa); await owners.markVerified(sb);
    const asked: string[] = [];
    const src: OverviewSources = {
      jobs: async site => { asked.push(site); return { running: [{ id: 'j1', name: 'search-index', state: 'active', tasks: 10, done: 4, created: 2, kind: 'search' }], finished: [{ id: 'j0', name: 'transcripts', state: 'done', created: 1, kind: 'transcript' }] }; },
      fleet: async () => null
    };
    const me = await owners.sessionOwner(await owners.createSession(ada.id));
    const o = await overview(me!, db, owners, src, 1_000_000);
    expect(asked).toEqual([sa.id]);
    expect(o.jobs.running).toEqual([{ site: sa.id, domain: 'acme.example', id: 'j1', name: 'search-index', kind: 'search', state: 'active', tasks: 10, done: 4, created: 2 }]);
    expect(o.jobs.search).toMatchObject({ running: 1, finished: 0 });
    expect(o.jobs.transcript).toMatchObject({ running: 0, finished: 1 });
    expect(o.cached).toBe(false);
    expect((await overview(me!, db, owners, src, 1_030_000)).cached).toBe(true);
    expect(asked).toHaveLength(1);
    expect((await overview(me!, db, owners, src, 1_061_000)).cached).toBe(false);
  });
});

describe('platform admin flag', () => {
  it('is true only for ids in PLATFORM_ADMINS, else PROTECTED_ACCOUNTS', async () => {
    expect(isPlatformAdmin({ PLATFORM_ADMINS: 'a, b' }, 'b')).toBe(true);
    expect(isPlatformAdmin({ PLATFORM_ADMINS: 'a', PROTECTED_ACCOUNTS: 'c' }, 'c')).toBe(false);
    expect(isPlatformAdmin({ PROTECTED_ACCOUNTS: 'c' }, 'c')).toBe(true);
    expect(isPlatformAdmin({}, 'c')).toBe(false);
    expect(isPlatformAdmin({ PLATFORM_ADMINS: '' }, '')).toBe(false);

    const p = platform();
    const boss = await p.owners.ownerFor('ada@example.org');
    p.env.PLATFORM_ADMINS = boss.id;
    const t = await p.owners.createSession(boss.id), other = await p.login('eve@example.org');
    expect((await p.call(t, 'GET', '/v1/me')).data.platformAdmin).toBe(true);
    expect((await p.call(other, 'GET', '/v1/me')).data.platformAdmin).toBe(false);
  });
});
