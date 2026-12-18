import { describe, expect, it, vi } from 'vitest';
vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));
import worker from '../src/index.ts';
import { sha256 } from '../src/db.ts';
import { can, type Principal } from '../src/iam.ts';
import { Money } from '../src/money.ts';
import { auditCsv, Orgs } from '../src/orgs.ts';
import { Owners } from '../src/owners.ts';
import { memoryD1, memoryDb, migrate, MIGRATIONS, sqlite } from './helpers.ts';

/** Durable Object namespaces that answer every call with null (these tests never reach a queue's data). */
const stubNamespace = () => ({
  idFromName: () => 'id',
  get: () => new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : async () => (k === 'webhook' ? { url: null } : null)) })
});

function platform() {
  const raw = sqlite();
  const env = { DB: memoryD1(raw), SITES: stubNamespace(), MARKET: stubNamespace(), DIRECTORY: stubNamespace(), DASHBOARD_ORIGIN: 'https://dash.test', DEV_MODE: '1' } as any;
  const db = memoryDb(raw), owners = new Owners(db);
  const login = async (email: string) => owners.createSession((await owners.ownerFor(email)).id);
  const call = async (token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await worker.fetch(new Request(`https://api.test${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { cookie: `__Host-pw_session=${token}`, 'x-pagewatt': 'dashboard', 'cf-ipcountry': 'FR', ...headers }
    }), env);
    const text = await r.text();
    let data: any = text;
    try { data = JSON.parse(text); } catch { /* CSV */ }
    return { status: r.status, data, headers: r.headers };
  };
  return { raw, env, db, owners, login, call };
}

describe('migration 0007', () => {
  it('gives every existing account a personal organization with the same id, and backfills sites, keys, sessions and billing', async () => {
    const raw = sqlite(MIGRATIONS.filter(m => m < '0007_orgs.sql'));
    const token = 'session-token-of-ada';
    raw.exec(`INSERT INTO owners (id, email, created, stripe_customer, stripe_payment_method, card, stripe_account, payouts_enabled)
      VALUES ('ada', 'ada@example.org', 1, 'cus_a', 'pm_a', 'visa •••• 4242', 'acct_a', 1), ('bob', 'bob@example.org', 2, NULL, NULL, NULL, NULL, 0)`);
    raw.exec(`INSERT INTO sites (id, owner, domain, verify_token, verified, created) VALUES ('tales', 'ada', 'tales.example', 't', 1, 3), ('blog', 'bob', 'blog.example', 'u', 0, 4)`);
    raw.exec(`INSERT INTO api_keys (hash, prefix, site, label, created) VALUES ('h', 'pw_abcdefg', 'tales', 'CI', 5)`);
    raw.exec(`INSERT INTO sessions (hash, owner, expires) VALUES ('${await sha256(token)}', 'ada', ${Date.now() + 864e5})`);
    raw.exec(`INSERT INTO buyers (owner, site, name, state, created) VALUES ('bob', 'buyer--bob', 'Bob Lab', 'blocked', 6)`);
    migrate(raw, '0007_orgs.sql');
    for (const m of MIGRATIONS.filter(m => m > '0007_orgs.sql')) migrate(raw, m);

    const db = memoryDb(raw);
    expect(await db.all('SELECT id, name, personal FROM orgs ORDER BY id')).toEqual([
      { id: 'ada', name: 'ada@example.org', personal: 1 }, { id: 'bob', name: 'bob@example.org', personal: 1 }]);
    expect(await db.all('SELECT org, owner, role FROM members ORDER BY org')).toEqual([
      { org: 'ada', owner: 'ada', role: 'owner' }, { org: 'bob', owner: 'bob', role: 'owner' }]);
    expect(await db.all('SELECT id, org, owner FROM sites ORDER BY id')).toEqual([{ id: 'blog', org: 'bob', owner: 'bob' }, { id: 'tales', org: 'ada', owner: 'ada' }]);
    expect(await db.first('SELECT role, created_by FROM api_keys')).toEqual({ role: 'jobs', created_by: 'ada' });
    expect(await new Money(db, null).owner('ada')).toEqual({ id: 'ada', stripe_customer: 'cus_a', stripe_payment_method: 'pm_a', card: 'visa •••• 4242', stripe_account: 'acct_a', payouts_enabled: 1 });
    // The existing session keeps working, now on the personal organization.
    expect(await new Owners(db).sessionOwner(token)).toMatchObject({ id: 'ada', org: 'ada', role: 'owner', personal: true });
    // The buyer profile's owner column already names bob's organization.
    expect(await db.first(`SELECT o.id FROM buyers b JOIN orgs o ON o.id = b.owner`)).toEqual({ id: 'bob' });
    expect((await db.all('SELECT action FROM audit')).length).toBe(2);
  });
});

describe('roles', () => {
  const as = (role: Principal['role'], org = 'acme'): Principal => ({ org, role });
  it('one permission table decides every action', () => {
    expect(can(as('owner'), 'owners.manage')).toBe(true);
    expect(can(as('admin'), 'owners.manage')).toBe(false);
    expect(can(as('admin'), 'billing.manage')).toBe(true);
    expect(can(as('developer'), 'jobs.manage')).toBe(true);
    expect(can(as('developer'), 'keys.manage')).toBe(true);
    expect(can(as('developer'), 'billing.view')).toBe(false);
    expect(can(as('developer'), 'members.manage')).toBe(false);
    expect(can(as('billing'), 'billing.manage')).toBe(true);
    expect(can(as('billing'), 'jobs.manage')).toBe(false);
    expect(can(as('viewer'), 'site.view')).toBe(true);
    expect(can(as('viewer'), 'jobs.manage')).toBe(false);
    expect(can(null, 'site.view')).toBe(false);
  });
  it('a shared site allows the smaller of the member role and the share role, and nothing without a share', () => {
    const site = (shareRole: Principal['role'] | null) => ({ org: 'other', shareRole });
    expect(can(as('admin'), 'site.view', site('viewer'))).toBe(true);
    expect(can(as('admin'), 'jobs.manage', site('viewer'))).toBe(false);
    expect(can(as('admin'), 'jobs.manage', site('developer'))).toBe(true);
    expect(can(as('viewer'), 'jobs.manage', site('developer'))).toBe(false);
    expect(can(as('owner'), 'site.manage', site('developer'))).toBe(false);
    expect(can(as('owner'), 'site.view', site(null))).toBe(false);
    expect(can(as('viewer'), 'site.view', { org: 'acme' })).toBe(true);
  });
});

describe('organizations through the API', () => {
  it('a display name, shown instead of the email', async () => {
    const p = platform();
    const ada = await p.login('ada@example.org');
    expect((await p.call(ada, 'GET', '/v1/me')).data.name).toBeNull();
    expect((await p.call(ada, 'PUT', '/v1/me/name', { name: '  Ada   <b>Lovelace</b> ' })).data.name).toBe('Ada bLovelace/b');
    expect((await p.call(ada, 'GET', '/v1/me')).data.name).toBe('Ada bLovelace/b');
    expect((await p.call(ada, 'PUT', '/v1/me/name', { name: 'x'.repeat(41) })).status).toBe(400);
    expect((await p.call(ada, 'PUT', '/v1/me/name', { name: '' })).data.name).toBeNull();
    expect((await p.call(ada, 'GET', '/v1/me')).data.name).toBeNull();
  });

  it('invitations, roles, ownership, leaving and the audit log', async () => {
    const p = platform();
    const ada = await p.login('ada@example.org'), bob = await p.login('bob@example.org'), eve = await p.login('eve@example.org');

    const made = await p.call(ada, 'POST', '/v1/me/orgs', { name: 'Acme Press' });
    expect(made.status).toBe(201);
    const acme = made.data.id;
    expect((await p.call(ada, 'GET', '/v1/me')).data.org).toMatchObject({ id: acme, name: 'Acme Press', role: 'owner', personal: false });

    // Invite bob as developer. Without an email service the link comes back (only bob can use it).
    const inv = await p.call(ada, 'POST', '/v1/me/org/invites', { email: 'Bob@Example.org', role: 'developer' });
    expect(inv.status).toBe(201);
    expect(inv.data).toMatchObject({ email: 'bob@example.org', role: 'developer', sent: false });
    const token = new URL(inv.data.link).hash.replace('#token=', '');
    expect((await p.call(eve, 'POST', '/v1/me/invites/accept', { token })).data.error).toMatch(/sent to bob@example.org/);
    expect((await p.call(bob, 'GET', '/v1/me/invites')).data.invites).toMatchObject([{ name: 'Acme Press', role: 'developer', invitedBy: 'ada@example.org' }]);
    expect((await p.call(bob, 'POST', '/v1/me/invites/accept', { token })).status).toBe(200);
    expect((await p.call(bob, 'POST', '/v1/me/invites/accept', { token })).data.error).toMatch(/already used/);
    const bobMe = (await p.call(bob, 'GET', '/v1/me')).data;
    expect(bobMe.org).toMatchObject({ id: acme, role: 'developer' });
    expect(bobMe.orgs.map((o: any) => o.role).sort()).toEqual(['developer', 'owner']);

    // A developer runs jobs and keys, but can't invite, change roles, add domains or see billing.
    expect((await p.call(bob, 'POST', '/v1/me/org/invites', { email: 'x@example.org', role: 'viewer' })).status).toBe(403);
    expect((await p.call(bob, 'PUT', `/v1/me/org/members/${bobMe.id}`, { role: 'admin' })).status).toBe(403);
    expect((await p.call(bob, 'POST', '/v1/me/sites', { domain: 'acme.example' })).status).toBe(403);
    expect((await p.call(bob, 'GET', '/v1/me/money')).status).toBe(403);
    const site = (await p.call(ada, 'POST', '/v1/me/sites', { domain: 'acme.example' })).data;
    expect(await p.db.first('SELECT org, owner FROM sites WHERE id = ?', site.id)).toEqual({ org: acme, owner: (await p.owners.ownerFor('ada@example.org')).id });
    await p.owners.markVerified((await p.owners.site(site.id))!);
    const key = await p.call(bob, 'POST', `/v1/me/sites/${site.id}/api-keys`, { label: 'CI', role: 'read' });
    expect(key.status).toBe(201);
    expect(key.data.role).toBe('read');
    expect((await p.call(bob, 'DELETE', `/v1/me/sites/${site.id}`)).status).toBe(403);
    expect((await p.call(bob, 'PUT', `/v1/me/sites/${site.id}/idle`, { choice: 'off' })).status).toBe(403);
    expect((await p.call(eve, 'GET', `/v1/me/sites/${site.id}`)).status).toBe(404); // not a member: the site doesn't exist for eve

    // At least one owner: ada can't step down alone, but can transfer; then, as admin, can't touch the owner.
    const adaId = (await p.owners.ownerFor('ada@example.org')).id;
    expect((await p.call(ada, 'PUT', `/v1/me/org/members/${adaId}`, { role: 'admin' })).status).toBe(409);
    expect((await p.call(ada, 'POST', '/v1/me/org/leave')).status).toBe(409);
    expect((await p.call(ada, 'POST', '/v1/me/org/transfer', { member: bobMe.id })).status).toBe(200);
    expect((await p.call(ada, 'GET', '/v1/me')).data.org.role).toBe('admin');
    expect((await p.call(ada, 'DELETE', `/v1/me/org/members/${bobMe.id}`)).status).toBe(403);
    expect((await p.call(ada, 'POST', '/v1/me/org/invites', { email: 'eve@example.org', role: 'owner' })).status).toBe(403);

    // The audit log: who, what, target, when, country; CSV export for owners and admins.
    const log = (await p.call(bob, 'GET', '/v1/me/org/audit')).data.entries;
    expect(log.map((e: any) => e.action)).toEqual(['ownership.transfer', 'key.create', 'site.add', 'invite.accept', 'member.invite', 'org.create']);
    expect(log[4]).toMatchObject({ actor: 'ada@example.org', target: 'bob@example.org', detail: 'role developer', country: 'FR' });
    const csv = await p.call(bob, 'GET', '/v1/me/org/audit.csv');
    expect(csv.headers.get('content-type')).toMatch(/text\/csv/);
    expect(csv.data.split('\r\n')[0]).toBe('id,time_utc,actor_email,action,target,detail,country');
    expect(await p.call(eve, 'GET', '/v1/me/org/audit')).toMatchObject({ status: 200 }); // eve's own (personal) log
    expect(p.raw.prepare('SELECT COUNT(*) AS n FROM audit WHERE actor_email = ? AND org = ?').get('eve@example.org', acme)).toEqual({ n: 0 });

    // Ada leaves: her session falls back to her personal organization.
    expect((await p.call(ada, 'POST', '/v1/me/org/leave')).status).toBe(200);
    expect((await p.call(ada, 'GET', '/v1/me')).data.org).toMatchObject({ id: adaId, personal: true, role: 'owner' });
    expect((await p.call(ada, 'POST', `/v1/me/orgs/${acme}/switch`)).status).toBe(404);
  });

  it('invitations are rate limited, expire and are replaced by a resend', async () => {
    let t = Date.UTC(2027, 0, 1);
    const db = memoryDb(), owners = new Owners(db, () => t), orgs = new Orgs(db, () => t);
    const ada = await owners.ownerFor('ada@example.org'), bob = await owners.ownerFor('bob@example.org');
    const first = await orgs.invite(ada.id, 'bob@example.org', 'viewer', ada.id) as { id: string; token: string };
    const again = await orgs.invite(ada.id, 'bob@example.org', 'admin', ada.id) as { id: string; token: string };
    expect(await orgs.accept(bob, { token: first.token })).toEqual({ error: expect.stringMatching(/replaced/) });
    t += 8 * 864e5;
    expect(await orgs.accept(bob, { token: again.token })).toEqual({ error: expect.stringMatching(/expired/) });
    for (let i = 0; i < 20; i++) expect(await orgs.invite(ada.id, `p${i}@example.org`, 'viewer', ada.id)).toHaveProperty('token');
    expect(await orgs.invite(ada.id, 'late@example.org', 'viewer', ada.id)).toMatchObject({ status: 429 });
    expect(await orgs.invite(ada.id, 'ada@example.org', 'viewer', ada.id)).toEqual({ error: 'ada@example.org is already a member.' });
    expect(await orgs.invite(ada.id, 'z@example.org', 'boss', ada.id)).toHaveProperty('error');
  });

  it('a site shared with another organization, with a role limited to that site', async () => {
    const p = platform();
    const ada = await p.login('ada@example.org'), carol = await p.login('carol@example.org');
    const adaId = (await p.owners.ownerFor('ada@example.org')).id, carolOrg = (await p.owners.ownerFor('carol@example.org')).id;
    const site = (await p.call(ada, 'POST', '/v1/me/sites', { domain: 'tales.example' })).data;
    await p.owners.markVerified((await p.owners.site(site.id))!);

    expect((await p.call(ada, 'POST', `/v1/me/sites/${site.id}/shares`, { org: 'nope', role: 'viewer' })).status).toBe(400);
    expect((await p.call(ada, 'POST', `/v1/me/sites/${site.id}/shares`, { org: carolOrg, role: 'admin' })).status).toBe(400);
    expect((await p.call(ada, 'POST', `/v1/me/sites/${site.id}/shares`, { org: carolOrg, role: 'viewer' })).status).toBe(201);

    const seen = (await p.call(carol, 'GET', '/v1/me')).data.sites;
    expect(seen).toMatchObject([{ id: site.id, shared: { from: 'ada@example.org', role: 'viewer' } }]);
    expect((await p.call(carol, 'GET', `/v1/sites/${site.id}/jobs`)).status).toBe(200);
    expect((await p.call(carol, 'POST', `/v1/sites/${site.id}/jobs/j1/pause`)).status).toBe(403);
    expect((await p.call(carol, 'PUT', `/v1/me/sites/${site.id}/idle`, { choice: 'off' })).status).toBe(403);
    expect((await p.call(carol, 'POST', `/v1/me/sites/${site.id}/shares`, { org: carolOrg, role: 'developer' })).status).toBe(403);

    // As developer: jobs (the stub queue has no job j1: 409, past the role check), still no site settings.
    await p.call(ada, 'POST', `/v1/me/sites/${site.id}/shares`, { org: carolOrg, role: 'developer' });
    expect((await p.call(carol, 'POST', `/v1/sites/${site.id}/jobs/j1/pause`)).status).toBe(409);
    expect((await p.call(carol, 'POST', `/v1/me/sites/${site.id}/verify`)).status).toBe(403);
    expect((await p.call(carol, 'GET', `/v1/me/sites/${site.id}`)).data).toMatchObject({ shared: { role: 'developer', from: 'ada@example.org' }, permissions: ['site.view', 'jobs.manage', 'keys.manage'] });
    expect((await p.call(ada, 'GET', '/v1/me/org')).data.sharedByUs).toMatchObject([{ domain: 'tales.example', org: { id: carolOrg }, role: 'developer' }]);
    expect((await p.call(carol, 'GET', '/v1/me/org/audit')).data.entries.map((e: any) => e.action)).toEqual(['share.receive', 'share.receive']);

    // The receiving organization can drop it; then the site is gone for it.
    expect((await p.call(carol, 'DELETE', `/v1/me/org/shared/${site.id}`)).status).toBe(200);
    expect((await p.call(carol, 'GET', `/v1/me/sites/${site.id}`)).status).toBe(404);
    expect((await p.call(carol, 'GET', `/v1/sites/${site.id}/jobs`)).status).toBe(401);
    expect(adaId).not.toBe(carolOrg);
  });

  it('shares by the name of one of my organizations, or by email as an offer that reveals nothing', async () => {
    const p = platform();
    const ada = await p.login('ada@example.org'), carol = await p.login('carol@example.org');
    const site = (await p.call(ada, 'POST', '/v1/me/sites', { domain: 'tales.example' })).data;
    await p.owners.markVerified((await p.owners.site(site.id))!);
    const second = (await p.call(ada, 'POST', '/v1/me/orgs', { name: 'Example Press' })).data;
    await p.call(carol, 'POST', '/v1/me/orgs', { name: 'Carol Media' });
    const personal = async (email: string, token: string) => p.call(token, 'POST', `/v1/me/orgs/${(await p.owners.ownerFor(email)).id}/switch`);
    await personal('ada@example.org', ada); await personal('carol@example.org', carol);

    // A name resolves only among my own organizations: another person's organization name is not found.
    expect((await p.call(ada, 'POST', `/v1/me/sites/${site.id}/shares`, { org: 'example press', role: 'viewer' })).data).toMatchObject({ org: { id: second.id } });
    const other = await p.call(ada, 'POST', `/v1/me/sites/${site.id}/shares`, { org: 'Carol Media', role: 'viewer' });
    expect(other.status).toBe(400);
    expect(other.data.error).toMatch(/email/);

    // By email: the same 202 whether the address has an account or not.
    const known = await p.call(ada, 'POST', `/v1/me/sites/${site.id}/shares`, { org: 'Carol@Example.org', role: 'developer' });
    const unknown = await p.call(ada, 'POST', `/v1/me/sites/${site.id}/shares`, { org: 'nobody@example.org', role: 'developer' });
    expect(known.status).toBe(202);
    expect(unknown.status).toBe(202);
    expect(Object.keys(known.data)).toEqual(Object.keys(unknown.data));
    expect((await p.call(carol, 'GET', `/v1/me/sites/${site.id}`)).status).toBe(404);

    // Carol sees the offer and accepts it into her current organization.
    const offers = (await p.call(carol, 'GET', '/v1/me/share-offers')).data.offers;
    expect(offers).toMatchObject([{ domain: 'tales.example', role: 'developer', by: 'ada@example.org' }]);
    expect((await p.call(ada, 'POST', `/v1/me/share-offers/${offers[0].id}/accept`)).status).toBe(400); // not ada's email
    expect((await p.call(carol, 'POST', `/v1/me/share-offers/${offers[0].id}/accept`)).status).toBe(200);
    expect((await p.call(carol, 'GET', `/v1/me/sites/${site.id}`)).data).toMatchObject({ shared: { role: 'developer' } });
    expect((await p.call(carol, 'POST', `/v1/me/share-offers/${offers[0].id}/accept`)).status).toBe(400); // used once
    expect((await p.call(carol, 'GET', '/v1/me/share-offers')).data.offers).toEqual([]);
  });

  it('API keys have a role: read keys list jobs, jobs keys change them', async () => {
    const p = platform();
    const ada = await p.login('ada@example.org');
    const site = (await p.call(ada, 'POST', '/v1/me/sites', { domain: 'tales.example' })).data;
    await p.owners.markVerified((await p.owners.site(site.id))!);
    const read = (await p.call(ada, 'POST', `/v1/me/sites/${site.id}/api-keys`, { label: 'dashboard', role: 'read' })).data.key;
    const jobs = (await p.call(ada, 'POST', `/v1/me/sites/${site.id}/api-keys`, { label: 'CI' })).data.key;
    expect((await p.call(ada, 'POST', `/v1/me/sites/${site.id}/api-keys`, { role: 'root' })).status).toBe(400);
    const bearer = (k: string) => ({ authorization: `Bearer ${k}` });
    expect((await p.call('', 'GET', `/v1/sites/${site.id}/jobs`, undefined, bearer(read))).status).toBe(200);
    expect((await p.call('', 'POST', `/v1/sites/${site.id}/jobs/j1/pause`, undefined, bearer(read))).status).toBe(403);
    expect((await p.call('', 'POST', `/v1/sites/${site.id}/jobs/j1/pause`, undefined, bearer(jobs))).status).toBe(409);
    const overview = (await p.call(ada, 'GET', '/v1/me/org')).data.apiKeys;
    expect(overview).toMatchObject([{ label: 'dashboard', role: 'read', createdBy: 'ada@example.org' }, { label: 'CI', role: 'jobs' }]);
  });

  it('sessions can be listed and the other devices logged out', async () => {
    const p = platform();
    const one = await p.login('ada@example.org');
    const two = await p.owners.createSession((await p.owners.ownerFor('ada@example.org')).id, { country: 'DE', device: 'Firefox on Linux' });
    const list = (await p.call(one, 'GET', '/v1/me/sessions', undefined, { 'user-agent': 'x' })).data.sessions;
    expect(list).toHaveLength(2);
    expect(list.filter((s: any) => s.current)).toHaveLength(1);
    expect(list.find((s: any) => !s.current)).toMatchObject({ country: 'DE', device: 'Firefox on Linux' });
    expect((await p.call(one, 'DELETE', '/v1/me/sessions')).status).toBe(200);
    expect((await p.call(two, 'GET', '/v1/me')).status).toBe(401);
    expect((await p.call(one, 'GET', '/v1/me')).status).toBe(200);
    // Changes need the dashboard header (no cross-site requests with the cookie).
    expect((await p.call(one, 'POST', '/v1/me/orgs', { name: 'X Org' }, { 'x-pagewatt': '' })).status).toBe(401);
  });

  it('a person removed from their last organization gets a new personal one', async () => {
    const db = memoryDb(), owners = new Owners(db), orgs = new Orgs(db);
    const ada = await owners.ownerFor('ada@example.org'), bob = await owners.ownerFor('bob@example.org');
    const token = await owners.createSession(ada.id);
    await orgs.transfer(ada.id, ada.id, ada.id); // no-op: refused
    const inv = await orgs.invite(ada.id, 'bob@example.org', 'viewer', ada.id) as { token: string };
    await orgs.accept(bob, { token: inv.token });
    await orgs.transfer(ada.id, ada.id, bob.id);
    expect(await orgs.removeMember(ada.id, ada.id)).toMatchObject({ ok: true });
    const me = await owners.sessionOwner(token);
    expect(me).toMatchObject({ id: ada.id, role: 'owner', personal: true });
    expect(me!.org).not.toBe(ada.id); // that id belongs to the organization she gave away
  });
});

describe('audit CSV', () => {
  it('quotes and neutralizes spreadsheet formulas', () => {
    const csv = auditCsv([{ id: 1, org: 'o', at: 0, actor: 'a', actor_email: 'a@x.org', action: 'site.add', target: '=HYPERLINK("x")', detail: 'a, b', country: null }]);
    expect(csv.split('\r\n')[1]).toBe(`1,1970-01-01T00:00:00.000Z,a@x.org,site.add,"'=HYPERLINK(""x"")","a, b",`);
  });
});
