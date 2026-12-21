// Desktop workers (desktop.ts): pairing across two browsers, heartbeat, settings from the dashboard, and leases
// that follow them.
import { describe, expect, it } from 'vitest';
import { generateDeviceKeys } from '@pagewatt/fleet/crypto';
import { checkSettings, computerRoutes, DEFAULT_SETTINGS, memberPairRoutes, readSettings } from '../src/desktop.ts';
import { fleetDeviceRoutes, fleetMemberRoutes } from '../src/fleet.ts';
import type { Env } from '../src/http.ts';
import type { Me } from '../src/owners.ts';
import { memoryDb } from './helpers.ts';

const SECRET = 'test-fleet-secret';
const env = { FLEET_SECRET: SECRET } as unknown as Env;
const req = (method: string, path: string, body?: unknown) => new Request(`https://api.test${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
const CODE = 'c'.repeat(40), CONTRIB = 'desktop-contrib-key-01';

async function setup() {
  const db = memoryDb();
  const me = { id: 'u1', email: 'ada@example.org', session: 's', org: 'org-a', orgName: 'Acme', personal: false, role: 'owner' } as Me;
  await db.batch([
    ['INSERT INTO owners (id, email, created) VALUES (?, ?, 0)', me.id, me.email],
    ['INSERT INTO orgs (id, name, created) VALUES (?, ?, 0)', 'org-a', 'Acme'],
    ['INSERT INTO members (org, owner, role, created) VALUES (?, ?, ?, ?)', 'org-a', me.id, 'owner', Date.now()],
    ["INSERT INTO sites (id, owner, org, domain, verify_token, verified, created) VALUES ('blog-acme', 'u1', 'org-a', 'blog.acme.test', 't', 1, 0)"]
  ]);
  return { db, me };
}

const calls: string[] = [];
const idle = {
  market: async () => { calls.push('market'); return null; },
  exchange: async (_r: unknown, via: string) => { calls.push(`exchange:${via}`); return null; }
};
const device = (db: ReturnType<typeof memoryDb>, what: string, body: unknown, auth?: string) => {
  const r = req('POST', `/v1/fleet/${what}`, body);
  if (auth) r.headers.set('authorization', `Fleet ${auth}`);
  return fleetDeviceRoutes(r, env, db, ['v1', 'fleet', what], idle);
};

describe('desktop worker pairing', () => {
  it('pairs through the dashboard, hands the secret out once, then works by heartbeat', async () => {
    const { db, me } = await setup();
    const keys = await generateDeviceKeys();
    expect((await device(db, 'pair', { code: CODE, publicKey: keys.publicJwk, contributor: CONTRIB, label: 'LAPTOP-ADA' })).status).toBe(200);
    expect(await (await device(db, 'claim', { code: CODE, contributor: CONTRIB })).json()).toEqual({ pending: true });
    // Another key can't claim it; a wrong code finds nothing.
    expect((await device(db, 'claim', { code: CODE, contributor: 'someone-else-key-0001' })).status).toBe(404);
    // The member sees what asks to connect, and approves.
    const look = await memberPairRoutes(req('POST', '/v1/me/fleet/pair/lookup', { code: CODE }), env, db, me, 'lookup');
    expect(await look!.json()).toMatchObject({ label: 'LAPTOP-ADA' });
    const ok = await memberPairRoutes(req('POST', '/v1/me/fleet/pair/approve', { code: CODE }), env, db, me, 'approve');
    const { device: id } = await ok!.json() as { device: string };
    expect((await memberPairRoutes(req('POST', '/v1/me/fleet/pair/approve', { code: CODE }), env, db, me, 'approve'))!.status).toBe(409);
    const got = await (await device(db, 'claim', { code: CODE, contributor: CONTRIB })).json() as { device: string; secret: string; orgName: string };
    expect(got).toMatchObject({ device: id, orgName: 'Acme' });
    expect(got.secret.length).toBeGreaterThanOrEqual(43);
    expect((await device(db, 'claim', { code: CODE, contributor: CONTRIB })).status).toBe(404); // once only
    // The secret gives fleet tokens; the heartbeat returns the settings and marks it online.
    const tok = await (await device(db, 'token', { device: id, contributor: CONTRIB, secret: got.secret })).json() as { token: string };
    const hb = await (await device(db, 'heartbeat', { contributor: CONTRIB, status: { state: 'working', gpu: 'intel gen-12lp' } }, tok.token)).json() as { settings: typeof DEFAULT_SETTINGS; sells: boolean };
    expect(hb.settings).toEqual(DEFAULT_SETTINGS);
    expect(hb.sells).toBe(false);
    const list = await (await computerRoutes(req('GET', '/v1/me/computers'), env, db, me, ['v1', 'me', 'computers']))!.json() as { computers: Array<{ online: boolean; status: { state: string }; label: string }>; sites: Array<{ id: string }> };
    expect(list.computers).toMatchObject([{ label: 'LAPTOP-ADA', online: true, status: { state: 'working' } }]);
    expect(list.sites.map(s => s.id)).toEqual(['blog-acme']);
    // The Private fleet page agrees: online by its check-in, although it has no private work.
    const queueStub = { fleetStats: async () => ({ online: [], doneLastHour: 0 }), jobs: async () => [], setFleet: async () => {} };
    const fleetPage = async () => (await fleetMemberRoutes(req('GET', '/v1/me/fleet'), { ...env, SITES: { idFromName: () => '', get: () => queueStub, getByName: () => queueStub } } as unknown as Env, db, me, ['v1', 'me', 'fleet'])).json() as Promise<{ online: number; devices: unknown[] }>;
    expect(await fleetPage()).toMatchObject({ online: 1, devices: [{ label: 'LAPTOP-ADA', kind: 'desktop', online: true, paused: false, state: 'working' }] });
    // Any device is renamed from that page, by its member or a fleet admin only.
    const rename = (label: unknown, who: Me = me) => fleetMemberRoutes(req('PUT', `/v1/me/fleet/devices/${id}`, { label }), env, db, who, ['v1', 'me', 'fleet', 'devices', id]);
    expect((await rename('<b>x</b>')).status).toBe(400);
    expect((await rename('Mine now', { ...me, id: 'someone-else', role: 'viewer' })).status).toBe(403);
    expect((await rename('Mine now', { ...me, org: 'another-org' })).status).toBe(404);
    expect(await (await rename("  Ada's   Chrome ")).json()).toEqual({ ok: true, label: "Ada's Chrome" });
    expect(await fleetPage()).toMatchObject({ devices: [{ label: "Ada's Chrome" }] });
    await db.run('UPDATE fleet_devices SET seen = ? WHERE id = ?', Date.now() - 10 * 60_000, id);
    expect(await fleetPage()).toMatchObject({ online: 0, devices: [{ online: false }] });

    // Settings from the dashboard: validated, then the lease follows them.
    const put = (b: unknown) => computerRoutes(req('PUT', `/v1/me/computers/${id}`, b), env, db, me, ['v1', 'me', 'computers', id]);
    expect((await put({ gpu: 3 }))!.status).toBe(400);
    expect((await put({ creditSite: 'not-ours' }))!.status).toBe(400);
    expect((await put({ gpu: 60, creditSite: 'blog-acme', private: false }))!.status).toBe(200);
    // Renamed from the dashboard.
    expect((await put({ label: '<b>' }))!.status).toBe(400);
    expect(await (await put({ label: '  Office   desktop ' }))!.json()).toMatchObject({ label: 'Office desktop' });
    expect(await db.first('SELECT label FROM fleet_devices WHERE id = ?', id)).toEqual({ label: 'Office desktop' });
    const lease = (t: string) => device(db, 'lease', { contributor: CONTRIB, device: { backends: ['webgpu'] } }, t);
    calls.length = 0;
    expect(await (await lease(tok.token)).json()).toMatchObject({ lease: null });
    expect(calls).toEqual(['exchange:blog-acme']); // no private work asked, market not on (the organization doesn't sell)
    await put({ paused: true });
    calls.length = 0;
    expect(await (await lease(tok.token)).json()).toMatchObject({ lease: null, reason: 'Paused from the dashboard.' });
    expect(calls).toEqual([]);
  });

  it('refuses bad requests and expired codes', async () => {
    const { db, me } = await setup();
    const keys = await generateDeviceKeys();
    expect((await device(db, 'pair', { code: 'short', publicKey: keys.publicJwk, contributor: CONTRIB, label: 'PC' })).status).toBe(400);
    expect((await device(db, 'pair', { code: CODE, publicKey: { kty: 'oct' }, contributor: CONTRIB, label: 'PC' })).status).toBe(400);
    expect((await device(db, 'pair', { code: CODE, publicKey: keys.publicJwk, contributor: CONTRIB, label: '<script>' })).status).toBe(400);
    await device(db, 'pair', { code: CODE, publicKey: keys.publicJwk, contributor: CONTRIB, label: 'PC' });
    await db.run('UPDATE fleet_pairings SET expires = 0');
    expect((await memberPairRoutes(req('POST', '/x', { code: CODE }), env, db, me, 'approve'))!.status).toBe(404);
  });
});

describe('desktop settings', () => {
  it('merge over the defaults and are checked', () => {
    expect(readSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(readSettings('{"gpu":50}').gpu).toBe(50);
    expect(checkSettings(DEFAULT_SETTINGS, { hours: [22, 7] }, [])).toMatchObject({ hours: [22, 7] });
    expect(checkSettings(DEFAULT_SETTINGS, { hours: [7, 7] }, [])).toMatch(/hours/);
    expect(checkSettings(DEFAULT_SETTINGS, { gpu: 100, idleMinutes: 0 }, [])).toMatchObject({ gpu: 100, idleMinutes: 0 });
    expect(checkSettings(DEFAULT_SETTINGS, { market: 'yes' }, [])).toMatch(/market/);
  });
});
