// Organizations (SPEC §3.5): members and roles, invitations, sites shared between organizations, audit log.
// Routes are in org-routes.ts; the role table and the permission check in iam.ts.

import { randomToken, sha256, type Db } from './db.ts';
import { isRole, SHARE_ROLES, type Role } from './iam.ts';
import type { Site } from './owners.ts';

export const INVITE_DAYS = 7;
/** Invitations an organization may send: per hour and per day. */
export const INVITES_PER_HOUR = 20, INVITES_PER_DAY = 100;
/** Organizations one person may create. */
export const MAX_ORGS_CREATED = 20;

export interface Org { id: string; name: string; personal: number; created: number }
export interface MyOrg extends Org { role: Role }
export interface MemberRow { owner: string; email: string; role: Role; created: number; invited_by: string | null; totp_enabled?: number | null }
export interface InviteRow { id: string; org: string; email: string; role: Role; invited_by: string; created: number; expires: number; accepted: number | null; revoked: number | null }
export interface ShareRow { site: string; org: string; role: Role; created: number; created_by: string; name: string }
export interface AuditRow { id: number; org: string; at: number; actor: string | null; actor_email: string | null; action: string; target: string | null; detail: string | null; country: string | null }
export interface AuditEntry { org: string; actor?: { id: string; email: string } | null; action: string; target?: string | null; detail?: string | null; country?: string | null }

/** The statements that create an organization with its first owner. */
export function newOrgStatements(id: string, name: string, personal: boolean, owner: string, now: number): Array<[string, ...Array<string | number | null>]> {
  return [
    ['INSERT OR IGNORE INTO orgs (id, name, personal, created) VALUES (?, ?, ?, ?)', id, name, personal ? 1 : 0, now],
    ['INSERT OR IGNORE INTO members (org, owner, role, created) VALUES (?, ?, ?, ?)', id, owner, 'owner', now]
  ];
}

const cleanName = (input: unknown) => typeof input === 'string' ? input.trim().replace(/\s+/g, ' ').slice(0, 80) : '';

export class Orgs {
  constructor(private db: Db, private now: () => number = () => Date.now()) {}

  // ---- Organizations ----

  /** The organizations a person belongs to, with their role: personal first. */
  forOwner(owner: string) {
    return this.db.all<MyOrg>('SELECT g.id, g.name, g.personal, g.created, m.role FROM members m JOIN orgs g ON g.id = m.org WHERE m.owner = ? AND g.deleted_at IS NULL ORDER BY g.personal DESC, g.name', owner);
  }
  org(id: string) { return this.db.first<Org & { require_2fa?: number; require_2fa_since?: number | null; require_2fa_grace?: number }>('SELECT id, name, personal, created, require_2fa, require_2fa_since, require_2fa_grace FROM orgs WHERE id = ?', id); }

  async create(owner: string, nameInput: unknown): Promise<Org | { error: string }> {
    const name = cleanName(nameInput);
    if (name.length < 2) return { error: 'name: 2 to 80 characters, e.g. your company or team' };
    const made = await this.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM members m JOIN orgs g ON g.id = m.org WHERE m.owner = ? AND m.role = 'owner' AND g.personal = 0`, owner);
    if ((made?.n ?? 0) >= MAX_ORGS_CREATED) return { error: `At most ${MAX_ORGS_CREATED} organizations per person.` };
    const id = crypto.randomUUID();
    await this.db.batch(newOrgStatements(id, name, false, owner, this.now()));
    return (await this.org(id))!;
  }

  async rename(org: string, nameInput: unknown): Promise<{ ok: true; name: string } | { error: string }> {
    const name = cleanName(nameInput);
    if (name.length < 2) return { error: 'name: 2 to 80 characters' };
    await this.db.run('UPDATE orgs SET name = ? WHERE id = ?', name, org);
    return { ok: true, name };
  }

  // ---- Members ----

  members(org: string) {
    return this.db.all<MemberRow>(`SELECT m.owner, o.email, m.role, m.created, m.invited_by, o.totp_enabled FROM members m JOIN owners o ON o.id = m.owner WHERE m.org = ?
      ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'developer' THEN 2 WHEN 'billing' THEN 3 ELSE 4 END, o.email`, org);
  }
  member(org: string, owner: string) {
    return this.db.first<MemberRow>('SELECT m.owner, o.email, m.role, m.created, m.invited_by FROM members m JOIN owners o ON o.id = m.owner WHERE m.org = ? AND m.owner = ?', org, owner);
  }
  private async owners(org: string) { return (await this.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM members WHERE org = ? AND role = 'owner'`, org))?.n ?? 0; }

  /** Changes a member's role. The last owner can't stop being an owner. */
  async setRole(org: string, owner: string, role: unknown): Promise<{ ok: true; from: Role } | { error: string }> {
    if (!isRole(role)) return { error: 'role: owner, admin, developer, billing or viewer' };
    const m = await this.member(org, owner);
    if (!m) return { error: 'member not found' };
    if (m.role === 'owner' && role !== 'owner' && (await this.owners(org)) <= 1) return { error: 'An organization needs at least one owner: make someone else owner first.' };
    await this.db.run('UPDATE members SET role = ? WHERE org = ? AND owner = ?', role, org, owner);
    return { ok: true, from: m.role };
  }

  /** Removes a member (or a member leaving). The last owner can't leave. */
  async removeMember(org: string, owner: string): Promise<{ ok: true; member: MemberRow } | { error: string }> {
    const m = await this.member(org, owner);
    if (!m) return { error: 'member not found' };
    if (m.role === 'owner' && (await this.owners(org)) <= 1) return { error: 'The last owner can\'t leave: transfer ownership first.' };
    await this.db.run('DELETE FROM members WHERE org = ? AND owner = ?', org, owner);
    return { ok: true, member: m };
  }

  /** Makes another member the owner; the current owner becomes an admin. */
  async transfer(org: string, from: string, to: string): Promise<{ ok: true; member: MemberRow } | { error: string }> {
    if (from === to) return { error: 'You are already an owner.' };
    const m = await this.member(org, to);
    if (!m) return { error: 'Only a member can become owner: invite them first.' };
    await this.db.batch([
      [`UPDATE members SET role = 'owner' WHERE org = ? AND owner = ?`, org, to],
      [`UPDATE members SET role = 'admin' WHERE org = ? AND owner = ? AND role = 'owner'`, org, from]
    ]);
    return { ok: true, member: m };
  }

  // ---- Invitations ----

  /** A new invitation, its token shown once (in the email link). Rate limited per organization. */
  async invite(org: string, email: string, roleInput: unknown, by: string): Promise<{ id: string; token: string; expires: number } | { error: string; status?: number }> {
    if (!isRole(roleInput)) return { error: 'role: owner, admin, developer, billing or viewer' };
    if (await this.db.first('SELECT 1 FROM members m JOIN owners o ON o.id = m.owner WHERE m.org = ? AND o.email = ?', org, email)) return { error: `${email} is already a member.` };
    const day = await this.db.all<{ created: number }>('SELECT created FROM invites WHERE org = ? AND created > ?', org, this.now() - 864e5);
    if (day.length >= INVITES_PER_DAY || day.filter(i => i.created > this.now() - 3600_000).length >= INVITES_PER_HOUR)
      return { error: 'Too many invitations sent recently. Try again later.', status: 429 };
    // A new invitation to the same address replaces the pending one (a "resend").
    await this.db.run('UPDATE invites SET revoked = ? WHERE org = ? AND email = ? AND accepted IS NULL AND revoked IS NULL', this.now(), org, email);
    const token = randomToken(), id = crypto.randomUUID(), expires = this.now() + INVITE_DAYS * 864e5;
    await this.db.run('INSERT INTO invites (id, hash, org, email, role, invited_by, created, expires) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id, await sha256(token), org, email, roleInput, by, this.now(), expires);
    return { id, token, expires };
  }

  /** Pending invitations of an organization. */
  invites(org: string) {
    return this.db.all<InviteRow & { invited_by_email: string | null }>(`SELECT i.id, i.org, i.email, i.role, i.invited_by, i.created, i.expires, i.accepted, i.revoked, o.email AS invited_by_email
      FROM invites i LEFT JOIN owners o ON o.id = i.invited_by WHERE i.org = ? AND i.accepted IS NULL AND i.revoked IS NULL AND i.expires > ? ORDER BY i.created DESC`, org, this.now());
  }
  inviteById(id: string) { return this.db.first<InviteRow>('SELECT id, org, email, role, invited_by, created, expires, accepted, revoked FROM invites WHERE id = ?', id); }
  async revokeInvite(org: string, id: string): Promise<InviteRow | null> {
    const i = await this.inviteById(id);
    if (!i || i.org !== org || i.accepted || i.revoked) return null;
    await this.db.run('UPDATE invites SET revoked = ? WHERE id = ?', this.now(), id);
    return i;
  }

  /** Pending invitations sent to an email address, with the organization's name. */
  invitesFor(email: string) {
    return this.db.all<InviteRow & { name: string; invited_by_email: string | null }>(`SELECT i.id, i.org, i.email, i.role, i.invited_by, i.created, i.expires, i.accepted, i.revoked, g.name, o.email AS invited_by_email
      FROM invites i JOIN orgs g ON g.id = i.org LEFT JOIN owners o ON o.id = i.invited_by
      WHERE i.email = ? AND i.accepted IS NULL AND i.revoked IS NULL AND i.expires > ? ORDER BY i.created DESC`, email, this.now());
  }

  /** Accepts an invitation (by its emailed token, or its id) for the logged-in person, whose email must match. */
  async accept(me: { id: string; email: string }, by: { token?: unknown; id?: unknown }): Promise<{ org: string; role: Role } | { error: string }> {
    const i = typeof by.token === 'string' ? await this.db.first<InviteRow>('SELECT * FROM invites WHERE hash = ?', await sha256(by.token))
      : typeof by.id === 'string' ? await this.inviteById(by.id) : null;
    if (!i) return { error: 'This invitation does not exist.' };
    if (i.email !== me.email) return { error: `This invitation was sent to ${i.email}. Log in with that address to accept it.` };
    if (i.accepted) return { error: 'This invitation was already used.' };
    if (i.revoked) return { error: 'This invitation was withdrawn or replaced by a newer one.' };
    if (i.expires < this.now()) return { error: 'This invitation has expired. Ask for a new one.' };
    await this.db.batch([
      ['INSERT OR IGNORE INTO members (org, owner, role, created, invited_by) VALUES (?, ?, ?, ?, ?)', i.org, me.id, i.role, this.now(), i.invited_by],
      ['UPDATE invites SET accepted = ? WHERE id = ?', this.now(), i.id]
    ]);
    return { org: i.org, role: i.role };
  }

  async decline(email: string, id: string): Promise<InviteRow | null> {
    const i = await this.inviteById(id);
    if (!i || i.email !== email || i.accepted || i.revoked) return null;
    await this.db.run('UPDATE invites SET revoked = ? WHERE id = ?', this.now(), id);
    return i;
  }

  // ---- Sites shared with other organizations ----

  /** A site as seen from an organization: its own, or shared with it (share_role set). One read. */
  siteFor(siteId: string, org: string) {
    return this.db.first<Site & { share_role: Role | null }>(`SELECT s.*, CASE WHEN s.org = ? THEN NULL ELSE sh.role END AS share_role
      FROM sites s LEFT JOIN site_shares sh ON sh.site = s.id AND sh.org = ? WHERE s.id = ? AND (s.org = ? OR sh.org IS NOT NULL)`, org, org, siteId, org);
  }

  async share(site: Site, toOrg: unknown, roleInput: unknown, by: string): Promise<{ ok: true; org: Org } | { error: string }> {
    if (typeof toOrg !== 'string' || !toOrg) return { error: 'org: the organization ID to share with (shown in its Organization settings)' };
    if (!SHARE_ROLES.includes(roleInput as Role)) return { error: 'role: viewer or developer' };
    if (toOrg === site.org) return { error: 'This site already belongs to that organization.' };
    const org = await this.org(toOrg);
    if (!org) return { error: 'No organization with this ID.' };
    await this.db.run('INSERT OR REPLACE INTO site_shares (site, org, role, created, created_by) VALUES (?, ?, ?, ?, ?)', site.id, toOrg, roleInput as Role, this.now(), by);
    return { ok: true, org };
  }
  async unshare(site: string, org: string) { await this.db.run('DELETE FROM site_shares WHERE site = ? AND org = ?', site, org); }
  sharesOf(site: string) {
    return this.db.all<ShareRow>('SELECT sh.site, sh.org, sh.role, sh.created, sh.created_by, g.name FROM site_shares sh JOIN orgs g ON g.id = sh.org WHERE sh.site = ? ORDER BY g.name', site);
  }
  /** Sites other organizations shared with this one, with the owning organization's name. */
  sharedWith(org: string) {
    return this.db.all<Site & { share_role: Role; from_org: string; from_name: string; shared: number }>(`SELECT s.*, sh.role AS share_role, g.id AS from_org, g.name AS from_name, sh.created AS shared
      FROM site_shares sh JOIN sites s ON s.id = sh.site JOIN orgs g ON g.id = s.org WHERE sh.org = ? ORDER BY s.domain`, org);
  }
  /** This organization's sites shared with others. */
  sharedOut(org: string) {
    return this.db.all<ShareRow & { domain: string }>(`SELECT sh.site, sh.org, sh.role, sh.created, sh.created_by, g.name, s.domain
      FROM site_shares sh JOIN sites s ON s.id = sh.site JOIN orgs g ON g.id = sh.org WHERE s.org = ? ORDER BY s.domain, g.name`, org);
  }

  // ---- API keys across an organization's sites ----

  apiKeys(org: string) {
    return this.db.all<{ prefix: string; label: string; role: string; created: number; last_used: number | null; site: string; domain: string; created_by_email: string | null }>(
      `SELECT k.prefix, k.label, k.role, k.created, k.last_used, k.site, s.domain, o.email AS created_by_email
       FROM api_keys k JOIN sites s ON s.id = k.site LEFT JOIN owners o ON o.id = k.created_by WHERE s.org = ? ORDER BY s.domain, k.created`, org);
  }

  // ---- Audit log ----

  async log(e: AuditEntry) {
    await this.db.run('INSERT INTO audit (org, at, actor, actor_email, action, target, detail, country) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      e.org, this.now(), e.actor?.id ?? null, e.actor?.email ?? null, e.action, e.target ?? null, e.detail?.slice(0, 500) ?? null, e.country ?? null);
  }
  /** Newest first; `before` pages back by id. */
  audit(org: string, before: number | null, limit = 100) {
    return before
      ? this.db.all<AuditRow>('SELECT * FROM audit WHERE org = ? AND id < ? ORDER BY id DESC LIMIT ?', org, before, limit)
      : this.db.all<AuditRow>('SELECT * FROM audit WHERE org = ? ORDER BY id DESC LIMIT ?', org, limit);
  }
}

/** Audit rows as CSV (RFC 4180), times in UTC ISO 8601. */
export function auditCsv(rows: AuditRow[]): string {
  // A leading = + - @ would run as a formula in spreadsheets: prefixed with ' to stay text.
  const cell = (v: unknown) => {
    let s = v === null || v === undefined ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n']/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = ['id', 'time_utc', 'actor_email', 'action', 'target', 'detail', 'country'];
  return [head.join(','), ...rows.map(r => [r.id, new Date(r.at).toISOString(), r.actor_email, r.action, r.target, r.detail, r.country].map(cell).join(','))].join('\r\n') + '\r\n';
}
