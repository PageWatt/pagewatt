// Private fleet (SPEC §6.5): an organization's members lend their own devices to its private jobs.
//
// Control plane here, data plane end-to-end encrypted (mode 1) or inside the customer's network (mode 2):
// - Fleet tokens: short-lived (15 min), HMAC-signed by the platform, issued from a dashboard session to a
//   member's enrolled device, bound to that device and to the runner's local key. Leases of private work
//   need one; anonymous visitors and other organizations' members never get private tasks (queue.ts canLease).
// - Keys: the platform stores device public keys and the data key wrapped per device. It never sees the
//   plain key: wrapping happens in an admin's browser (@pagewatt/fleet).
//
// Member routes (session, current organization, can()):
//   GET    /v1/me/fleet                          settings, devices, jobs, online now, throughput
//   POST   /v1/me/fleet/devices                  enroll this device {label, publicKey, contributor, wrapped?}   fleet.enroll
//   GET    /v1/me/fleet/devices/:id/keys         wrapped keys for one's own device                             fleet.enroll
//   POST   /v1/me/fleet/devices/:id/keys         approve a device: {wraps: WrappedKey[]}                       fleet.admin
//   DELETE /v1/me/fleet/devices/:id              remove (own device, or any as admin); key rotation becomes due
//   POST   /v1/me/fleet/rotate                   {version, wraps: [{device, epk, wrapped}]} for every active device fleet.admin
//   POST   /v1/me/fleet/token                    {device, contributor} → {token, expires}                     fleet.enroll
//   POST   /v1/me/fleet/devices/:id/secret       pair a device enrolled for another app (overnight) → {secret}  own device
//   PUT    /v1/me/fleet/settings                 {idle: idle|sell, usdPerHour?, auto?, maxUsdPerHour?}   fleet.admin
//   GET    /v1/me/fleet/jobs[/:id[/results|/duplicates]] fleet.view;  POST /v1/me/fleet/jobs {spec, inputs}           fleet.jobs
//   POST   /v1/me/fleet/jobs/:id/(pause|resume|cancel)                                                       fleet.jobs
// Device routes (Authorization: Fleet <token>): POST /v1/fleet/lease, POST /v1/fleet/submit, POST /v1/fleet/keys
// (this device's wrapped keys + the idle choice). POST /v1/fleet/token {device, contributor, secret}: a paired
// device (overnight app, no dashboard session) trades its refresh secret for a fleet token.

import { sellProblem } from './pay.ts';
import { syncSeller } from './direct-routes.ts';
import type { CreateJobRequest, LeaseRequest, LeaseResponse, SubmitRequest } from '@pagewatt/spec';
import { deviceId, isPublicDeviceKey, isWrappedKey, type WrappedKey } from '@pagewatt/fleet/crypto';
import type { Db } from './db.ts';
import { sha256 } from './db.ts';
import { body, fail, json, type Env } from './http.ts';
import { can, denied, type Action } from './iam.ts';
import type { Me } from './owners.ts';
import { allows, desktopSettings, deviceLabel, heartbeat, LABEL_RULE, ONLINE_MS, pairRoutes, readSettings } from './desktop.ts';

export const FLEET_TOKEN_TTL_MS = 15 * 60_000;
const KEY = /^[A-Za-z0-9_-]{16,64}$/;
const DEVICE_ID = /^[A-Za-z0-9_-]{22}$/;

// ---- Tokens ----

export interface FleetClaims { org: string; owner: string; device: string; /** sha256 of the runner's contributor key */ ck: string; exp: number }

const b64url = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b instanceof Uint8Array ? b : new Uint8Array(b)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const hmacKey = (secret: string) => crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

export async function issueFleetToken(secret: string, c: Omit<FleetClaims, 'exp'>, now = Date.now()): Promise<{ token: string; expires: number }> {
  const claims: FleetClaims = { ...c, exp: now + FLEET_TOKEN_TTL_MS };
  const payload = b64url(new TextEncoder().encode(JSON.stringify(claims)));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), new TextEncoder().encode(`fleet.v1.${payload}`));
  return { token: `fleet.v1.${payload}.${b64url(sig)}`, expires: claims.exp };
}

/** The token's claims if it is genuine, unexpired and bound to this contributor key; else null. */
export async function verifyFleetToken(secret: string, token: string, contributor: string, now = Date.now()): Promise<FleetClaims | null> {
  const m = /^fleet\.v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(token);
  if (!m) return null;
  try {
    const ok = await crypto.subtle.verify('HMAC', await hmacKey(secret), fromB64url(m[2]!), new TextEncoder().encode(`fleet.v1.${m[1]}`));
    if (!ok) return null;
    const c = JSON.parse(new TextDecoder().decode(fromB64url(m[1]!))) as FleetClaims;
    if (typeof c.exp !== 'number' || c.exp <= now) return null;
    if (c.ck !== await sha256(contributor)) return null;
    return c;
  } catch { return null; }
}

/** The fleet's pseudo site id: its queue's name, and the seller id when it sells idle capacity. */
export async function fleetSite(org: string) { return `fleet-${(await sha256(`fleet|${org}`)).slice(0, 16)}`; }

// ---- Storage ----

export interface DeviceRow { id: string; org: string; owner: string; label: string; public_key: string; contributor: string; created: number; revoked: number | null; secret?: string | null;
  /** browser (dashboard, overnight app) or desktop (desktop.ts) */ kind?: string; settings?: string | null; seen?: number | null; status?: string | null }
export interface Settings { org: string; site: string; idle: 'idle' | 'sell'; key_version: number; rotate: number }

export class Fleet {
  constructor(private db: Db, private now: () => number = Date.now) {}

  async settings(org: string): Promise<Settings> {
    const row = await this.db.first<Settings>('SELECT org, site, idle, key_version, rotate FROM fleet_settings WHERE org = ?', org);
    if (row) return row;
    return { org, site: await fleetSite(org), idle: 'idle', key_version: 0, rotate: 0 };
  }
  private async save(s: Settings) {
    await this.db.run(`INSERT INTO fleet_settings (org, site, idle, key_version, rotate, updated) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (org) DO UPDATE SET idle = excluded.idle, key_version = excluded.key_version, rotate = excluded.rotate, updated = excluded.updated`,
      s.org, s.site, s.idle, s.key_version, s.rotate, this.now());
  }
  async setIdle(org: string, idle: Settings['idle']) { await this.save({ ...await this.settings(org), idle }); }
  /** Organization of a fleet site id (for market payouts). */
  async orgOfSite(site: string) { return (await this.db.first<{ org: string }>('SELECT org FROM fleet_settings WHERE site = ?', site))?.org ?? null; }

  devices(org: string) { return this.db.all<DeviceRow>('SELECT * FROM fleet_devices WHERE org = ? AND revoked IS NULL ORDER BY created', org); }
  device(id: string) { return this.db.first<DeviceRow>('SELECT * FROM fleet_devices WHERE id = ?', id); }
  /**
   * A device may work only while its enrollment holds: not removed, its member still in the organization,
   * neither deleted, and the member not locked out by the organization's 2FA policy (grace over, or a 2FA
   * reset pending). Paired devices have no session, so the policy gate is applied here too.
   */
  async allowed(id: string, org: string): Promise<boolean> {
    const r = await this.db.first<{ totp_enabled: number | null; totp_reset: number | null; require_2fa: number | null; require_2fa_since: number | null; require_2fa_grace: number | null; joined: number }>(
      `SELECT o.totp_enabled, o.totp_reset, g.require_2fa, g.require_2fa_since, g.require_2fa_grace, m.created AS joined
         FROM fleet_devices d JOIN members m ON m.org = d.org AND m.owner = d.owner JOIN orgs g ON g.id = d.org JOIN owners o ON o.id = d.owner
        WHERE d.id = ? AND d.org = ? AND d.revoked IS NULL AND g.deleted_at IS NULL AND o.deleted_at IS NULL`, id, org);
    if (!r) return false;
    if (r.totp_enabled) return true;
    if (r.totp_reset) return false;
    return !r.require_2fa || this.now() < Math.max(r.require_2fa_since ?? 0, r.joined ?? 0) + (r.require_2fa_grace ?? 0) * 864e5;
  }
  /** Stores the sha256 of a paired device's refresh secret (replacing any earlier one). */
  async setSecret(id: string, hash: string) { await this.db.run('UPDATE fleet_devices SET secret = ? WHERE id = ?', hash, id); }

  /**
   * Enrolls a device. The first device of an organization, enrolled by an admin, may bring the first
   * wrapped key (version 1): its browser just made the organization's key. Others wait for approval.
   */
  async enroll(me: Me, d: { id: string; label: string; publicKey: JsonWebKey; contributor: string }, first?: WrappedKey): Promise<{ keyVersion: number; approved: boolean } | { error: string }> {
    const existing = await this.device(d.id);
    if (existing && (existing.org !== me.org || existing.owner !== me.id)) return { error: 'This device key is enrolled elsewhere.' };
    const s = await this.settings(me.org);
    const ck = await sha256(d.contributor);
    const stmts: Array<[string, ...Array<string | number | null>]> = [[
      `INSERT INTO fleet_devices (id, org, owner, label, public_key, contributor, created) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET label = excluded.label, contributor = excluded.contributor, revoked = NULL`,
      d.id, me.org, me.id, d.label.slice(0, 60), JSON.stringify(d.publicKey), ck, this.now()]];
    let version = s.key_version;
    if (first) {
      if (s.key_version !== 0) return { error: 'Your organization already has a key: ask an admin to approve this device.' };
      if (!can(me, 'fleet.admin') || first.version !== 1) return { error: 'Only an admin creates the organization key (version 1).' };
      version = 1;
      stmts.push(['INSERT INTO fleet_keys (org, version, device, epk, wrapped, created, created_by) VALUES (?, 1, ?, ?, ?, ?, ?)', me.org, d.id, JSON.stringify(first.epk), first.wrapped, this.now(), me.id]);
      stmts.push([`INSERT INTO fleet_settings (org, site, idle, key_version, rotate, updated) VALUES (?, ?, ?, 1, 0, ?)
        ON CONFLICT (org) DO UPDATE SET key_version = 1, updated = excluded.updated`, me.org, s.site, s.idle, this.now()]);
    }
    await this.db.batch(stmts);
    return { keyVersion: version, approved: version > 0 && !!(await this.wrapped(me.org, d.id)).find(w => w.version === version) };
  }

  async wrapped(org: string, device: string): Promise<WrappedKey[]> {
    return (await this.db.all<{ version: number; epk: string; wrapped: string }>('SELECT version, epk, wrapped FROM fleet_keys WHERE org = ? AND device = ? ORDER BY version', org, device))
      .map(r => ({ version: r.version, epk: JSON.parse(r.epk), wrapped: r.wrapped }));
  }

  /** Stores wrapped keys for one active device (approval by an admin's browser). Versions up to the current one. */
  async addWraps(org: string, device: string, wraps: WrappedKey[], by: string): Promise<string | null> {
    const d = await this.device(device);
    if (!d || d.org !== org || d.revoked) return 'device not found';
    const s = await this.settings(org);
    if (wraps.some(w => w.version > s.key_version)) return 'unknown key version';
    await this.db.batch(wraps.map(w => ['INSERT OR REPLACE INTO fleet_keys (org, version, device, epk, wrapped, created, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
      org, w.version, device, JSON.stringify(w.epk), w.wrapped, this.now(), by]));
    return null;
  }

  /** Removes a device: it gets no more tokens, and a key rotation becomes due (its old wraps stay useless for new data). */
  async revoke(org: string, device: string) {
    const s = await this.settings(org);
    await this.db.batch([
      ['UPDATE fleet_devices SET revoked = ? WHERE id = ? AND org = ?', this.now(), device, org],
      [`INSERT INTO fleet_settings (org, site, idle, key_version, rotate, updated) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (org) DO UPDATE SET rotate = excluded.rotate, updated = excluded.updated`, org, s.site, s.idle, s.key_version, s.key_version > 0 ? 1 : 0, this.now()]
    ]);
  }

  /** A new key version, wrapped for every active device. Old versions stay (old ciphertext), revoked devices get nothing new. */
  async rotate(org: string, version: number, wraps: Array<WrappedKey & { device: string }>, by: string): Promise<string | null> {
    const s = await this.settings(org);
    if (version !== s.key_version + 1) return `version: ${s.key_version + 1}`;
    const active = new Set((await this.devices(org)).map(d => d.id));
    const covered = new Set(wraps.map(w => w.device));
    if (wraps.some(w => w.version !== version || !active.has(w.device)) || [...active].some(d => !covered.has(d))) return 'wraps: one per active device, all of this version';
    await this.db.batch([
      ...wraps.map(w => ['INSERT INTO fleet_keys (org, version, device, epk, wrapped, created, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
        org, version, w.device, JSON.stringify(w.epk), w.wrapped, this.now(), by] as [string, ...Array<string | number | null>]),
      [`INSERT INTO fleet_settings (org, site, idle, key_version, rotate, updated) VALUES (?, ?, ?, ?, 0, ?)
        ON CONFLICT (org) DO UPDATE SET key_version = excluded.key_version, rotate = 0, updated = excluded.updated`, org, s.site, s.idle, version, this.now()]
    ]);
    return null;
  }
}

// ---- Routes ----

const queue = (env: Env, id: string) => env.SITES.get(env.SITES.idFromName(id));

/** Devices known not to be revoked, cached a minute per isolate (one D1 read per device per minute at most). */
const activeCache = new Map<string, { ok: boolean; until: number }>();
async function deviceActive(fleet: Fleet, id: string, org: string) {
  const hit = activeCache.get(id);
  if (hit && hit.until > Date.now()) return hit.ok;
  const ok = await fleet.allowed(id, org);
  activeCache.set(id, { ok, until: Date.now() + 60_000 });
  return ok;
}

async function fleetQueue(env: Env, org: string) {
  const site = await fleetSite(org);
  const q = queue(env, site);
  await q.setFleet(site, org);
  return { site, q };
}

export interface IdleWork {
  /** Open-level market work the fleet site won (when the organization sells idle capacity). */
  market(r: LeaseRequest): Promise<LeaseResponse | null>;
  /** Other sites' open jobs (desktop workers), paid in exchange credits to `via`. */
  exchange(r: LeaseRequest, via: string): Promise<LeaseResponse | null>;
}

/** POST /v1/fleet/lease and /v1/fleet/submit. */
export async function fleetDeviceRoutes(req: Request, env: Env, db: Db | null, parts: string[], idle: IdleWork): Promise<Response> {
  if (!env.FLEET_SECRET || !db) return fail(501, 'The private fleet is not enabled on this platform.');
  // Desktop workers pair without a session (desktop.ts).
  const pairing = await pairRoutes(req, env, db, parts[2] ?? '');
  if (pairing) return pairing;
  const r = await body<LeaseRequest & SubmitRequest & { device: unknown; secret?: string }>(req);
  if (!r || typeof r.contributor !== 'string' || !KEY.test(r.contributor)) return fail(400, 'contributor: invalid');
  if (parts[2] === 'token') {
    // A paired device (overnight app): its refresh secret, its contributor key and an active enrollment.
    const fleet = new Fleet(db);
    const d = typeof r.device === 'string' && DEVICE_ID.test(r.device) ? await fleet.device(r.device) : null;
    const ok = !!d && await fleet.allowed(d.id, d.org) && !!d.secret && typeof r.secret === 'string' && r.secret.length >= 32
      && await sha256(r.secret) === d.secret /* hashes of a 256-bit random secret */ && d.contributor === await sha256(r.contributor);
    if (!ok) return fail(403, 'This device is not paired (or was removed). Sign in with your organization again.');
    return json(await issueFleetToken(env.FLEET_SECRET, { org: d!.org, owner: d!.owner, device: d!.id, ck: d!.contributor }));
  }
  const token = (req.headers.get('authorization') ?? '').replace(/^Fleet /, '');
  const claims = await verifyFleetToken(env.FLEET_SECRET, token, r.contributor);
  if (!claims) return fail(401, 'Fleet token missing, expired or not for this device. Reopen the dashboard to refresh it.');
  const fleet = new Fleet(db);
  if (!(await deviceActive(fleet, claims.device, claims.org))) return fail(403, 'This device was removed from the fleet, or its member no longer may use it (left the organization, or two-factor authentication is required).');
  if (parts[2] === 'heartbeat') return heartbeat(db, fleet, claims.device, claims.org, (r as { status?: unknown }).status);
  // A desktop worker follows its settings from the dashboard (desktop.ts): paused, and which kinds of work.
  const desk = parts[2] === 'lease' ? await desktopSettings(fleet, claims.device) : null;
  if (desk) {
    if (!r.device || !Array.isArray(r.device.backends) || r.device.backends.some(b => b !== 'webgpu' && b !== 'wasm')) return fail(400, 'device.backends: webgpu and/or wasm');
    const site = await fleetSite(claims.org);
    const lr: LeaseRequest = { ...r, site };
    if (desk.paused) return json({ lease: null, retryAfter: 60, reason: 'Paused from the dashboard.' });
    if (allows(desk, 'private')) {
      const mine = await (await fleetQueue(env, claims.org)).q.lease(lr, undefined, claims.org);
      if (mine.lease !== null) return json({ ...mine, context: 'private' });
    }
    const s = await fleet.settings(claims.org);
    if (allows(desk, 'market') && s.idle === 'sell') {
      const sold = await idle.market(lr).catch(() => null);
      if (sold && sold.lease !== null) return json({ ...sold, context: 'open' });
    }
    if (allows(desk, 'exchange')) {
      const ex = await idle.exchange(lr, desk.creditSite ?? site).catch(() => null);
      if (ex && ex.lease !== null) return json({ ...ex, context: 'open' });
    }
    return json({ lease: null, retryAfter: 60, reason: 'Nothing to do right now for what this computer accepts.' });
  }
  const { site, q } = await fleetQueue(env, claims.org);

  if (parts[2] === 'lease') {
    if (!r.device || !Array.isArray(r.device.backends) || r.device.backends.some(b => b !== 'webgpu' && b !== 'wasm')) return fail(400, 'device.backends: webgpu and/or wasm');
    const lr: LeaseRequest = { ...r, site };
    const own = await q.lease(lr, undefined, claims.org);
    if (own.lease !== null) return json({ ...own, context: 'private' });
    // No private work: the organization's idle choice (default: stay idle). Open work only, never mixed:
    // the runner clears private inputs before it runs open work (context "open").
    const s = await fleet.settings(claims.org);
    const accept = Array.isArray(r.accept) ? r.accept : [];
    const other = s.idle === 'sell' && accept.includes('market') ? await idle.market(lr).catch(() => null) : null;
    if (other && other.lease !== null) return json({ ...other, context: 'open' });
    return json({ lease: null, retryAfter: s.idle === 'idle' ? 120 : 60, reason: s.idle === 'idle' ? 'No private work right now. Your organization keeps idle devices idle.' : own.reason });
  }
  if (parts[2] === 'keys') {
    // What a paired device needs before it works: its wrapped data keys and the organization's idle choice.
    const s = await fleet.settings(claims.org);
    return json({ keyVersion: s.key_version, idle: s.idle, wraps: await fleet.wrapped(claims.org, claims.device) });
  }
  if (parts[2] === 'submit') {
    if (typeof r.lease !== 'string' || !Array.isArray(r.results)) return fail(400, 'lease and results are required');
    // Open work done while idle was leased from another site's queue: its site is in the request.
    const target = typeof r.site === 'string' && r.site !== site && /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(r.site) ? r.site : site;
    return json(await queue(env, target).submit({ ...r, site: target }));
  }
  return fail(404, 'not found');
}

/** /v1/me/fleet/… for dashboard members. */
export async function fleetMemberRoutes(req: Request, env: Env, db: Db, me: Me, parts: string[]): Promise<Response> {
  const [, , , sub, id, what] = parts; // v1 me fleet sub id what
  const fleet = new Fleet(db);
  const need = (a: Action) => can(me, a) ? null : fail(403, denied(a));

  if (!sub && req.method === 'GET') {
    const no = need('fleet.view'); if (no) return no;
    const [s, devices] = await Promise.all([fleet.settings(me.org), fleet.devices(me.org)]);
    const { q } = await fleetQueue(env, me.org);
    const [stats, jobs] = await Promise.all([q.fleetStats(), q.jobs()]);
    const online = new Set(await Promise.all(stats.online.map(k => sha256(k))));
    const keyed = new Set((await db.all<{ device: string }>('SELECT device FROM fleet_keys WHERE org = ? AND version = ?', me.org, s.key_version)).map(r => r.device));
    const now = Date.now();
    const list = devices.map(d => {
      const desktop = d.kind === 'desktop', status = desktop && d.status ? JSON.parse(d.status) as { state?: string; detail?: string } : null;
      return {
        id: d.id, label: d.label, mine: d.owner === me.id, created: d.created, publicKey: JSON.parse(d.public_key), approved: keyed.has(d.id),
        kind: desktop ? 'desktop' : d.secret ? 'overnight' : 'browser',
        // A desktop worker checks in every minute, also while it waits; a browser is seen only when it takes private work.
        online: online.has(d.contributor) || (desktop && !!d.seen && now - d.seen < ONLINE_MS),
        ...(desktop ? { seen: d.seen ?? null, paused: readSettings(d.settings ?? null).paused, state: status?.state ?? null, detail: status?.detail ?? '' } : {})
      };
    });
    // Selling: the minimum (or fixed) price, automatic pricing, and what the computers ask now.
    const sold = s.idle === 'sell' ? await env.MARKET.get(env.MARKET.idFromName('global')).seller(s.site).catch(() => undefined) : undefined;
    const sell = sold && sold.reserve !== null ? { usdPerHour: sold.reserve / 1e6, auto: sold.auto, maxUsdPerHour: sold.max === null ? null : sold.max / 1e6, askUsdPerHour: sold.ask === null ? null : sold.ask / 1e6 } : null;
    return json({
      enabled: !!env.FLEET_SECRET, idle: s.idle, sell, keyVersion: s.key_version, rotationDue: !!s.rotate, site: s.site,
      devices: list, online: list.filter(d => d.online).length, doneLastHour: stats.doneLastHour, jobs
    });
  }
  if (sub === 'devices' && !id && req.method === 'POST') {
    const no = need('fleet.enroll'); if (no) return no;
    const b = await body<{ label?: string; publicKey?: unknown; contributor?: string; id?: string; wrapped?: unknown }>(req);
    if (!b || !isPublicDeviceKey(b.publicKey) || typeof b.contributor !== 'string' || !KEY.test(b.contributor)) return fail(400, 'publicKey (P-256 public JWK) and contributor are required');
    if (b.wrapped !== undefined && !isWrappedKey(b.wrapped)) return fail(400, 'wrapped: a wrapped key (never the plain key)');
    const devId = await deviceId(b.publicKey);
    const out = await fleet.enroll(me, { id: devId, label: String(b.label ?? 'Device'), publicKey: b.publicKey, contributor: b.contributor }, b.wrapped as WrappedKey | undefined);
    return 'error' in out ? fail(409, out.error) : json({ id: devId, ...out }, 201);
  }
  if (sub === 'devices' && id && DEVICE_ID.test(id)) {
    const d = await fleet.device(id);
    if (!d || d.org !== me.org) return fail(404, 'device not found');
    if (what === 'keys' && req.method === 'GET') {
      if (d.owner !== me.id || d.revoked) return fail(403, 'Only the member who enrolled a device reads its wrapped keys.');
      return json({ keyVersion: (await fleet.settings(me.org)).key_version, wraps: await fleet.wrapped(me.org, id) });
    }
    if (what === 'keys' && req.method === 'POST') {
      const no = need('fleet.admin'); if (no) return no;
      const b = await body<{ wraps?: unknown[] }>(req);
      if (!b || !Array.isArray(b.wraps) || !b.wraps.length || !b.wraps.every(isWrappedKey)) return fail(400, 'wraps: wrapped keys (never the plain key)');
      const err = await fleet.addWraps(me.org, id, b.wraps as WrappedKey[], me.id);
      return err ? fail(409, err) : json({ ok: true });
    }
    if (what === 'secret' && req.method === 'POST') {
      // Pairing: only the member who enrolled the device, for an active device. The secret is shown once.
      if (d.owner !== me.id || d.revoked) return fail(403, 'Only the member who enrolled a device pairs it.');
      const secret = b64url(crypto.getRandomValues(new Uint8Array(32)).buffer as ArrayBuffer);
      await fleet.setSecret(id, await sha256(secret));
      activeCache.delete(id);
      return json({ secret, device: id, org: me.org });
    }
    if (!what && req.method === 'PUT') { // rename
      if (d.revoked) return fail(404, 'device not found');
      if (d.owner !== me.id) { const no = need('fleet.admin'); if (no) return no; }
      const label = deviceLabel((await body<{ label?: unknown }>(req))?.label);
      if (!label) return fail(400, LABEL_RULE);
      await db.run('UPDATE fleet_devices SET label = ? WHERE id = ?', label, id);
      return json({ ok: true, label });
    }
    if (!what && req.method === 'DELETE') {
      if (d.owner !== me.id) { const no = need('fleet.admin'); if (no) return no; }
      await fleet.revoke(me.org, id);
      activeCache.delete(id);
      return json({ ok: true, rotationDue: (await fleet.settings(me.org)).key_version > 0 });
    }
  }
  if (sub === 'rotate' && req.method === 'POST') {
    const no = need('fleet.admin'); if (no) return no;
    const b = await body<{ version?: number; wraps?: Array<WrappedKey & { device: string }> }>(req);
    if (!b || !Number.isInteger(b.version) || !Array.isArray(b.wraps) || !b.wraps.every(w => isWrappedKey({ version: w.version, epk: w.epk, wrapped: w.wrapped }) && typeof w.device === 'string'))
      return fail(400, 'version and wraps [{device, version, epk, wrapped}]');
    const err = await fleet.rotate(me.org, b.version!, b.wraps.map(w => ({ device: w.device, version: w.version, epk: w.epk, wrapped: w.wrapped })), me.id);
    return err ? fail(409, err) : json({ ok: true, keyVersion: b.version });
  }
  if (sub === 'token' && req.method === 'POST') {
    const no = need('fleet.enroll'); if (no) return no;
    if (!env.FLEET_SECRET) return fail(501, 'The private fleet is not enabled on this platform.');
    const b = await body<{ device?: string; contributor?: string }>(req);
    if (!b || typeof b.device !== 'string' || typeof b.contributor !== 'string' || !KEY.test(b.contributor)) return fail(400, 'device and contributor are required');
    const d = await fleet.device(b.device);
    const ck = await sha256(b.contributor);
    if (!d || d.org !== me.org || d.owner !== me.id || d.revoked || d.contributor !== ck) return fail(403, 'Not one of your enrolled devices in this organization.');
    return json(await issueFleetToken(env.FLEET_SECRET, { org: me.org, owner: me.id, device: d.id, ck }));
  }
  if (sub === 'settings' && req.method === 'PUT') {
    const no = need('fleet.admin'); if (no) return no;
    const b = await body<{ idle?: string; usdPerHour?: number; auto?: boolean; maxUsdPerHour?: number | null }>(req);
    if (b?.idle !== 'idle' && b?.idle !== 'sell') return fail(400, 'idle: idle (default) or sell');
    if (b.idle === 'sell' && (typeof b.usdPerHour !== 'number' || !(b.usdPerHour > 0) || b.usdPerHour > 100)) return fail(400, 'usdPerHour: your reserve price per reference hour (above 0, at most 100)');
    const unpaid = b.idle === 'sell' ? await sellProblem(env, me.org) : null;
    if (unpaid) return fail(409, unpaid);
    const s = await fleet.settings(me.org);
    await fleet.setIdle(me.org, b.idle);
    // Selling: the fleet's pseudo site becomes a market seller (open-level jobs only); earnings go to the organization.
    await env.MARKET.get(env.MARKET.idFromName('global')).setSeller(s.site, b.idle === 'sell' ? Math.round(b.usdPerHour! * 1e6) : null, typeof b.auto === 'boolean' ? b.auto : undefined,
      typeof b.maxUsdPerHour === 'number' && b.maxUsdPerHour > 0 && b.maxUsdPerHour <= 100 ? Math.round(b.maxUsdPerHour * 1e6) : b.maxUsdPerHour === null ? null : undefined);
    if (b.idle === 'sell') await syncSeller(env, s.site);
    return json({ ok: true, idle: b.idle });
  }
  if (sub === 'jobs') {
    const { site, q } = await fleetQueue(env, me.org);
    if (!id && req.method === 'GET') { const no = need('fleet.view'); if (no) return no; return json({ jobs: await q.jobs() }); }
    if (!id && req.method === 'POST') {
      const no = need('fleet.jobs'); if (no) return no;
      const b = await body<CreateJobRequest>(req);
      if (!b?.spec || !Array.isArray(b.inputs)) return fail(400, 'spec and inputs are required');
      if (b.inputs.length > 20_000) return fail(400, 'inputs: at most 20,000 per job');
      const out = await q.createJob(site, b);
      return 'errors' in out ? json(out, 400) : json(out, 201);
    }
    if (id && !what && req.method === 'GET') { const no = need('fleet.view'); if (no) return no; const st = await q.status(id); return st ? json(st) : fail(404, 'job not found'); }
    if (id && what === 'duplicates' && req.method === 'GET') {
      // Opt-in duplicate check (fleet.duplicate_check): both encrypted results; the dashboard decrypts and compares.
      const no = need('fleet.view'); if (no) return no;
      return json({ duplicates: await q.fleetDuplicates(id) });
    }
    if (id && what === 'results' && req.method === 'GET') {
      const no = need('fleet.view'); if (no) return no;
      const u = new URL(req.url);
      return json({ results: await q.results(id, Number(u.searchParams.get('after') ?? -1), Number(u.searchParams.get('limit') ?? 500)) });
    }
    if (id && ['pause', 'resume', 'cancel'].includes(what ?? '') && req.method === 'POST') {
      const no = need('fleet.jobs'); if (no) return no;
      const state = ({ pause: 'paused', resume: 'active', cancel: 'cancelled' } as const)[what as 'pause'];
      return (await q.setJobState(id, state)) ? json({ ok: true }) : fail(409, 'job not found or already finished');
    }
  }
  return fail(404, 'not found');
}
