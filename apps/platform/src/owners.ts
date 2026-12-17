// Site owners: login links, sessions, sites and API keys (SPEC.md §3.1, M3).

import { randomToken, sha256, type Db } from './db.ts';

export const SESSION_DAYS = 30;
export const LOGIN_LINK_MINUTES = 15;
/** Login links per email: one a minute, five an hour. */
const LINK_GAP_MS = 60_000, LINKS_PER_HOUR = 5;

export interface Owner { id: string; email: string }
export interface Site { id: string; owner: string; domain: string; verify_token: string; verified: number; verified_at: number | null; created: number; idle?: 'bank' | 'donate' | 'off' }
export interface ApiKeyInfo { prefix: string; label: string; created: number; last_used: number | null }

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

  /** The owner with this verified email, created on first login. */
  async ownerFor(email: string): Promise<Owner> {
    const found = await this.db.first<Owner>('SELECT id, email FROM owners WHERE email = ?', email);
    if (found) return found;
    const owner = { id: crypto.randomUUID(), email };
    await this.db.run('INSERT OR IGNORE INTO owners (id, email, created) VALUES (?, ?, ?)', owner.id, email, this.now());
    return (await this.db.first<Owner>('SELECT id, email FROM owners WHERE email = ?', email))!;
  }

  async createSession(owner: string): Promise<string> {
    const token = randomToken();
    await this.db.run('INSERT INTO sessions (hash, owner, expires) VALUES (?, ?, ?)', await sha256(token), owner, this.now() + SESSION_DAYS * 864e5);
    return token;
  }

  async sessionOwner(token: string | null): Promise<Owner | null> {
    if (!token) return null;
    return this.db.first<Owner>('SELECT o.id, o.email FROM sessions s JOIN owners o ON o.id = s.owner WHERE s.hash = ? AND s.expires > ?', await sha256(token), this.now());
  }

  async endSession(token: string) { await this.db.run('DELETE FROM sessions WHERE hash = ?', await sha256(token)); }

  // ---- Sites ----

  sites(owner: string) { return this.db.all<Site>('SELECT * FROM sites WHERE owner = ? ORDER BY created', owner); }
  site(id: string) { return this.db.first<Site>('SELECT * FROM sites WHERE id = ?', id); }
  /** The verified site for a site id, if any (for origin checks). */
  verifiedSite(id: string) { return this.db.first<Site>('SELECT * FROM sites WHERE id = ? AND verified = 1', id); }

  async addSite(owner: string, domainInput: unknown): Promise<Site | { error: string }> {
    const domain = normalizeDomain(domainInput);
    if (!domain) return { error: 'Give a domain name such as example.com or blog.example.com.' };
    const mine = await this.db.first<Site>('SELECT * FROM sites WHERE owner = ? AND domain = ?', owner, domain);
    if (mine) return mine;
    if (await this.db.first('SELECT 1 FROM sites WHERE domain = ? AND verified = 1', domain))
      return { error: `${domain} is already verified by another account.` };
    const base = domain.replace(/^www\./, '').replace(/[^a-z0-9]+/g, '-').slice(0, 36).replace(/^-+|-+$/g, '').padEnd(3, 'x');
    let id = base;
    for (let n = 2; await this.db.first('SELECT 1 FROM sites WHERE id = ?', id); n++) id = `${base}-${n}`;
    const site: Site = { id, owner, domain, verify_token: randomToken(18), verified: 0, verified_at: null, created: this.now() };
    await this.db.run('INSERT INTO sites (id, owner, domain, verify_token, verified, created) VALUES (?, ?, ?, ?, 0, ?)', id, owner, domain, site.verify_token, site.created);
    return site;
  }

  async markVerified(site: Site): Promise<{ ok: true } | { error: string }> {
    if (await this.db.first('SELECT 1 FROM sites WHERE domain = ? AND verified = 1 AND id != ?', site.domain, site.id))
      return { error: `${site.domain} is already verified by another account.` };
    await this.db.run('UPDATE sites SET verified = 1, verified_at = ? WHERE id = ?', this.now(), site.id);
    return { ok: true };
  }

  async setIdle(site: string, choice: 'bank' | 'donate' | 'off') { await this.db.run('UPDATE sites SET idle = ? WHERE id = ?', choice, site); }

  async removeSite(site: Site) {
    await this.db.run('DELETE FROM api_keys WHERE site = ?', site.id);
    await this.db.run('DELETE FROM sites WHERE id = ?', site.id);
  }

  // ---- API keys ----

  /** A new key, shown once. Only its hash is stored. */
  async createApiKey(site: string, label: string): Promise<{ key: string; prefix: string }> {
    const key = `pw_${randomToken(30)}`;
    const prefix = key.slice(0, 10);
    await this.db.run('INSERT INTO api_keys (hash, prefix, site, label, created) VALUES (?, ?, ?, ?, ?)', await sha256(key), prefix, site, label.slice(0, 60) || 'API key', this.now());
    return { key, prefix };
  }
  apiKeys(site: string) { return this.db.all<ApiKeyInfo>('SELECT prefix, label, created, last_used FROM api_keys WHERE site = ? ORDER BY created', site); }
  async revokeApiKey(site: string, prefix: string) { await this.db.run('DELETE FROM api_keys WHERE site = ? AND prefix = ?', site, prefix); }

  /** The site an API key belongs to. */
  async apiKeySite(key: string): Promise<string | null> {
    if (!/^pw_[A-Za-z0-9_-]{20,60}$/.test(key)) return null;
    const hash = await sha256(key);
    const row = await this.db.first<{ site: string }>('SELECT site FROM api_keys WHERE hash = ?', hash);
    if (row) await this.db.run('UPDATE api_keys SET last_used = ? WHERE hash = ?', this.now(), hash);
    return row?.site ?? null;
  }
}
