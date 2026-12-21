// Desktop workers (apps/desktop): a computer that runs the PageWatt worker in the background, without a page
// open. It is a fleet device (fleet.ts) of its member's organization, of kind "desktop", and everything about it
// is set in the dashboard: what work it takes, how much of its GPU, when. The worker only reports and obeys.
//
// Device routes (no session):
//   POST /v1/fleet/pair       {code, publicKey, contributor, label}  a pairing request, under sha256(code), 15 min
//   POST /v1/fleet/claim      {code, contributor}                    → {pending} or {device, secret, org, orgName}, once
//   POST /v1/fleet/heartbeat  (fleet token) {status}                 → {settings, sells, orgName}; marks it online
// Member routes (session):
//   POST /v1/me/fleet/pair/lookup  {code}  → {label}                          what asks to connect
//   POST /v1/me/fleet/pair/approve {code}  → {device}  fleet.enroll           enrolls it as a desktop device
//   GET  /v1/me/computers                  → {computers, sites, sells}        this organization's desktop workers
//   PUT  /v1/me/computers/:id              {settings}                         its member, or fleet.admin
//
// The settings are enforced where they can be: the lease (paused, which work kinds) on the platform; GPU share,
// hours, battery and "only while away" in the worker, from the conditions its launcher reports.

import { deviceId, isPublicDeviceKey } from '@pagewatt/fleet/crypto';
import type { Db } from './db.ts';
import { sha256 } from './db.ts';
import { body, fail, json, type Env } from './http.ts';
import { can, denied } from './iam.ts';
import type { Me } from './owners.ts';
import { Fleet } from './fleet.ts';

export const PAIRING_TTL_MS = 15 * 60_000;
/** A device counts as online when its last heartbeat is this recent (it sends one a minute). */
export const ONLINE_MS = 3 * 60_000;

export interface DesktopSettings {
  /** The organization's own private jobs. */
  private: boolean;
  /** Other sites' open jobs, paid in exchange credits (to creditSite, else kept with the organization's fleet). */
  exchange: boolean;
  /** Buyers' open jobs on the market, when the organization sells its idle fleet time. */
  market: boolean;
  /** Share of the time the GPU works, in percent (the rest it rests). */
  gpu: number;
  /** Also work on battery (laptops). */
  battery: boolean;
  /** Work only after this many minutes without keyboard or mouse; 0 = also while in use. */
  idleMinutes: number;
  /** Pause while a full-screen app, game or presentation runs. */
  pauseFullscreen: boolean;
  /** Local hours it may work, [from, to] in hours 0–24 (to < from spans midnight); null = any time. */
  hours: [number, number] | null;
  /** Paused from the dashboard. */
  paused: boolean;
  /** One of the organization's sites that receives the exchange credits, or null. */
  creditSite: string | null;
}

export const DEFAULT_SETTINGS: DesktopSettings = {
  private: true, exchange: true, market: true, gpu: 30, battery: false, idleMinutes: 3, pauseFullscreen: true, hours: null, paused: false, creditSite: null
};

export function readSettings(json: string | null | undefined): DesktopSettings {
  try { return { ...DEFAULT_SETTINGS, ...(json ? JSON.parse(json) as Partial<DesktopSettings> : {}) }; } catch { return { ...DEFAULT_SETTINGS }; }
}

/** Validates a settings change (merged over the current settings). An error message, or the new settings. */
export function checkSettings(cur: DesktopSettings, b: Record<string, unknown>, sites: string[]): DesktopSettings | string {
  const s = { ...cur };
  for (const k of ['private', 'exchange', 'market', 'battery', 'pauseFullscreen', 'paused'] as const) {
    if (b[k] === undefined) continue;
    if (typeof b[k] !== 'boolean') return `${k}: true or false`;
    s[k] = b[k] as boolean;
  }
  if (b.gpu !== undefined) {
    if (typeof b.gpu !== 'number' || !Number.isInteger(b.gpu) || b.gpu < 5 || b.gpu > 100) return 'gpu: a whole percentage from 5 to 100';
    s.gpu = b.gpu;
  }
  if (b.idleMinutes !== undefined) {
    if (typeof b.idleMinutes !== 'number' || !Number.isInteger(b.idleMinutes) || b.idleMinutes < 0 || b.idleMinutes > 120) return 'idleMinutes: 0 to 120';
    s.idleMinutes = b.idleMinutes;
  }
  if (b.hours !== undefined) {
    const h = b.hours;
    if (h === null) s.hours = null;
    else if (Array.isArray(h) && h.length === 2 && h.every(x => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= 24) && h[0] !== h[1]) s.hours = [h[0] as number, h[1] as number];
    else return 'hours: null, or [from, to] in whole hours 0–24 (different)';
  }
  if (b.creditSite !== undefined) {
    if (b.creditSite === null) s.creditSite = null;
    else if (typeof b.creditSite === 'string' && sites.includes(b.creditSite)) s.creditSite = b.creditSite;
    else return "creditSite: one of your organization's verified sites, or null";
  }
  return s;
}

/** Whether a desktop device may take work of a kind now (the platform's part of the settings). */
export function allows(s: DesktopSettings, kind: 'private' | 'exchange' | 'market'): boolean {
  return !s.paused && s[kind];
}

const LABEL = /^[\p{L}\p{N} ._'()-]{1,60}$/u;
export const LABEL_RULE = "label: 1–60 letters, digits, spaces, . _ - ' ( )";
/** A device name as typed by a member, tidied, or null if it isn't one. */
export function deviceLabel(v: unknown): string | null {
  const s = typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
  return LABEL.test(s) ? s : null;
}
const CODE = /^[A-Za-z0-9_-]{32,64}$/;
const KEY = /^[A-Za-z0-9_-]{16,64}$/;

// ---- Device side ----

export async function pairRoutes(req: Request, env: Env, db: Db, what: string): Promise<Response | null> {
  if (what !== 'pair' && what !== 'claim') return null;
  const b = await body<{ code?: unknown; publicKey?: unknown; contributor?: unknown; label?: unknown }>(req);
  if (!b || typeof b.code !== 'string' || !CODE.test(b.code)) return fail(400, 'code: 32–64 random letters, digits, - or _');
  if (typeof b.contributor !== 'string' || !KEY.test(b.contributor)) return fail(400, 'contributor: invalid');
  const hash = await sha256(b.code), now = Date.now();
  if (what === 'pair') {
    if (!isPublicDeviceKey(b.publicKey)) return fail(400, 'publicKey: a P-256 public JWK');
    const label = typeof b.label === 'string' ? b.label.trim().slice(0, 60) : '';
    if (!LABEL.test(label)) return fail(400, 'label: the computer name (letters, digits, spaces, . _ - \' ( ))');
    await db.batch([
      ['DELETE FROM fleet_pairings WHERE expires < ?', now],
      ['INSERT OR IGNORE INTO fleet_pairings (code, public_key, contributor, label, created, expires) VALUES (?, ?, ?, ?, ?, ?)',
        hash, JSON.stringify(b.publicKey), b.contributor, label, now, now + PAIRING_TTL_MS]
    ]);
    return json({ ok: true, expires: now + PAIRING_TTL_MS });
  }
  const row = await db.first<{ contributor: string; expires: number; device: string | null; org: string | null; org_name: string | null; secret: string | null }>(
    'SELECT contributor, expires, device, org, org_name, secret FROM fleet_pairings WHERE code = ?', hash);
  if (!row || row.expires < now || row.contributor !== b.contributor) return fail(404, 'No pairing request with this code (expired after 15 minutes?). Start again from the app.');
  if (!row.device || !row.secret) return json({ pending: true });
  await db.run('DELETE FROM fleet_pairings WHERE code = ?', hash); // the secret is handed out once
  return json({ device: row.device, secret: row.secret, org: row.org, orgName: row.org_name });
}

/** POST /v1/fleet/heartbeat for a desktop device (claims already verified). */
export async function heartbeat(db: Db, fleet: Fleet, device: string, org: string, status: unknown): Promise<Response> {
  const d = await fleet.device(device);
  if (!d || d.kind !== 'desktop') return fail(400, 'Not a desktop worker.');
  const now = Date.now();
  const st = status && typeof status === 'object' ? JSON.stringify(status).slice(0, 2000) : null;
  // One write a minute at most per device.
  if (!d.seen || now - d.seen > 50_000 || st !== d.status) await db.run('UPDATE fleet_devices SET seen = ?, status = ? WHERE id = ?', now, st, device);
  const [s, orgRow] = await Promise.all([fleet.settings(org), db.first<{ name: string }>('SELECT name FROM orgs WHERE id = ?', org)]);
  return json({ settings: readSettings(d.settings), sells: s.idle === 'sell', orgName: orgRow?.name ?? '', label: d.label });
}

// ---- Member side ----

async function orgSites(db: Db, org: string) {
  return db.all<{ id: string; domain: string }>('SELECT id, domain FROM sites WHERE org = ? AND verified = 1 ORDER BY domain', org);
}

export async function memberPairRoutes(req: Request, env: Env, db: Db, me: Me, what: string | undefined): Promise<Response | null> {
  if (what !== 'lookup' && what !== 'approve') return null;
  const b = await body<{ code?: unknown }>(req);
  if (!b || typeof b.code !== 'string' || !CODE.test(b.code)) return fail(400, 'code: invalid');
  const hash = await sha256(b.code), now = Date.now();
  const row = await db.first<{ public_key: string; contributor: string; label: string; expires: number; device: string | null }>(
    'SELECT public_key, contributor, label, expires, device FROM fleet_pairings WHERE code = ?', hash);
  if (!row || row.expires < now) return fail(404, 'This connection request expired (15 minutes). Restart the PageWatt worker on the computer to get a new one.');
  if (row.device) return fail(409, 'This computer is already connected.');
  if (what === 'lookup') return json({ label: row.label, org: { id: me.org, name: me.orgName, personal: me.personal } });
  if (!can(me, 'fleet.enroll')) return fail(403, denied('fleet.enroll'));
  const fleet = new Fleet(db);
  const publicKey = JSON.parse(row.public_key) as JsonWebKey;
  const id = await deviceId(publicKey);
  const out = await fleet.enroll(me, { id, label: row.label, publicKey, contributor: row.contributor });
  if ('error' in out) return fail(409, out.error);
  const secret = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  await fleet.setSecret(id, await sha256(secret));
  await db.batch([
    ["UPDATE fleet_devices SET kind = 'desktop', settings = COALESCE(settings, ?) WHERE id = ?", JSON.stringify(DEFAULT_SETTINGS), id],
    ['UPDATE fleet_pairings SET device = ?, org = ?, org_name = ?, secret = ? WHERE code = ?', id, me.org, me.orgName, secret, hash]
  ]);
  return json({ device: id, label: row.label });
}

export async function computerRoutes(req: Request, env: Env, db: Db, me: Me, parts: string[]): Promise<Response | null> {
  if (parts[2] !== 'computers') return null;
  const id = parts[3];
  const fleet = new Fleet(db);
  if (!id && req.method === 'GET') {
    if (!can(me, 'fleet.view')) return fail(403, denied('fleet.view'));
    const rows = await db.all<{ id: string; owner: string; email: string; label: string; created: number; settings: string | null; seen: number | null; status: string | null }>(
      `SELECT d.id, d.owner, o.email, d.label, d.created, d.settings, d.seen, d.status FROM fleet_devices d JOIN owners o ON o.id = d.owner
        WHERE d.org = ? AND d.kind = 'desktop' AND d.revoked IS NULL ORDER BY d.created`, me.org);
    const now = Date.now();
    const s = await fleet.settings(me.org);
    return json({
      computers: rows.map(r => ({
        id: r.id, label: r.label, mine: r.owner === me.id, member: r.email, created: r.created, seen: r.seen,
        online: !!r.seen && now - r.seen < ONLINE_MS, status: r.status ? JSON.parse(r.status) : null, settings: readSettings(r.settings),
        editable: r.owner === me.id || can(me, 'fleet.admin')
      })),
      sites: await orgSites(db, me.org), sells: s.idle === 'sell'
    });
  }
  if (id && !parts[4] && req.method === 'PUT') {
    const d = await fleet.device(id);
    if (!d || d.org !== me.org || d.revoked || d.kind !== 'desktop') return fail(404, 'computer not found');
    if (d.owner !== me.id && !can(me, 'fleet.admin')) return fail(403, 'Only its member or a fleet admin changes a computer.');
    const b = await body<Record<string, unknown>>(req);
    if (!b) return fail(400, 'settings: a JSON object');
    // A new name, optional: same rule as the name the worker sends when pairing.
    let label = d.label;
    if (b.label !== undefined) {
      const l = deviceLabel(b.label);
      if (!l) return fail(400, LABEL_RULE);
      label = l;
    }
    const out = checkSettings(readSettings(d.settings), b, (await orgSites(db, me.org)).map(x => x.id));
    if (typeof out === 'string') return fail(400, out);
    await db.run('UPDATE fleet_devices SET settings = ?, label = ? WHERE id = ?', JSON.stringify(out), label, id);
    settingsCache.delete(id);
    return json({ ok: true, settings: out, label });
  }
  return fail(404, 'not found');
}

/** Desktop settings per device, cached a minute per isolate for the lease path. */
const settingsCache = new Map<string, { s: DesktopSettings | null; until: number }>();
export async function desktopSettings(fleet: Fleet, id: string): Promise<DesktopSettings | null> {
  const hit = settingsCache.get(id);
  if (hit && hit.until > Date.now()) return hit.s;
  const d = await fleet.device(id);
  const s = d?.kind === 'desktop' ? readSettings(d.settings) : null;
  settingsCache.set(id, { s, until: Date.now() + 60_000 });
  return s;
}
