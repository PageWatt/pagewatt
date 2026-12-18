// Two-factor authentication with an authenticator app (TOTP, RFC 6238) and the organization 2FA policy
// (SPEC §3.5). Secrets are AES-GCM encrypted with the TOTP_KEY Worker secret; recovery codes are hashed.
//
// Login (auth.ts): after the first factor, a person with 2FA gets a *pending* session (10 minutes) that
// only these two routes accept; a valid code or recovery code replaces it with a full session.
//   GET  /v1/auth/2fa                     the pending login: {email}
//   POST /v1/auth/2fa {code, trust?}      → full session; trust: remember this device for 30 days
//
// Account security (dashboard session):
//   GET    /v1/me/security                       2FA status, recovery codes left, trusted devices, policies
//   POST   /v1/me/security/2fa/setup             → {secret, uri} a new secret to scan (not active yet)
//   POST   /v1/me/security/2fa/enable {code}     → {recoveryCodes} (shown once)
//   POST   /v1/me/security/2fa/disable {code}    code or recovery code; refused while an organization requires 2FA
//   POST   /v1/me/security/recovery-codes {code} → {recoveryCodes} new set (the old ones stop working)
//   DELETE /v1/me/security/trusted/:id           forget one trusted device;  DELETE /v1/me/security/trusted  all
// Organization policy (current organization):
//   PUT    /v1/me/org/2fa {require, graceDays}   org.edit; the caller must have 2FA on
//   POST   /v1/me/org/members/:id/2fa-reset      owners.manage; the member enrolls again at next login
//
// Rate limit: 5 wrong codes per 10 minutes per account, for every route that checks a code.
// Audit (in every organization the person belongs to): 2fa.enable, 2fa.disable, 2fa.recovery_used,
// 2fa.failed, 2fa.reset, 2fa.recovery_regenerate, org.2fa_policy.

import { d1, randomToken, sha256, type Db } from './db.ts';
import { body, cookie, fail, json, SESSION_COOKIE, sessionCookie, type Env } from './http.ts';
import { can, denied, requestMeta } from './iam.ts';
import { orgsFor } from './org-routes.ts';
import { SESSION_DAYS, type Me, type Owners } from './owners.ts';
import { restoreAccount } from './deletion.ts';
import { isProtected, PROTECTED } from './protected.ts';
import { decryptSecret, encryptSecret, newSecret, normalizeRecovery, otpauthUri, recoveryCodes, verifyTotp } from './totp.ts';

export const MAX_FAILURES = 5;
export const FAILURE_WINDOW_MS = 10 * 60_000;
export const TRUST_DAYS = 30;
export const TRUST_COOKIE = '__Host-pw_trust';
const trustCookie = (token: string, maxAge: number) => `${TRUST_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

/** The key that encrypts TOTP secrets. Local development falls back to a fixed, non-secret key. */
export const totpKey = (env: Env) => env.TOTP_KEY ?? (env.DEV_MODE === '1' ? 'pagewatt-dev-only-totp-key' : null);
const NO_KEY = 'Two-factor authentication is not set up on this platform yet (TOTP_KEY is missing).';

type Check = { ok: true; method: 'totp' | 'recovery' } | { ok: false; status: number; error: string };

export class TwoFactor {
  constructor(private db: Db, private key: string | null, private now: () => number = () => Date.now()) {}

  async status(owner: string) {
    const o = await this.db.first<{ totp_enabled: number | null; totp_pending: string | null }>('SELECT totp_enabled, totp_pending FROM owners WHERE id = ?', owner);
    const left = (await this.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM recovery_codes WHERE owner = ? AND used IS NULL', owner))?.n ?? 0;
    return { enabled: !!o?.totp_enabled, recoveryLeft: o?.totp_enabled ? left : 0 };
  }

  async enabled(owner: string) { return !!(await this.db.first<{ e: number | null }>('SELECT totp_enabled AS e FROM owners WHERE id = ?', owner))?.e; }

  /** A new secret, kept encrypted as pending until confirmed with a code. */
  async setup(owner: string, email: string): Promise<{ secret: string; uri: string } | { error: string }> {
    if (!this.key) return { error: NO_KEY };
    if (await this.enabled(owner)) return { error: 'Two-factor authentication is already on. Turn it off first to use another app.' };
    const secret = newSecret();
    await this.db.run('UPDATE owners SET totp_pending = ? WHERE id = ?', await encryptSecret(this.key, secret, owner), owner);
    return { secret, uri: otpauthUri(secret, email) };
  }

  /** Confirms the pending secret with a code: 2FA is on, and 10 recovery codes are returned (shown once). */
  async enable(owner: string, code: unknown): Promise<{ codes: string[] } | { status: number; error: string }> {
    if (!this.key) return { status: 503, error: NO_KEY };
    const locked = await this.locked(owner); if (locked) return locked;
    const o = await this.db.first<{ totp_pending: string | null; totp_enabled: number | null }>('SELECT totp_pending, totp_enabled FROM owners WHERE id = ?', owner);
    if (o?.totp_enabled) return { status: 409, error: 'Two-factor authentication is already on.' };
    if (!o?.totp_pending) return { status: 400, error: 'Start the setup first.' };
    const secret = await decryptSecret(this.key, o.totp_pending, owner);
    const step = typeof code === 'string' ? await verifyTotp(secret, code.trim(), this.now()) : null;
    if (step === null) { await this.failed(owner); return { status: 400, error: 'This code is not right. Check the time on your phone and try the newest code.' }; }
    const codes = recoveryCodes();
    await this.db.batch([
      ['UPDATE owners SET totp_secret = totp_pending, totp_pending = NULL, totp_enabled = 1, totp_step = ?, totp_reset = NULL WHERE id = ?', step, owner],
      ['DELETE FROM recovery_codes WHERE owner = ?', owner],
      ...await this.codeRows(owner, codes)
    ]);
    return { codes };
  }

  private async codeRows(owner: string, codes: string[]): Promise<Array<[string, string, string]>> {
    return Promise.all(codes.map(async c => ['INSERT INTO recovery_codes (owner, hash) VALUES (?, ?)', owner, await sha256(`${owner}:${normalizeRecovery(c)}`)] as [string, string, string]));
  }

  /** Checks a 6-digit code (once per 30 s step) or a recovery code (once). */
  async check(owner: string, input: unknown): Promise<Check> {
    if (!this.key) return { ok: false, status: 503, error: NO_KEY };
    const locked = await this.locked(owner); if (locked) return { ok: false, ...locked };
    const code = typeof input === 'string' ? input.trim() : '';
    const o = await this.db.first<{ totp_secret: string | null; totp_step: number | null; totp_enabled: number | null }>('SELECT totp_secret, totp_step, totp_enabled FROM owners WHERE id = ?', owner);
    if (!o?.totp_enabled || !o.totp_secret) return { ok: false, status: 400, error: 'Two-factor authentication is not on for this account.' };
    if (/^\d{6}$/.test(code)) {
      const step = await verifyTotp(await decryptSecret(this.key, o.totp_secret, owner), code, this.now(), o.totp_step);
      if (step !== null) {
        await this.db.run('UPDATE owners SET totp_step = ? WHERE id = ?', step, owner);
        return { ok: true, method: 'totp' };
      }
    } else if (normalizeRecovery(code).length === 10) {
      const hash = await sha256(`${owner}:${normalizeRecovery(code)}`);
      if (await this.db.first('SELECT 1 FROM recovery_codes WHERE owner = ? AND hash = ? AND used IS NULL', owner, hash)) {
        await this.db.run('UPDATE recovery_codes SET used = ? WHERE owner = ? AND hash = ?', this.now(), owner, hash);
        return { ok: true, method: 'recovery' };
      }
    }
    await this.failed(owner);
    const left = MAX_FAILURES - await this.failures(owner);
    return { ok: false, status: 400, error: left > 0 ? `This code is not right (or was already used). ${left} ${left === 1 ? 'try' : 'tries'} left before a 10-minute pause.` : 'Too many wrong codes. Wait 10 minutes and try again.' };
  }

  async regenerate(owner: string): Promise<string[]> {
    const codes = recoveryCodes();
    await this.db.batch([['DELETE FROM recovery_codes WHERE owner = ?', owner], ...await this.codeRows(owner, codes)]);
    return codes;
  }

  /** Turns 2FA off (by the person) or resets it (by an organization owner: `reset` makes them enroll again). */
  async disable(owner: string, reset = false) {
    await this.db.batch([
      ['UPDATE owners SET totp_secret = NULL, totp_pending = NULL, totp_enabled = NULL, totp_step = NULL, totp_reset = ? WHERE id = ?', reset ? 1 : null, owner],
      ['DELETE FROM recovery_codes WHERE owner = ?', owner],
      ['DELETE FROM trusted_devices WHERE owner = ?', owner]
    ]);
  }

  // ---- Rate limit ----
  private async failures(owner: string) {
    return (await this.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM totp_failures WHERE owner = ? AND at > ?', owner, this.now() - FAILURE_WINDOW_MS))?.n ?? 0;
  }
  private async failed(owner: string) {
    await this.db.batch([
      ['DELETE FROM totp_failures WHERE owner = ? AND at <= ?', owner, this.now() - FAILURE_WINDOW_MS],
      ['INSERT INTO totp_failures (owner, at) VALUES (?, ?)', owner, this.now()]
    ]);
  }
  private async locked(owner: string): Promise<{ status: number; error: string } | null> {
    if (await this.failures(owner) < MAX_FAILURES) return null;
    const oldest = (await this.db.first<{ at: number }>('SELECT MIN(at) AS at FROM totp_failures WHERE owner = ? AND at > ?', owner, this.now() - FAILURE_WINDOW_MS))?.at ?? this.now();
    const minutes = Math.max(1, Math.ceil((oldest + FAILURE_WINDOW_MS - this.now()) / 60_000));
    return { status: 429, error: `Too many wrong codes. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.` };
  }

  // ---- Trusted devices ----
  async trust(owner: string, meta: { country: string | null; device: string | null }): Promise<string> {
    const token = randomToken();
    await this.db.run('INSERT INTO trusted_devices (hash, owner, created, expires, country, device) VALUES (?, ?, ?, ?, ?, ?)',
      await sha256(token), owner, this.now(), this.now() + TRUST_DAYS * 864e5, meta.country, meta.device);
    return token;
  }
  async trusted(owner: string, token: string | null): Promise<boolean> {
    if (!token) return false;
    return !!(await this.db.first('SELECT 1 FROM trusted_devices WHERE hash = ? AND owner = ? AND expires > ?', await sha256(token), owner, this.now()));
  }
  async trustedList(owner: string) {
    const rows = await this.db.all<{ hash: string; created: number; expires: number; country: string | null; device: string | null }>(
      'SELECT hash, created, expires, country, device FROM trusted_devices WHERE owner = ? AND expires > ? ORDER BY created DESC', owner, this.now());
    return rows.map(r => ({ id: r.hash.slice(0, 16), created: r.created, expires: r.expires, country: r.country, device: r.device }));
  }
  async forget(owner: string, id?: string): Promise<boolean> {
    if (id === undefined) { await this.db.run('DELETE FROM trusted_devices WHERE owner = ?', owner); return true; }
    if (!/^[0-9a-f]{16}$/.test(id)) return false;
    const row = await this.db.first<{ hash: string }>('SELECT hash FROM trusted_devices WHERE owner = ? AND substr(hash, 1, 16) = ?', owner, id);
    if (!row) return false;
    await this.db.run('DELETE FROM trusted_devices WHERE hash = ?', row.hash);
    return true;
  }
}

export const twoFactorFor = (env: Env) => new TwoFactor(d1(env.DB!), totpKey(env));

/** Logs a person's security event in every organization they belong to (each organization's admins see it). */
export async function auditPerson(env: Env, req: Request, person: { id: string; email: string }, action: string, detail?: string | null) {
  if (!env.DB) return;
  const db = d1(env.DB), orgs = orgsFor(env), country = requestMeta(req).country;
  for (const m of await db.all<{ org: string }>('SELECT org FROM members WHERE owner = ?', person.id))
    await orgs.log({ org: m.org, actor: person, action, target: person.email, detail, country });
}

// ---- Login: the second step ----

/** Whether a person who just passed the first factor needs the second one on this device. */
export async function needsSecondFactor(env: Env, req: Request, owner: string): Promise<boolean> {
  if (!env.DB) return false;
  const tf = twoFactorFor(env);
  return (await tf.enabled(owner)) && !(await tf.trusted(owner, cookie(req, TRUST_COOKIE)));
}

async function pendingLogin(env: Env, req: Request): Promise<{ hash: string; id: string; email: string } | null> {
  const t = cookie(req, SESSION_COOKIE);
  if (!t || !env.DB) return null;
  return d1(env.DB).first<{ hash: string; id: string; email: string }>(
    'SELECT s.hash, o.id, o.email FROM sessions s JOIN owners o ON o.id = s.owner WHERE s.hash = ? AND s.pending = 1 AND s.expires > ?', await sha256(t), Date.now());
}

export async function secondFactorRoutes(req: Request, env: Env, owners: Owners): Promise<Response> {
  const p = await pendingLogin(env, req);
  if (!p) return fail(401, 'This login step expired. Log in again.');
  if (req.method === 'GET') return json({ pending: true, email: p.email });
  if (req.method !== 'POST' || req.headers.get('x-pagewatt') !== 'dashboard') return fail(404, 'not found');
  const r = await body<{ code?: string; trust?: boolean }>(req);
  const tf = twoFactorFor(env);
  const out = await tf.check(p.id, r?.code);
  if (!out.ok) {
    await auditPerson(env, req, p, '2fa.failed', 'at login');
    return fail(out.status, out.error);
  }
  if (out.method === 'recovery') await auditPerson(env, req, p, '2fa.recovery_used', 'at login');
  const restored = await restoreAccount(env, req, p);
  const meta = requestMeta(req);
  await d1(env.DB!).run('DELETE FROM sessions WHERE hash = ?', p.hash);
  const session = await owners.createSession(p.id, meta);
  const headers = new Headers({ 'content-type': 'application/json', 'cache-control': 'no-store' });
  headers.append('set-cookie', sessionCookie(session, SESSION_DAYS * 86400));
  if (r?.trust === true) headers.append('set-cookie', trustCookie(await tf.trust(p.id, meta), TRUST_DAYS * 86400));
  const left = (await tf.status(p.id)).recoveryLeft;
  return new Response(JSON.stringify({ ok: true, email: p.email, recoveryLeft: left, restored }), { status: 200, headers });
}

// ---- Account security and organization policy ----

export async function securityRoutes(req: Request, env: Env, owners: Owners, me: Me, parts: string[]): Promise<Response | null> {
  const [, , area, a, b, c] = parts; // v1 me <area> <a> <b> <c>
  const orgPolicy = area === 'org' && a === '2fa';
  const memberReset = area === 'org' && a === 'members' && !!b && c === '2fa-reset';
  if (area !== 'security' && !orgPolicy && !memberReset) return null;
  if (!env.DB) return fail(501, 'Two-factor authentication needs the account database.');
  const tf = twoFactorFor(env), db = d1(env.DB);

  if (area === 'security') {
    if (!a && req.method === 'GET') {
      const requiring = await db.all<{ id: string; name: string; require_2fa_since: number | null; require_2fa_grace: number; joined: number }>(
        `SELECT g.id, g.name, g.require_2fa_since, g.require_2fa_grace, m.created AS joined FROM members m JOIN orgs g ON g.id = m.org
         WHERE m.owner = ? AND g.require_2fa = 1 AND g.deleted_at IS NULL`, me.id);
      return json({
        ...await tf.status(me.id), available: !!totpKey(env), restricted: me.restricted ?? null, graceUntil: me.graceUntil ?? null,
        trusted: await tf.trustedList(me.id),
        requiredBy: requiring.map(o => ({ id: o.id, name: o.name, graceUntil: Math.max(o.require_2fa_since ?? 0, o.joined) + o.require_2fa_grace * 864e5 }))
      });
    }
    if (a === '2fa' && b === 'setup' && req.method === 'POST') {
      const out = await tf.setup(me.id, me.email);
      return 'error' in out ? fail(totpKey(env) ? 409 : 503, out.error) : json(out);
    }
    if (a === '2fa' && b === 'enable' && req.method === 'POST') {
      const out = await tf.enable(me.id, (await body<{ code?: string }>(req))?.code);
      if ('error' in out) {
        if (out.status === 400) await auditPerson(env, req, me, '2fa.failed', 'while turning on');
        return fail(out.status, out.error);
      }
      await auditPerson(env, req, me, '2fa.enable', 'authenticator app');
      return json({ ok: true, recoveryCodes: out.codes });
    }
    if (a === '2fa' && b === 'disable' && req.method === 'POST') {
      const requiring = await db.first<{ name: string }>(`SELECT g.name FROM members m JOIN orgs g ON g.id = m.org WHERE m.owner = ? AND g.require_2fa = 1 AND g.deleted_at IS NULL`, me.id);
      if (requiring) return fail(409, `"${requiring.name}" requires two-factor authentication: it can't be turned off while you are a member.`);
      const ok = await verified(req, env, tf, me); if (ok) return ok;
      await tf.disable(me.id);
      await auditPerson(env, req, me, '2fa.disable', null);
      return json({ ok: true });
    }
    if (a === 'recovery-codes' && req.method === 'POST') {
      const ok = await verified(req, env, tf, me); if (ok) return ok;
      const codes = await tf.regenerate(me.id);
      await auditPerson(env, req, me, '2fa.recovery_regenerate', null);
      return json({ ok: true, recoveryCodes: codes });
    }
    if (a === 'trusted' && req.method === 'DELETE')
      return (await tf.forget(me.id, b)) ? json({ ok: true }) : fail(404, 'trusted device not found');
    return fail(404, 'not found');
  }

  if (orgPolicy && req.method === 'PUT') {
    if (!can(me, 'org.edit')) return fail(403, denied('org.edit'));
    const r = await body<{ require?: boolean; graceDays?: number }>(req);
    if (typeof r?.require !== 'boolean') return fail(400, 'require: true or false');
    const grace = r.graceDays ?? 0;
    if (!Number.isInteger(grace) || grace < 0 || grace > 30) return fail(400, 'graceDays: a whole number of days, 0 to 30');
    // Never lock yourself out: whoever turns the policy on has 2FA already.
    if (r.require && !(await tf.enabled(me.id))) return fail(409, 'Turn on two-factor authentication for your own account first (Account security), then require it for everyone.');
    const before = await db.first<{ require_2fa: number; require_2fa_since: number | null }>('SELECT require_2fa, require_2fa_since FROM orgs WHERE id = ?', me.org);
    const since = r.require ? (before?.require_2fa ? before.require_2fa_since : Date.now()) : null;
    await db.run('UPDATE orgs SET require_2fa = ?, require_2fa_since = ?, require_2fa_grace = ? WHERE id = ?', r.require ? 1 : 0, since, grace, me.org);
    await orgsFor(env).log({ org: me.org, actor: me, action: 'org.2fa_policy', target: me.orgName, detail: r.require ? `required, ${grace} day${grace === 1 ? '' : 's'} grace` : 'not required', country: requestMeta(req).country });
    return json({ ok: true, require: r.require, graceDays: grace, since });
  }

  if (memberReset && req.method === 'POST') {
    if (!can(me, 'owners.manage')) return fail(403, denied('owners.manage'));
    if (b === me.id) return fail(400, 'To change your own 2FA, use Account security.');
    const target = await orgsFor(env).member(me.org, b!);
    if (!target) return fail(404, 'member not found');
    if (isProtected(env, b!)) return fail(403, PROTECTED);
    await tf.disable(b!, true);
    await db.run('DELETE FROM sessions WHERE owner = ?', b!); // they log in again and must enroll
    await orgsFor(env).log({ org: me.org, actor: me, action: '2fa.reset', target: target.email, detail: 'must enroll again at next login', country: requestMeta(req).country });
    return json({ ok: true });
  }
  return fail(404, 'not found');
}

/** Checks the request's {code}: null when right, else the error response (and the failure is audited). */
export async function verified(req: Request, env: Env, tf: TwoFactor, me: Me, code?: unknown): Promise<Response | null> {
  const out = await tf.check(me.id, code === undefined ? (await body<{ code?: string }>(req))?.code : code);
  if (out.ok) {
    if (out.method === 'recovery') await auditPerson(env, req, me, '2fa.recovery_used', null);
    return null;
  }
  if (out.status === 400) await auditPerson(env, req, me, '2fa.failed', null);
  return fail(out.status, out.error);
}
