import { describe, expect, it, vi } from 'vitest';
vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));
import worker from '../src/index.ts';
import { purgeDeleted, GRACE_DAYS, tombstone } from '../src/deletion.ts';
import { Owners } from '../src/owners.ts';
import { base32Decode, base32Encode, decryptSecret, encryptSecret, hotp, stepAt, verifyTotp } from '../src/totp.ts';
import { memoryD1, memoryDb, sqlite } from './helpers.ts';

describe('TOTP (RFC 6238)', () => {
  // Appendix B test vectors, SHA-1, 8 digits, secret "12345678901234567890".
  const secret = new TextEncoder().encode('12345678901234567890');
  it.each([[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130']])(
    'T = %i → %s', async (t, code) => { expect(await hotp(secret, stepAt(t * 1000), 8)).toBe(code); });

  it('base32 round-trips and matches RFC 4648', () => {
    expect(base32Encode(new TextEncoder().encode('foobar'))).toBe('MZXW6YTBOI');
    expect(new TextDecoder().decode(base32Decode('mzxw 6ytb-oi'))).toBe('foobar');
  });

  it('accepts ±1 step, refuses replays and older steps', async () => {
    const b32 = base32Encode(secret), t = 1111111111_000, s = stepAt(t);
    const code = await hotp(secret, s);
    expect(await verifyTotp(b32, code, t)).toBe(s);
    expect(await verifyTotp(b32, await hotp(secret, s - 1), t)).toBe(s - 1);
    expect(await verifyTotp(b32, await hotp(secret, s + 2), t)).toBeNull();
    expect(await verifyTotp(b32, code, t, s)).toBeNull(); // already used
    expect(await verifyTotp(b32, await hotp(secret, s + 1), t, s)).toBe(s + 1);
  });

  it('encrypts secrets bound to their account', async () => {
    const box = await encryptSecret('k', 'JBSWY3DPEHPK3PXP', 'ada');
    expect(box).not.toContain('JBSWY3DP');
    expect(await decryptSecret('k', box, 'ada')).toBe('JBSWY3DPEHPK3PXP');
    await expect(decryptSecret('k', box, 'bob')).rejects.toThrow();
    await expect(decryptSecret('other', box, 'ada')).rejects.toThrow();
  });
});

const stubNamespace = () => ({
  idFromName: () => 'id',
  get: () => new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : async () => (k === 'webhook' ? { url: null } : null)) })
});

function platform(extra: Record<string, string> = {}) {
  const raw = sqlite();
  const env = { DB: memoryD1(raw), SITES: stubNamespace(), MARKET: stubNamespace(), DIRECTORY: stubNamespace(), DASHBOARD_ORIGIN: 'https://dash.test', DEV_MODE: '1', TOTP_KEY: 'test-key', ...extra } as any;
  const db = memoryDb(raw), owners = new Owners(db);
  const login = async (email: string) => owners.createSession((await owners.ownerFor(email)).id);
  const call = async (token: string | null, method: string, path: string, body?: unknown, cookies = '') => {
    const r = await worker.fetch(new Request(`https://api.test${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { cookie: `${token ? `__Host-pw_session=${token}` : ''}${cookies ? `; ${cookies}` : ''}`, 'x-pagewatt': 'dashboard', 'cf-ipcountry': 'FR' }
    }), env);
    const text = await r.text();
    let data: any = text;
    try { data = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, data, cookies: r.headers.getSetCookie?.() ?? [] };
  };
  /** Turns 2FA on for a session; returns the secret, the recovery codes and the step used. */
  const enroll = async (token: string) => {
    const setup = await call(token, 'POST', '/v1/me/security/2fa/setup');
    const secret: string = setup.data.secret;
    const step = stepAt(Date.now());
    const on = await call(token, 'POST', '/v1/me/security/2fa/enable', { code: await hotp(base32Decode(secret), step) });
    expect(on.status).toBe(200);
    return { secret, codes: on.data.recoveryCodes as string[], step };
  };
  /** First factor by email link: the session cookie it sets. */
  const emailLogin = async (email: string, cookies = '') => {
    raw.exec('DELETE FROM login_links'); // one link a minute in production
    const link = await owners.createLoginLink(email) as { token: string };
    const r = await call(null, 'POST', '/v1/auth/email/verify', { token: link.token }, cookies);
    return { ...r, token: /__Host-pw_session=([^;]*)/.exec(r.cookies.join('\n'))![1]! };
  };
  return { raw, env, db, owners, login, call, enroll, emailLogin };
}
const codeAt = (secret: string, step: number) => hotp(base32Decode(secret), step);

describe('two-factor authentication', () => {
  it('enrolls with a QR URI, stores the secret encrypted and the recovery codes hashed', async () => {
    const p = platform();
    const t = await p.login('ada@example.org');
    const setup = await p.call(t, 'POST', '/v1/me/security/2fa/setup');
    expect(setup.data.uri).toMatch(/^otpauth:\/\/totp\/PageWatt%3Aada%40example\.org\?secret=[A-Z2-7]{32}&issuer=PageWatt/);
    expect((await p.call(t, 'POST', '/v1/me/security/2fa/enable', { code: '000000' })).status).toBe(400);
    const { secret, codes } = await (async () => {
      const on = await p.call(t, 'POST', '/v1/me/security/2fa/enable', { code: await codeAt(setup.data.secret, stepAt(Date.now())) });
      return { secret: setup.data.secret as string, codes: on.data.recoveryCodes as string[] };
    })();
    expect(codes).toHaveLength(10);
    const row = await p.db.first<any>('SELECT totp_secret, totp_enabled FROM owners WHERE email = ?', 'ada@example.org');
    expect(row.totp_enabled).toBe(1);
    expect(row.totp_secret).not.toContain(secret);
    const stored = await p.db.all<{ hash: string }>('SELECT hash FROM recovery_codes');
    expect(stored).toHaveLength(10);
    expect(stored.some(s => codes.some(c => s.hash.includes(c)))).toBe(false);
    expect((await p.db.all<{ action: string }>('SELECT action FROM audit')).map(a => a.action)).toEqual(expect.arrayContaining(['2fa.enable', '2fa.failed']));
    expect((await p.call(t, 'GET', '/v1/me/security')).data).toMatchObject({ enabled: true, recoveryLeft: 10 });
  });

  it('login: a pending session can only verify; a code gives a full session; replays are refused', async () => {
    const p = platform();
    const { secret, step } = await p.enroll(await p.login('ada@example.org'));
    const first = await p.emailLogin('ada@example.org');
    expect(first.data.twoFactor).toBe(true);
    const pending = first.token;
    // Pending: nothing but the verify endpoint.
    for (const path of ['/v1/me', '/v1/me/org', '/v1/me/security', '/v1/me/sessions', '/v1/me/money', '/v1/me/buyer', '/v1/me/fleet'])
      expect((await p.call(pending, 'GET', path)).status).toBe(401);
    // Nor fleet tokens, nor pairing a device.
    expect((await p.call(pending, 'POST', '/v1/me/fleet/token', { device: 'd', contributor: 'contributor-key-0001' })).status).toBe(401);
    expect((await p.call(pending, 'POST', '/v1/me/fleet/devices/dev1/secret')).status).toBe(401);
    expect((await p.call(pending, 'GET', '/v1/auth/2fa')).data).toEqual({ pending: true, email: 'ada@example.org' });
    // The step used to enroll can't be used again.
    expect((await p.call(pending, 'POST', '/v1/auth/2fa', { code: await codeAt(secret, step) })).status).toBe(400);
    const ok = await p.call(pending, 'POST', '/v1/auth/2fa', { code: await codeAt(secret, step + 1), trust: true });
    expect(ok.status).toBe(200);
    const full = /__Host-pw_session=([^;]*)/.exec(ok.cookies.join('\n'))![1]!;
    const trust = /__Host-pw_trust=([^;]*)/.exec(ok.cookies.join('\n'))![1]!;
    expect((await p.call(full, 'GET', '/v1/me')).data.twoFactor).toBe(true);
    expect((await p.call(pending, 'GET', '/v1/me')).status).toBe(401); // the pending session is gone
    // Replay of the same code on another login.
    const again = await p.emailLogin('ada@example.org');
    expect((await p.call(again.token, 'POST', '/v1/auth/2fa', { code: await codeAt(secret, step + 1) })).status).toBe(400);
    // A trusted device skips the code; forgetting it brings the code back.
    const trusted = await p.emailLogin('ada@example.org', `__Host-pw_trust=${trust}`);
    expect(trusted.data.twoFactor).toBe(false);
    const list = (await p.call(full, 'GET', '/v1/me/security')).data.trusted;
    expect(list).toHaveLength(1);
    expect((await p.call(full, 'DELETE', `/v1/me/security/trusted/${list[0].id}`)).status).toBe(200);
    expect((await p.emailLogin('ada@example.org', `__Host-pw_trust=${trust}`)).data.twoFactor).toBe(true);
  });

  it('recovery codes work once', async () => {
    const p = platform();
    const { codes } = await p.enroll(await p.login('ada@example.org'));
    const a = await p.emailLogin('ada@example.org');
    expect((await p.call(a.token, 'POST', '/v1/auth/2fa', { code: codes[0]!.toUpperCase() })).status).toBe(200);
    const b = await p.emailLogin('ada@example.org');
    expect((await p.call(b.token, 'POST', '/v1/auth/2fa', { code: codes[0] })).status).toBe(400);
    expect((await p.call(b.token, 'POST', '/v1/auth/2fa', { code: codes[1] })).data.recoveryLeft).toBe(8);
    expect((await p.db.all<{ action: string }>(`SELECT action FROM audit WHERE action = '2fa.recovery_used'`)).length).toBe(2);
  });

  it('locks after 5 wrong codes in 10 minutes', async () => {
    const p = platform();
    const { secret, step } = await p.enroll(await p.login('ada@example.org'));
    const l = await p.emailLogin('ada@example.org');
    for (let i = 0; i < 5; i++) expect((await p.call(l.token, 'POST', '/v1/auth/2fa', { code: '000000' })).status).toBe(400);
    const locked = await p.call(l.token, 'POST', '/v1/auth/2fa', { code: await codeAt(secret, step + 1) });
    expect(locked.status).toBe(429);
    expect(locked.data.error).toMatch(/Try again in \d+ minute/);
  });

  it('disable needs a code', async () => {
    const p = platform();
    const t = await p.login('ada@example.org');
    const { secret, step } = await p.enroll(t);
    expect((await p.call(t, 'POST', '/v1/me/security/2fa/disable', { code: '123456' })).status).toBe(400);
    expect((await p.call(t, 'POST', '/v1/me/security/2fa/disable', { code: await codeAt(secret, step + 1) })).status).toBe(200);
    expect((await p.call(t, 'GET', '/v1/me/security')).data.enabled).toBe(false);
  });
});

describe('organization 2FA policy', () => {
  async function team(extra: Record<string, string> = {}) {
    const p = platform(extra);
    const owner = await p.login('owner@acme.test');
    const org = (await p.call(owner, 'POST', '/v1/me/orgs', { name: 'Acme' })).data.id as string;
    const bobId = (await p.owners.ownerFor('bob@acme.test')).id;
    p.raw.prepare('INSERT INTO members (org, owner, role, created) VALUES (?, ?, ?, ?)').run(org, bobId, 'developer', Date.now());
    const bob = await p.login('bob@acme.test');
    await p.call(bob, 'POST', `/v1/me/orgs/${org}/switch`);
    return { ...p, owner, org, bob, bobId };
  }

  it('an owner without 2FA cannot require it (no self lock-out)', async () => {
    const p = await team();
    const r = await p.call(p.owner, 'PUT', '/v1/me/org/2fa', { require: true, graceDays: 0 });
    expect(r.status).toBe(409);
  });

  it('members without 2FA are restricted to enrolling after the grace period, and the member list shows 2FA', async () => {
    const p = await team();
    await p.enroll(p.owner);
    expect((await p.call(p.owner, 'PUT', '/v1/me/org/2fa', { require: true, graceDays: 7 })).status).toBe(200);
    // In the grace period: works, with a deadline.
    const me = await p.call(p.bob, 'GET', '/v1/me');
    expect(me.data.restricted).toBeNull();
    expect(me.data.graceUntil).toBeGreaterThan(Date.now() + 6 * 864e5);
    // Grace over.
    p.raw.prepare('UPDATE orgs SET require_2fa_grace = 0 WHERE id = ?').run(p.org);
    expect((await p.call(p.bob, 'GET', '/v1/me')).data.restricted).toBe('enroll');
    const blocked = await p.call(p.bob, 'POST', '/v1/me/sites', { domain: 'acme.test' });
    expect(blocked.status).toBe(403);
    expect(blocked.data.code).toBe('two_factor_required');
    // The private fleet too: no tokens, no pairing, no page.
    for (const [m, path] of [['GET', '/v1/me/fleet'], ['POST', '/v1/me/fleet/token'], ['POST', '/v1/me/fleet/devices/dev1/secret']] as const)
      expect((await p.call(p.bob, m, path, m === 'POST' ? {} : undefined)).data.code).toBe('two_factor_required');
    expect((await p.call(p.bob, 'GET', '/v1/me/org')).status).toBe(200);
    // Bob can't turn 2FA off later while the policy is on; enrolling lifts the restriction.
    await p.enroll(p.bob);
    expect((await p.call(p.bob, 'GET', '/v1/me')).data.restricted).toBeNull();
    expect((await p.call(p.bob, 'POST', '/v1/me/security/2fa/disable', { code: '123456' })).status).toBe(409);
    const org = (await p.call(p.owner, 'GET', '/v1/me/org')).data;
    expect(org.security).toMatchObject({ require2fa: true });
    expect(org.members.every((m: any) => m.twoFactor)).toBe(true);
    expect((await p.db.all<{ action: string }>(`SELECT action FROM audit WHERE org = ? AND action = 'org.2fa_policy'`, p.org)).length).toBe(1);
  });

  it('an owner can reset a member\'s 2FA (they must enroll again), but not a protected account\'s', async () => {
    const p = await team();
    await p.enroll(p.owner);
    await p.enroll(p.bob);
    expect((await p.call(p.bob, 'POST', `/v1/me/org/members/${p.bobId}/2fa-reset`)).status).toBe(403); // developer
    expect((await p.call(p.owner, 'POST', `/v1/me/org/members/${p.bobId}/2fa-reset`)).status).toBe(200);
    expect((await p.call(p.bob, 'GET', '/v1/me')).status).toBe(401); // sessions ended
    const next = await p.emailLogin('bob@acme.test');
    expect(next.data.twoFactor).toBe(false);
    expect((await p.call(next.token, 'GET', '/v1/me')).data.restricted).toBe('enroll');

    const q = await team({ PROTECTED_ACCOUNTS: '' });
    q.env.PROTECTED_ACCOUNTS = q.bobId;
    p.raw; // (other platform)
    q.raw.prepare(`UPDATE members SET role = 'owner' WHERE owner = ?`).run(q.bobId);
    expect((await q.call(q.owner, 'POST', `/v1/me/org/members/${q.bobId}/2fa-reset`)).data.error).toBe('This account is protected by the platform.');
    expect((await q.call(q.owner, 'DELETE', `/v1/me/org/members/${q.bobId}`)).status).toBe(403);
    expect((await q.call(q.owner, 'PUT', `/v1/me/org/members/${q.bobId}`, { role: 'admin' })).status).toBe(403);
  });
});

describe('deletion', () => {
  it('refuses protected accounts and organizations they own', async () => {
    const p = platform();
    const t = await p.login('founder@pagewatt.test');
    const id = (await p.owners.ownerFor('founder@pagewatt.test')).id;
    p.env.PROTECTED_ACCOUNTS = ` other, ${id} `;
    const r = await p.call(t, 'POST', '/v1/me/account/delete', { confirm: 'founder@pagewatt.test' });
    expect(r.status).toBe(403);
    expect(r.data.error).toBe('This account is protected by the platform.');
    await p.call(t, 'POST', '/v1/me/orgs', { name: 'PageWatt' });
    expect((await p.call(t, 'POST', '/v1/me/org/delete', { confirm: 'PageWatt' })).status).toBe(403);
    expect((await p.call(t, 'GET', '/v1/me/org/deletion')).data.protected).toBe(true);
  });

  it('blocks organization deletion while money is in flight', async () => {
    const p = platform();
    const t = await p.login('ada@example.org');
    const org = (await p.call(t, 'POST', '/v1/me/orgs', { name: 'Acme' })).data.id;
    p.raw.prepare('INSERT INTO usage (hour, bid, seller, payer, payee, work, amount, fee) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(1, 'b', 's', org, null, 1, 2_000_000_000, 0);
    p.raw.prepare(`INSERT INTO disputes (id, charge, payer, reason, state, created) VALUES ('d', 'c', ?, 'x', 'open', 1)`).run(org);
    const plan = await p.call(t, 'GET', '/v1/me/org/deletion');
    expect(plan.data.blockers.map((b: any) => b.what).join(' ')).toMatch(/Unbilled usage: \$2\.00.*open dispute/);
    const r = await p.call(t, 'POST', '/v1/me/org/delete', { confirm: 'Acme' });
    expect(r.status).toBe(409);
    expect(r.data.blockers.length).toBe(2);
  });

  it('needs the name and a 2FA code, soft-deletes, restores, then purges after 30 days with tombstones', async () => {
    const p = platform();
    const t = await p.login('ada@example.org');
    const org = (await p.call(t, 'POST', '/v1/me/orgs', { name: 'Acme' })).data.id;
    const { secret, step } = await p.enroll(t);
    p.raw.prepare(`INSERT INTO sites (id, owner, org, domain, verify_token, verified, created) VALUES ('acme', 'x', ?, 'acme.test', 't', 1, 1)`).run(org);
    p.raw.prepare(`INSERT INTO charges (id, payer, cents, state, created) VALUES ('c1', ?, 100, 'succeeded', 1)`).run(org);
    p.raw.prepare('INSERT INTO usage (hour, bid, seller, payer, payee, work, amount, fee) VALUES (1, ?, ?, ?, ?, 1, ?, 0)').run('b', 's', org, null, 1_000_000_000);
    // A private fleet: settings, a device with a pairing secret, a wrapped key.
    p.raw.prepare(`INSERT INTO fleet_settings (org, site, updated) VALUES (?, 'fleet-0123456789abcdef', 1)`).run(org);
    p.raw.prepare(`INSERT INTO fleet_devices (id, org, owner, label, public_key, contributor, created, secret) VALUES ('dev1', ?, 'x', 'Laptop', '{}', 'c', 1, 'h')`).run(org);
    p.raw.prepare(`INSERT INTO fleet_keys (org, version, device, epk, wrapped, created, created_by) VALUES (?, 1, 'dev1', 'e', 'w', 1, 'x')`).run(org);
    expect((await p.call(t, 'POST', '/v1/me/org/delete', { confirm: 'acme', code: await codeAt(secret, step + 1) })).status).toBe(400);
    expect((await p.call(t, 'POST', '/v1/me/org/delete', { confirm: 'Acme' })).status).toBe(400); // code missing
    expect((await p.call(t, 'POST', '/v1/me/org/delete', { confirm: 'Acme', code: await codeAt(secret, step + 1) })).status).toBe(200);
    expect((await p.call(t, 'GET', '/v1/me/orgs')).data.orgs.map((o: any) => o.name)).not.toContain('Acme');
    expect(await p.owners.verifiedSite('acme')).toBeNull();
    // Restore during the grace period.
    expect((await p.call(t, 'GET', '/v1/me/account/deleted-orgs')).data.orgs).toHaveLength(1);
    expect((await p.call(t, 'POST', `/v1/me/account/deleted-orgs/${org}/restore`)).status).toBe(200);
    expect(await p.owners.verifiedSite('acme')).not.toBeNull();
    // Delete again, then purge: nothing before 30 days, everything after, money rows anonymized.
    expect((await p.call(t, 'POST', `/v1/me/orgs/${org}/switch`)).status).toBe(200);
    expect((await p.call(t, 'POST', '/v1/me/org/delete', { confirm: 'Acme', code: await codeAt(secret, step - 1 + 3) })).status).toBe(400); // outside the window
    p.raw.prepare('UPDATE orgs SET deleted_at = ? WHERE id = ?').run(Date.now() - (GRACE_DAYS - 1) * 864e5, org);
    // The hourly run also erases expired login links and sessions, and keeps the current ones.
    const old = Date.now() - 2 * 864e5, live = (await p.db.first<{ n: number }>('SELECT count(*) n FROM sessions'))!.n;
    p.raw.prepare('INSERT INTO login_links (hash, email, created, expires) VALUES (?, ?, ?, ?)').run('old-link', 'someone@example.org', old, old);
    p.raw.prepare('INSERT INTO sessions (hash, owner, expires) VALUES (?, ?, ?)').run('old-session', 'x', old);
    expect(await purgeDeleted(p.env)).toEqual({ orgs: 0, accounts: 0 });
    expect(await p.db.first('SELECT 1 FROM login_links WHERE hash = ?', 'old-link')).toBeNull();
    expect((await p.db.first<{ n: number }>('SELECT count(*) n FROM sessions'))!.n).toBe(live);
    p.raw.prepare('UPDATE orgs SET deleted_at = ? WHERE id = ?').run(Date.now() - (GRACE_DAYS + 1) * 864e5, org);
    expect(await purgeDeleted(p.env)).toEqual({ orgs: 1, accounts: 0 });
    const ts = await tombstone(org);
    expect(await p.db.first('SELECT 1 FROM orgs WHERE id = ?', org)).toBeNull();
    expect(await p.db.first('SELECT 1 FROM sites WHERE id = ?', 'acme')).toBeNull();
    expect(await p.db.first('SELECT 1 FROM audit WHERE org = ?', org)).toBeNull();
    for (const t of ['fleet_settings', 'fleet_devices', 'fleet_keys']) expect(await p.db.first(`SELECT 1 FROM ${t} WHERE org = ?`, org)).toBeNull();
    expect(await p.db.first<any>('SELECT payer FROM charges WHERE id = ?', 'c1')).toEqual({ payer: ts });
    expect(await p.db.first<any>('SELECT payer FROM usage')).toEqual({ payer: ts });
  });

  it('purges in small batches', async () => {
    const p = platform();
    const old = Date.now() - (GRACE_DAYS + 1) * 864e5;
    for (let i = 0; i < 5; i++) p.raw.prepare('INSERT INTO orgs (id, name, personal, created, deleted_at) VALUES (?, ?, 0, 1, ?)').run(`o${i}`, `O${i}`, old);
    expect((await purgeDeleted(p.env)).orgs).toBe(2);
    expect((await purgeDeleted(p.env)).orgs).toBe(2);
    expect((await purgeDeleted(p.env)).orgs).toBe(1);
  });

  it('account deletion: last-owner rule, leave others, restore by logging in, purge the email', async () => {
    const p = platform();
    const ada = await p.login('ada@example.org');
    const adaId = (await p.owners.ownerFor('ada@example.org')).id;
    const team = (await p.call(ada, 'POST', '/v1/me/orgs', { name: 'Team' })).data.id;
    const bobId = (await p.owners.ownerFor('bob@example.org')).id;
    p.raw.prepare(`INSERT INTO members (org, owner, role, created) VALUES (?, ?, 'viewer', 1)`).run(team, bobId);
    expect((await p.call(ada, 'POST', '/v1/me/account/delete', { confirm: 'wrong@example.org' })).status).toBe(400);
    const blocked = await p.call(ada, 'POST', '/v1/me/account/delete', { confirm: 'ada@example.org' });
    expect(blocked.status).toBe(409);
    expect(blocked.data.blockers[0].what).toMatch(/only owner of "Team"/);
    // Make bob owner: now ada leaves Team, and her personal organization goes with the account.
    p.raw.prepare(`UPDATE members SET role = 'owner' WHERE owner = ?`).run(bobId);
    const plan = (await p.call(ada, 'GET', '/v1/me/account/deletion')).data;
    expect(plan.leave.map((o: any) => o.name)).toEqual(['Team']);
    expect(plan.delete).toHaveLength(1);
    // Ada enrolled a device in Team's private fleet.
    p.raw.prepare(`INSERT INTO fleet_devices (id, org, owner, label, public_key, contributor, created) VALUES ('ada-dev', ?, ?, 'Ada laptop', '{}', 'c', 1)`).run(team, adaId);
    p.raw.prepare(`INSERT INTO fleet_keys (org, version, device, epk, wrapped, created, created_by) VALUES (?, 1, 'ada-dev', 'e', 'w', 1, ?)`).run(team, bobId);
    const exported = await p.call(ada, 'GET', '/v1/me/account/export');
    expect(exported.data.account.email).toBe('ada@example.org');
    expect(exported.data.organizations.find((o: any) => o.id === team).fleet.devices).toEqual([expect.objectContaining({ id: 'ada-dev', label: 'Ada laptop', mine: 1 })]);
    expect(exported.data.organizations.length).toBe(2);
    expect((await p.call(ada, 'POST', '/v1/me/account/delete', { confirm: 'ADA@example.org' })).status).toBe(200);
    expect((await p.call(ada, 'GET', '/v1/me')).status).toBe(401);
    expect(await p.db.first('SELECT 1 FROM members WHERE org = ? AND owner = ?', team, adaId)).toBeNull();
    // Logging in restores the account and the personal organization.
    const back = await p.emailLogin('ada@example.org');
    expect(back.data.restored).toBe(true);
    expect((await p.call(back.token, 'GET', '/v1/me')).data.org.personal).toBe(true);
    // Delete again and let the grace period pass.
    expect((await p.call(back.token, 'POST', '/v1/me/account/delete', { confirm: 'ada@example.org' })).status).toBe(200);
    p.raw.prepare('UPDATE owners SET deleted_at = ? WHERE id = ?').run(Date.now() - (GRACE_DAYS + 1) * 864e5, adaId);
    p.raw.prepare('UPDATE orgs SET deleted_at = ? WHERE deleted_with = ?').run(Date.now() - (GRACE_DAYS + 1) * 864e5, adaId);
    expect(await purgeDeleted(p.env)).toEqual({ orgs: 1, accounts: 1 });
    expect(await p.db.first('SELECT 1 FROM owners WHERE email = ?', 'ada@example.org')).toBeNull();
    expect(await p.db.first('SELECT 1 FROM fleet_devices WHERE owner = ?', adaId)).toBeNull();
    expect(await p.db.first('SELECT 1 FROM fleet_keys WHERE device = ?', 'ada-dev')).toBeNull();
    expect(await p.db.first('SELECT 1 FROM audit WHERE actor_email = ?', 'ada@example.org')).toBeNull();
  });
});
