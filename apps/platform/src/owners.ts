// Accounts: login links, sessions, sites and API keys (SPEC.md §3.1, M3). A person (an "owner" row:
// a verified email) is a member of organizations (orgs.ts); sites and keys belong to organizations.

import { randomToken, sha256, type Db } from './db.ts';
import { KEY_ROLES, type KeyRole, type Role } from './iam.ts';
import { newOrgStatements } from './orgs.ts';

export const SESSION_DAYS = 30;
export const LOGIN_LINK_MINUTES = 15;
/** Login links per email: one a minute, five an hour. */
const LINK_GAP_MS = 60_000, LINKS_PER_HOUR = 5;

/** Sessions refresh their "last seen" time at most this often (one write an hour, not one per request). */
const SEEN_EVERY_MS = 3600_000;

export interface Owner { id: string; email: string; /** Display name the person chose, if any. */ displayName?: string | null }
/** A logged-in person, the organization they are working on (kept with the session) and their role there. */
export interface Me extends Owner {
  session: string; org: string; orgName: string; personal: boolean; role: Role;
  /** Two-factor authentication is on for this person. */
  twoFactor?: boolean;
  /**
   * 'enroll': the person may only set up two-factor authentication (and log out, switch organization):
   * the organization requires it and the grace period is over, or an owner reset their 2FA.
   */
  restricted?: 'enroll' | null;
  /** When the organization requires 2FA and the person has none yet: the end of their grace period. */
  graceUntil?: number | null;
}
/** Minutes a pending session (first factor passed, waiting for the 2FA code) lasts. */
export const PENDING_MINUTES = 10;
export interface SessionInfo { id: string; created: number | null; last_seen: number | null; expires: number; country: string | null; device: string | null; current: boolean }
/** org: the organization that owns the site; owner: the person who added it. */
export interface Site { id: string; owner: string; org: string; domain: string; verify_token: string; verified: number; verified_at: number | null; created: number; idle?: 'bank' | 'off' | 'math'; consent_reset?: number }
export interface ApiKeyInfo { prefix: string; label: string; role: KeyRole; created: number; last_used: number | null; created_by_email?: string | null }

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{2,}$/;
const HOST = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function normalizeEmail(email: unknown): string | null {
  if (typeof email !== 'string') return null;
  const e = email.trim().toLowerCase();
  return EMAIL.test(e) && e.length <= 254 ? e : null;
}

/** "https://www.Example.com/blog" → "www.example.com". Refuses IPs, localhost and bare names. */
export function normalizeDomain(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let d = input.trim().toLowerCase();
  d = d.replace(/^[a-z]+:\/\//, '').split(/[/?#]/)[0]!.replace(/:\d+$/, '').replace(/\.$/, '');
  return HOST.test(d) && !/^\d+(\.\d+)+$/.test(d) ? d : null;
}

export class Owners {
  constructor(private db: Db, private now: () => number = () => Date.now()) {}

  // ---- Login ----

  async createLoginLink(email: string): Promise<{ token: string } | { error: string }> {
    const recent = await this.db.all<{ created: number }>('SELECT created FROM login_links WHERE email = ? AND created > ? ORDER BY created DESC', email, this.now() - 3600_000);
    if (recent[0] && this.now() - recent[0].created < LINK_GAP_MS) return { error: 'A link was just sent. Wait a minute before asking again.' };
    if (recent.length >= LINKS_PER_HOUR) return { error: 'Too many login links this hour. Try again later.' };
    const token = randomToken();
    await this.db.run('INSERT INTO login_links (hash, email, created, expires) VALUES (?, ?, ?, ?)',
      await sha256(token), email, this.now(), this.now() + LOGIN_LINK_MINUTES * 60_000);
    return { token };
  }

  /** The email a login link was sent to, once (links are single-use and expire). */
  async useLoginLink(token: string): Promise<string | null> {
    const hash = await sha256(token);
    const row = await this.db.first<{ email: string; expires: number; used: number }>('SELECT email, expires, used FROM login_links WHERE hash = ?', hash);
    if (!row || row.used || row.expires < this.now()) return null;
    await this.db.run('UPDATE login_links SET used = 1 WHERE hash = ?', hash);
    return row.email;
  }

  /**
   * The person with this verified email, created on first login with a personal organization. The
   * personal organization's id is the person's id (as the 0007 migration did for existing accounts).
   */
  async ownerFor(email: string): Promise<Owner> {
    const found = await this.db.first<Owner>('SELECT id, email FROM owners WHERE email = ?', email);
    if (found) return found;
    const id = crypto.randomUUID();
    await this.db.batch([['INSERT OR IGNORE INTO owners (id, email, created) VALUES (?, ?, ?)', id, email, this.now()], ...newOrgStatements(id, email, true, id, this.now())]);
    return (await this.db.first<Owner>('SELECT id, email FROM owners WHERE email = ?', email))!;
  }

  /** A new session, working on the person's personal (or first) organization. */
  async createSession(owner: string, meta: { country?: string | null; device?: string | null } = {}, pending = false): Promise<string> {
    const token = randomToken();
    const expires = this.now() + (pending ? PENDING_MINUTES * 60_000 : SESSION_DAYS * 864e5);
    const first = await this.db.first<{ org: string }>('SELECT m.org FROM members m JOIN orgs g ON g.id = m.org WHERE m.owner = ? ORDER BY g.personal DESC, m.created LIMIT 1', owner);
    await this.db.run('INSERT INTO sessions (hash, owner, expires, org, created, last_seen, country, device, pending) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      await sha256(token), owner, expires, first?.org ?? null, this.now(), this.now(), meta.country ?? null, meta.device?.slice(0, 60) ?? null, pending ? 1 : 0);
    return token;
  }

  /** Sets or clears (null) the display name shown instead of the email. */
  async setDisplayName(owner: string, name: string | null): Promise<void> {
    await this.db.run('UPDATE owners SET name = ? WHERE id = ?', name, owner);
  }

  /**
   * The logged-in person, their current organization and role: one read. If they are no longer a member
   * of the session's organization (removed, or left), the session moves to another of theirs; someone
   * left with none gets a new personal organization.
   */
  async sessionOwner(token: string | null, moved = false): Promise<Me | null> {
    if (!token) return null;
    const hash = await sha256(token);
    const row = await this.db.first<{ id: string; email: string; display_name: string | null; org: string | null; last_seen: number | null; role: Role | null; joined: number | null; gid: string | null; name: string | null; personal: number | null;
      totp_enabled: number | null; totp_reset: number | null; require_2fa: number | null; require_2fa_since: number | null; require_2fa_grace: number | null }>(
      `SELECT o.id, o.email, o.name AS display_name, s.org, s.last_seen, m.role, m.created AS joined, g.id AS gid, g.name, g.personal, o.totp_enabled, o.totp_reset, g.require_2fa, g.require_2fa_since, g.require_2fa_grace
       FROM sessions s JOIN owners o ON o.id = s.owner
       LEFT JOIN members m ON m.org = s.org AND m.owner = s.owner LEFT JOIN orgs g ON g.id = m.org AND g.deleted_at IS NULL
       WHERE s.hash = ? AND s.expires > ? AND s.pending = 0 AND o.deleted_at IS NULL`, hash, this.now());
    if (!row) return null;
    if (row.role && row.org && row.gid) {
      if (!row.last_seen || this.now() - row.last_seen > SEEN_EVERY_MS) await this.db.run('UPDATE sessions SET last_seen = ? WHERE hash = ?', this.now(), hash);
      const twoFactor = !!row.totp_enabled;
      let restricted: 'enroll' | null = row.totp_reset && !twoFactor ? 'enroll' : null, graceUntil: number | null = null;
      if (row.require_2fa && !twoFactor) {
        graceUntil = Math.max(row.require_2fa_since ?? 0, row.joined ?? 0) + (row.require_2fa_grace ?? 0) * 864e5;
        if (this.now() >= graceUntil) restricted = 'enroll';
      }
      return { id: row.id, email: row.email, displayName: row.display_name, session: hash, org: row.org, orgName: row.name ?? '', personal: !!row.personal, role: row.role, twoFactor, restricted, graceUntil };
    }
    if (moved) return null;
    let first = await this.db.first<{ org: string }>(
      'SELECT m.org FROM members m JOIN orgs g ON g.id = m.org WHERE m.owner = ? AND g.deleted_at IS NULL ORDER BY g.personal DESC, m.created LIMIT 1', row.id);
    if (!first) {
      const id = (await this.db.first('SELECT 1 FROM orgs WHERE id = ?', row.id)) ? crypto.randomUUID() : row.id;
      await this.db.batch(newOrgStatements(id, row.email, true, row.id, this.now()));
      first = { org: id };
    }
    await this.db.run('UPDATE sessions SET org = ?, last_seen = ? WHERE hash = ?', first.org, this.now(), hash);
    return this.sessionOwner(token, true);
  }

  /** Makes another of the person's organizations the session's current one. */
  async switchOrg(me: Me, org: string): Promise<boolean> {
    if (!(await this.db.first('SELECT 1 FROM members m JOIN orgs g ON g.id = m.org WHERE m.org = ? AND m.owner = ? AND g.deleted_at IS NULL', org, me.id))) return false;
    await this.db.run('UPDATE sessions SET org = ? WHERE hash = ?', org, me.session);
    return true;
  }

  async endSession(token: string) { await this.db.run('DELETE FROM sessions WHERE hash = ?', await sha256(token)); }

  /** A person's open sessions. id: the start of the session's hash (never the token). */
  async sessions(me: Me): Promise<SessionInfo[]> {
    const rows = await this.db.all<{ hash: string; created: number | null; last_seen: number | null; expires: number; country: string | null; device: string | null }>(
      'SELECT hash, created, last_seen, expires, country, device FROM sessions WHERE owner = ? AND expires > ? AND pending = 0 ORDER BY last_seen DESC', me.id, this.now());
    return rows.map(r => ({ id: r.hash.slice(0, 16), created: r.created, last_seen: r.last_seen, expires: r.expires, country: r.country, device: r.device, current: r.hash === me.session }));
  }
  /** Ends one of the person's sessions, by id (see sessions()). */
  async revokeSession(me: Me, id: string): Promise<boolean> {
    if (!/^[0-9a-f]{16}$/.test(id)) return false;
    const row = await this.db.first<{ hash: string }>('SELECT hash FROM sessions WHERE owner = ? AND substr(hash, 1, 16) = ?', me.id, id);
    if (!row) return false;
    await this.db.run('DELETE FROM sessions WHERE hash = ?', row.hash);
    return true;
  }
  /** "Log out other devices": ends every session of the person but this one. */
  async revokeOtherSessions(me: Me) { await this.db.run('DELETE FROM sessions WHERE owner = ? AND hash != ?', me.id, me.session); }

  // ---- Sites ----

  /** An organization's own sites. */
  sites(org: string) { return this.db.all<Site>('SELECT * FROM sites WHERE org = ? ORDER BY created', org); }
  site(id: string) { return this.db.first<Site>('SELECT * FROM sites WHERE id = ?', id); }
  /** The verified site for a site id, if any (for origin checks). */
  verifiedSite(id: string) { return this.db.first<Site>('SELECT * FROM sites WHERE id = ? AND verified = 1 AND org NOT IN (SELECT id FROM orgs WHERE deleted_at IS NOT NULL)', id); }

  /** Adds a domain to an organization. `by`: the person adding it (defaults to the organization, for personal ones). */
  async addSite(org: string, domainInput: unknown, by: string = org): Promise<Site | { error: string }> {
    const domain = normalizeDomain(domainInput);
    if (!domain) return { error: 'Give a domain name such as example.com or blog.example.com.' };
    const mine = await this.db.first<Site>('SELECT * FROM sites WHERE org = ? AND domain = ?', org, domain);
    if (mine) return mine;
    if (await this.db.first('SELECT 1 FROM sites WHERE domain = ? AND verified = 1', domain))
      return { error: `${domain} is already verified by another organization. Ask it to share the site with yours.` };
    const base = domain.replace(/^www\./, '').replace(/[^a-z0-9]+/g, '-').slice(0, 36).replace(/^-+|-+$/g, '').padEnd(3, 'x');
    let id = base;
    for (let n = 2; await this.db.first('SELECT 1 FROM sites WHERE id = ?', id); n++) id = `${base}-${n}`;
    const site: Site = { id, owner: by, org, domain, verify_token: randomToken(18), verified: 0, verified_at: null, created: this.now() };
    await this.db.run('INSERT INTO sites (id, owner, org, domain, verify_token, verified, created) VALUES (?, ?, ?, ?, ?, 0, ?)', id, by, org, domain, site.verify_token, site.created);
    return site;
  }

  async markVerified(site: Site): Promise<{ ok: true } | { error: string }> {
    if (await this.db.first('SELECT 1 FROM sites WHERE domain = ? AND verified = 1 AND id != ?', site.domain, site.id))
      return { error: `${site.domain} is already verified by another organization.` };
    await this.db.run('UPDATE sites SET verified = 1, verified_at = ? WHERE id = ?', this.now(), site.id);
    return { ok: true };
  }

  async setIdle(site: string, choice: 'bank' | 'off' | 'math') { await this.db.run('UPDATE sites SET idle = ? WHERE id = ?', choice, site); }
  /** Readers' answers given before this time (ms) are forgotten: the banner asks again ("Ask every reader again"). */
  async resetConsent(site: string, at: number) { await this.db.run('UPDATE sites SET consent_reset = ? WHERE id = ?', at, site); }

  async removeSite(site: Site) {
    await this.db.batch([
      ['DELETE FROM api_keys WHERE site = ?', site.id],
      ['DELETE FROM site_shares WHERE site = ?', site.id],
      ['DELETE FROM sites WHERE id = ?', site.id]
    ]);
  }

  // ---- API keys ----

  /** A new key, shown once. Only its hash is stored. role: read (list jobs) or jobs (also create and control jobs). */
  async createApiKey(site: string, label: string, role: KeyRole = 'jobs', by: string | null = null): Promise<{ key: string; prefix: string; role: KeyRole }> {
    const key = `pw_${randomToken(30)}`;
    const prefix = key.slice(0, 10);
    await this.db.run('INSERT INTO api_keys (hash, prefix, site, label, created, role, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
      await sha256(key), prefix, site, label.slice(0, 60) || 'API key', this.now(), role, by);
    return { key, prefix, role };
  }
  apiKeys(site: string) {
    return this.db.all<ApiKeyInfo>('SELECT k.prefix, k.label, k.role, k.created, k.last_used, o.email AS created_by_email FROM api_keys k LEFT JOIN owners o ON o.id = k.created_by WHERE k.site = ? ORDER BY k.created', site);
  }
  async revokeApiKey(site: string, prefix: string): Promise<boolean> {
    if (!(await this.db.first('SELECT 1 FROM api_keys WHERE site = ? AND prefix = ?', site, prefix))) return false;
    await this.db.run('DELETE FROM api_keys WHERE site = ? AND prefix = ?', site, prefix);
    return true;
  }

  /** The site an API key belongs to and its role. Last use is recorded at most once a minute. */
  async apiKey(key: string): Promise<{ site: string; role: KeyRole } | null> {
    if (!/^pw_[A-Za-z0-9_-]{20,60}$/.test(key)) return null;
    const hash = await sha256(key);
    const row = await this.db.first<{ site: string; role: string; last_used: number | null }>('SELECT site, role, last_used FROM api_keys WHERE hash = ?', hash);
    if (!row) return null;
    if (!row.last_used || this.now() - row.last_used > 60_000) await this.db.run('UPDATE api_keys SET last_used = ? WHERE hash = ?', this.now(), hash);
    return { site: row.site, role: row.role in KEY_ROLES ? row.role as KeyRole : 'read' };
  }
  /** The site an API key belongs to. */
  async apiKeySite(key: string): Promise<string | null> { return (await this.apiKey(key))?.site ?? null; }
}
