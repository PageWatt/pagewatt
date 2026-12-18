// Roles and permissions (SPEC §3.5). One table, one check: every route asks can(member, action, resource).
//
// A member acts for one organization at a time (their session's current organization). A resource is
// something that belongs to an organization, such as a site. When a site belongs to another organization
// and was shared with the member's, both the member's role and the share's role must allow the action.

import { cookie, SESSION_COOKIE } from './http.ts';
import type { Me, Owners } from './owners.ts';

export type Role = 'owner' | 'admin' | 'developer' | 'billing' | 'viewer';
export const ROLES: Role[] = ['owner', 'admin', 'developer', 'billing', 'viewer'];
/** Roles a site can be shared with (limited to that site). */
export const SHARE_ROLES: Role[] = ['viewer', 'developer'];
/** API key roles, and the member role each acts as (on its own site only). */
export const KEY_ROLES = { read: 'viewer', jobs: 'developer' } as const satisfies Record<string, Role>;
export type KeyRole = keyof typeof KEY_ROLES;

export const ROLE_INFO: Record<Role, string> = {
  owner: 'Everything, including owners and ownership. Every organization has at least one owner.',
  admin: 'Everything except changing owners: members, sites, sharing, jobs, API keys, billing, audit log.',
  developer: 'Jobs, webhooks and API keys on all sites. No billing, no members.',
  billing: 'Billing only: card, payouts, charges, disputes. Read-only elsewhere.',
  viewer: 'Read-only.'
};

const ALL: Role[] = ROLES;
const ADMINS: Role[] = ['owner', 'admin'];
const BUILDERS: Role[] = ['owner', 'admin', 'developer'];
const PAYERS: Role[] = ['owner', 'admin', 'billing'];

/** Role → allowed actions, as one table (action → roles). */
export const PERMISSIONS = {
  'org.view': ALL,            // see the organization, its members and sites
  'org.edit': ADMINS,         // rename; drop a site another organization shared with it
  'members.manage': ADMINS,   // invite, change roles, remove (not owners: see owners.manage)
  'owners.manage': ['owner'] as Role[], // make or remove owners, transfer ownership
  'audit.view': ADMINS,       // audit log and its CSV export
  'sites.add': ADMINS,        // add a domain
  'site.view': ALL,           // a site, its jobs, capacity, earnings and receipts
  'site.manage': ADMINS,      // verify, remove, idle choice, selling, sharing with other organizations
  'jobs.manage': BUILDERS,    // create, pause, resume, cancel jobs; credits for outside help; webhooks
  'keys.manage': BUILDERS,    // site API keys
  'market.spend': ADMINS,     // speed-up bids, buyer profile, buyer signing keys, cancelling orders
  'billing.view': PAYERS,     // card, charges, earnings, transfers
  'billing.manage': PAYERS,   // save or remove a card, payouts onboarding, disputes
  'fleet.view': ALL,          // private fleet: devices, jobs, results (results are ciphertext the member's own key opens)
  'fleet.enroll': ALL,        // lend one's own device to the organization's private jobs
  'fleet.jobs': BUILDERS,     // create, pause, cancel private-fleet jobs
  'fleet.admin': ADMINS       // approve devices (wrap the key), remove devices, rotate the key, idle choice
} satisfies Record<string, Role[]>;
export type Action = keyof typeof PERMISSIONS;

export const isRole = (r: unknown): r is Role => typeof r === 'string' && (ROLES as string[]).includes(r);
export const allows = (role: Role, action: Action) => PERMISSIONS[action].includes(role);
/** The actions a role allows, for the dashboard to show or hide controls. */
export const actionsOf = (role: Role) => (Object.keys(PERMISSIONS) as Action[]).filter(a => allows(role, a));

/** Who is acting: a member of `org` with `role` (a person, or an API key acting as a role). */
export interface Principal { org: string; role: Role }
/** Something owned by an organization; shareRole: its share's role when it was shared with the principal's organization. */
export interface Resource { org: string | null; shareRole?: Role | null }

export function can(member: Principal | null, action: Action, resource?: Resource): boolean {
  if (!member || !allows(member.role, action)) return false;
  if (!resource || resource.org === member.org) return true;
  return !!resource.shareRole && allows(resource.shareRole, action);
}

export const denied = (action: Action) => `Your role can't do this (${action}). Ask an owner or admin of the organization.`;

/**
 * The logged-in member, with their current organization and role (one database read). Changes must
 * carry the header "x-pagewatt: dashboard": another site can't send a custom header with the cookie
 * (CORS never allows it here), and the cookie is SameSite=Lax.
 */
export async function currentMember(req: Request, owners: Owners): Promise<Me | null> {
  if (req.method !== 'GET' && req.headers.get('x-pagewatt') !== 'dashboard') return null;
  if (seen.has(req)) return seen.get(req)!;
  const me = await owners.sessionOwner(cookie(req, SESSION_COOKIE));
  seen.set(req, me);
  return me;
}
/** One session read per request, even when several layers ask. */
const seen = new WeakMap<Request, Me | null>();

/**
 * Routes a member restricted to enrolling in 2FA may still use (see Me.restricted): their own security
 * page, sessions, export/deletion of their account, their list of organizations and switching, and
 * reading the current organization (to show its policy).
 */
export function allowedWhileRestricted(method: string, parts: string[]): boolean {
  const [, , area, a] = parts; // v1 me <area> <a>
  if (!area) return method === 'GET';
  if (area === 'security' || area === 'sessions' || area === 'account' || area === 'trusted') return true;
  if (area === 'orgs') return method === 'GET' || (!!a && parts[4] === 'switch');
  if (area === 'org') return method === 'GET' && !a;
  return false;
}

export const ENROLL_FIRST = 'This organization requires two-factor authentication. Set it up in Account security first.';

/** Request facts kept with sessions and the audit log: country (CF-IPCountry) and a short device label. Never the IP. */
export function requestMeta(req: Request): { country: string | null; device: string | null } {
  const c = req.headers.get('cf-ipcountry');
  return { country: c && /^[A-Z]{2}$/.test(c) && c !== 'XX' && c !== 'T1' ? c : null, device: deviceLabel(req.headers.get('user-agent')) };
}

/** "Chrome on Windows": enough to recognize a session, nothing more. */
export function deviceLabel(ua: string | null): string | null {
  if (!ua) return null;
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : null;
  return os ? `${browser} on ${os}` : browser;
}
