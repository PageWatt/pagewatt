// Private fleet control plane (fleet.ts): tokens, enrollment, key wrapping and rotation, provider payouts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { JobSpec, LeaseRequest, Receipt } from '@pagewatt/spec';
import { generateDeviceKeys, deviceId, newDataKey, wrapFor, unwrap, encryptText, decryptText } from '@pagewatt/fleet/crypto';
import { Fleet, FLEET_TOKEN_TTL_MS, fleetDeviceRoutes, fleetSite, issueFleetToken, verifyFleetToken } from '../src/fleet.ts';
import type { Env } from '../src/http.ts';
import { Money } from '../src/money.ts';
import type { Me } from '../src/owners.ts';
import { Queue, type Sql } from '../src/queue.ts';
import { sha256 } from '../src/db.ts';
import { memoryDb } from './helpers.ts';

const SECRET = 'test-fleet-secret';
const me = (org: string, role: Me['role'] = 'admin', id = 'u-' + role): Me => ({ id, email: `${id}@example.org`, created: 0, session: 's', org, orgName: org, personal: false, role } as Me);

describe('fleet tokens', () => {
  const claims = async (ck = 'contributor-key-0001') => ({ org: 'org-a', owner: 'u1', device: 'd1', ck: await sha256(ck) });
  it('are accepted for their device key until they expire', async () => {
    const t0 = 1_000_000;
    const { token, expires } = await issueFleetToken(SECRET, await claims(), t0);
    expect(expires - t0).toBe(FLEET_TOKEN_TTL_MS);
    expect((await verifyFleetToken(SECRET, token, 'contributor-key-0001', t0 + 60_000))?.org).toBe('org-a');
    expect(await verifyFleetToken(SECRET, token, 'contributor-key-0001', expires)).toBeNull(); // expired
  });
  it('are bound to the runner key, refuse forgery and another secret', async () => {
    const { token } = await issueFleetToken(SECRET, await claims());
    expect(await verifyFleetToken(SECRET, token, 'someone-elses-key-01')).toBeNull();
    expect(await verifyFleetToken('other-secret', token, 'contributor-key-0001')).toBeNull();
    const [p, v, payload, sig] = token.split('.');
    const forged = JSON.parse(Buffer.from(payload!, 'base64url').toString());
    forged.org = 'org-b';
    expect(await verifyFleetToken(SECRET, [p, v, Buffer.from(JSON.stringify(forged)).toString('base64url'), sig].join('.'), 'contributor-key-0001')).toBeNull();
  });
});

describe('enrollment and keys', () => {
  it('stores only public and wrapped keys; approval wraps for a new device; removal makes rotation due', async () => {
    const db = memoryDb();
    const fleet = new Fleet(db);
    const admin = me('org-a', 'admin'), dev = me('org-a', 'developer');
    const a = await generateDeviceKeys(), b = await generateDeviceKeys();
    const orgKey = await newDataKey();
    const ida = await deviceId(a.publicJwk), idb = await deviceId(b.publicJwk);
    // The admin's browser made the key and enrolls first with its own wrapped copy.
    expect(await fleet.enroll(admin, { id: ida, label: 'Admin laptop', publicKey: a.publicJwk, contributor: 'contributor-key-aaaa' }, await wrapFor(orgKey, a.publicJwk, 1))).toEqual({ keyVersion: 1, approved: true });
    // A developer can enroll a device but can't create the key; it waits for approval.
    expect(await fleet.enroll(dev, { id: idb, label: 'Dev box', publicKey: b.publicJwk, contributor: 'contributor-key-bbbb' })).toEqual({ keyVersion: 1, approved: false });
    const k = await unwrap((await fleet.wrapped('org-a', ida))[0]!, a.privateKey);
    expect(await fleet.addWraps('org-a', idb, [await wrapFor(k, b.publicJwk, 1)], admin.id)).toBeNull();
    const kb = await unwrap((await fleet.wrapped('org-a', idb))[0]!, b.privateKey);
    expect(await decryptText(kb, await encryptText(orgKey, 1, 'hello'))).toBe('hello');
    // Removal, then rotation to version 2 for the remaining device only.
    await fleet.revoke('org-a', idb);
    expect((await fleet.settings('org-a')).rotate).toBe(1);
    const v2 = await newDataKey();
    expect(await fleet.rotate('org-a', 2, [{ device: idb, ...(await wrapFor(v2, b.publicJwk, 2)) }], admin.id)).toMatch(/wraps/); // removed device refused
    expect(await fleet.rotate('org-a', 2, [{ device: ida, ...(await wrapFor(v2, a.publicJwk, 2)) }], admin.id)).toBeNull();
    expect((await fleet.wrapped('org-a', idb)).map(w => w.version)).toEqual([1]);
    expect(await fleet.settings('org-a')).toMatchObject({ key_version: 2, rotate: 0 });
    // Nothing stored can decrypt: no private key or plain key material in the database.
    const all = JSON.stringify(await db.all('SELECT * FROM fleet_keys')) + JSON.stringify(await db.all('SELECT * FROM fleet_devices'));
    expect(all).not.toMatch(/"d":/);
  });
  it('another organization cannot take over a device id', async () => {
    const fleet = new Fleet(memoryDb());
    const a = await generateDeviceKeys();
    const id = await deviceId(a.publicJwk);
    await fleet.enroll(me('org-a', 'viewer'), { id, label: 'x', publicKey: a.publicJwk, contributor: 'contributor-key-aaaa' });
    expect(await fleet.enroll(me('org-b', 'admin'), { id, label: 'x', publicKey: a.publicJwk, contributor: 'contributor-key-aaaa' })).toHaveProperty('error');
  });
});

describe('overnight app pairing (refresh secret → fleet tokens)', () => {
  const post = (path: string, body: unknown) => new Request(`https://api.test${path}`, { method: 'POST', body: JSON.stringify(body) });
  const env = { FLEET_SECRET: SECRET } as unknown as Env;
  const idle = { market: async () => null, exchange: async () => null };
  it('a paired device gets tokens with its secret and contributor key, until it is removed', async () => {
    const db = memoryDb();
    const fleet = new Fleet(db);
    const member = me('org-a', 'developer');
    await db.batch([
      ['INSERT INTO owners (id, email, created) VALUES (?, ?, 0)', member.id, member.email],
      ['INSERT INTO orgs (id, name, created) VALUES (?, ?, 0)', 'org-a', 'Org A'],
      ['INSERT INTO members (org, owner, role, created) VALUES (?, ?, ?, ?)', 'org-a', member.id, 'developer', Date.now()]
    ]);
    const k = await generateDeviceKeys();
    const id = await deviceId(k.publicJwk);
    await fleet.enroll(member, { id, label: 'Overnight tablet', publicKey: k.publicJwk, contributor: 'overnight-contrib-key-1' });
    const ask = (secret: string, contributor = 'overnight-contrib-key-1') =>
      fleetDeviceRoutes(post('/v1/fleet/token', { device: id, contributor, secret }), env, db, ['v1', 'fleet', 'token'], idle);
    // Not paired yet: no secret stored.
    expect((await ask('x'.repeat(43))).status).toBe(403);
    const secret = 'S'.repeat(43);
    await fleet.setSecret(id, await sha256(secret));
    const ok = await ask(secret);
    expect(ok.status).toBe(200);
    const { token } = await ok.json() as { token: string };
    expect((await verifyFleetToken(SECRET, token, 'overnight-contrib-key-1'))?.org).toBe('org-a');
    expect((await ask('T'.repeat(43))).status).toBe(403);                         // wrong secret
    expect((await ask(secret, 'another-contrib-key-02')).status).toBe(403);        // secret copied to another browser
    expect((await (await fleetDeviceRoutes(post('/v1/fleet/token', { device: id, contributor: 'overnight-contrib-key-1' }), env, db, ['v1', 'fleet', 'token'], idle)).status)).toBe(403);
    // The organization's 2FA policy applies to paired devices too: in the grace period yes, after it no.
    await db.run('UPDATE orgs SET require_2fa = 1, require_2fa_since = ?, require_2fa_grace = 7 WHERE id = ?', Date.now(), 'org-a');
    expect((await ask(secret)).status).toBe(200);
    await db.run('UPDATE orgs SET require_2fa_grace = 0, require_2fa_since = 0 WHERE id = ?', 'org-a');
    await db.run('UPDATE members SET created = 0 WHERE owner = ?', member.id);
    expect((await ask(secret)).status).toBe(403);
    await db.run('UPDATE owners SET totp_enabled = 1 WHERE id = ?', member.id);
    expect((await ask(secret)).status).toBe(200);
    // A member who left the organization: their devices stop.
    await db.run('DELETE FROM members WHERE owner = ?', member.id);
    expect((await ask(secret)).status).toBe(403);
    await db.run('INSERT INTO members (org, owner, role, created) VALUES (?, ?, ?, 0)', 'org-a', member.id, 'developer');
    await fleet.revoke('org-a', id);
    expect((await ask(secret)).status).toBe(403);                                  // removed
  });
});

describe('capacity providers (fleets selling idle time)', () => {
  const embed = (): JobSpec => JSON.parse(readFileSync(join(import.meta.dirname, '../../../packages/spec/examples/embed-minilm.job.json'), 'utf8'));
  const sql = (): Sql => { const db = new DatabaseSync(':memory:'); return { exec(q, ...p) { const st = db.prepare(q); return (/^\s*SELECT/i.test(q) ? st.all(...p) : (st.run(...p), [])) as any[]; } }; };
  const dev: LeaseRequest = { site: 'fleet-x', contributor: 'provider-device-key1', device: { backends: ['webgpu'], cap: 30, memoryGB: 8, shaderF16: true } };

  it('provider devices take open market work only: never fragmented or private work', async () => {
    const buyer = new Queue(sql(), () => 1e6, () => 0.5, 0);
    const frag = await buyer.createJob({ spec: { ...embed(), modes: ['market'], privacy: 'fragmented', visibility: 'pseudonymized', source: { type: 'upload', object: 'f' }, fragment: { format: 'pagewatt/pseudo@1', max_chars: 200 } }, inputs: [{ ref: 'r', input: '[NAME_1] met [NAME_2].' }] });
    const open = await buyer.createJob({ spec: { ...embed(), modes: ['market'] }, inputs: [{ ref: 'r', input: 'A public passage.' }] });
    if (!('id' in frag) || !('id' in open)) throw new Error('jobs');
    expect(buyer.lease(dev, { via: 'fleet-x', mode: 'market', job: frag.id, limit: 1e9, openOnly: true }).lease).toBeNull();
    expect(buyer.lease(dev, { via: 'fleet-x', mode: 'market', job: open.id, limit: 1e9, openOnly: true }).lease).not.toBeNull();
    // Another organization's private queue: nothing, with or without a market claim.
    const other = new Queue(sql(), () => 1e6, () => 0.5, 0);
    other.setFleetOrg('org-other');
    await other.createJob({ spec: { ...embed(), privacy: 'private-fleet', visibility: 'org-private', modes: ['own'], source: { type: 'upload', object: 'x' }, fleet: { data: 'e2e' } }, inputs: [{ ref: 'a', input: 'pwenc:v1:1:QUJD' }] });
    expect(other.lease(dev, undefined, 'org-provider').lease).toBeNull();
    expect(other.lease(dev, { via: 'fleet-x', mode: 'market', job: other.jobs()[0]!.id, limit: 1e9 }, 'org-other').lease).toBeNull();
  });

  it("market receipts of a provider's fleet site pay the provider organization", async () => {
    const db = memoryDb();
    const fleet = new Fleet(db);
    await fleet.setIdle('org-provider', 'sell');
    const site = await fleetSite('org-provider');
    expect(await fleet.orgOfSite(site)).toBe('org-provider');
    const m = new Money(db, null, () => Date.UTC(2027, 0, 4));
    const r: Receipt = { v: 2, hour: 1, market: 'm', bid: 'b1', buyer: 'buyer:org-buyer', seller: `site:${site}`, work: 1000, amount: 1e9, fee: 1e6 } as Receipt;
    await m.importReceipts([r]);
    expect(await db.all('SELECT payer, payee FROM usage')).toEqual([{ payer: 'org-buyer', payee: 'org-provider' }]);
  });
});
