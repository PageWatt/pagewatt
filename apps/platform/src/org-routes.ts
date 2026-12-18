// Organization routes (SPEC §3.5), for the logged-in person through the dashboard. All act on the
// session's current organization, with the role checks of iam.ts.
//
//   GET    /v1/me/orgs                        my organizations and my role in each
//   POST   /v1/me/orgs {name}                 create one (I become its owner)
//   POST   /v1/me/orgs/:id/switch             work on another of my organizations (kept with the session)
//   GET    /v1/me/org                         current organization: members, invitations, shared sites, API keys, my permissions
//   PUT    /v1/me/org {name}                  rename                                         org.edit
//   POST   /v1/me/org/invites {email, role}   invite by email (7 days, single use)          members.manage (owner role: owners.manage)
//   DELETE /v1/me/org/invites/:id             withdraw an invitation                         members.manage
//   PUT    /v1/me/org/members/:id {role}      change a role                                  members.manage (owners: owners.manage)
//   DELETE /v1/me/org/members/:id             remove a member                                members.manage (owners: owners.manage)
//   POST   /v1/me/org/leave                   leave the organization (not its last owner)
//   POST   /v1/me/org/transfer {member}       make a member owner; I become admin            owners.manage
//   DELETE /v1/me/org/shared/:site            drop a site another organization shared with us org.edit
//   GET    /v1/me/org/audit?before=&limit=    audit log, newest first                        audit.view
//   GET    /v1/me/org/audit.csv               the whole audit log as CSV                     audit.view
//   GET    /v1/me/invites                     invitations sent to my email
//   POST   /v1/me/invites/accept {token|id}   join (the invitation's email must be mine)
//   POST   /v1/me/invites/:id/decline
//   GET    /v1/me/sessions                    my sessions (device, country, last seen)
//   DELETE /v1/me/sessions/:id                end one;  DELETE /v1/me/sessions  end all others ("log out other devices")
// Site sharing (from index.ts, once the site is resolved for the current organization):
//   GET    /v1/me/sites/:id/shares            organizations the site is shared with          site.view
//   POST   /v1/me/sites/:id/shares {org, role} share with another organization (viewer|developer) site.manage
//          org: an organization ID, the name of one of my organizations, or an email (an offer: 202, same answer either way)
//   GET    /v1/me/share-offers                offers sent to my email
//   POST   /v1/me/share-offers/:id/accept     accept into the current organization                org.edit
//   POST   /v1/me/share-offers/:id/decline
//   DELETE /v1/me/sites/:id/shares/:org       stop sharing (or, from the receiving side, drop it: org.edit)

import { dashboard, providers, sendEmail } from './auth.ts';
import { d1 } from './db.ts';
import { body, fail, json, type Env } from './http.ts';
import { actionsOf, can, denied, isRole, requestMeta, ROLE_INFO, ROLES, SHARE_ROLES, type Action, type Role } from './iam.ts';
import { auditCsv, Orgs, type AuditEntry } from './orgs.ts';
import { isProtected, PROTECTED } from './protected.ts';
import { normalizeEmail, type Me, type Owners, type Site } from './owners.ts';

export const orgsFor = (env: Env) => new Orgs(d1(env.DB!));

/** Writes an audit entry for the current organization (or another, for shares), with the request's country. */
export async function audit(env: Env, req: Request, me: Me, action: string, target?: string | null, detail?: string | null, org?: string) {
  if (!env.DB) return;
  const e: AuditEntry = { org: org ?? me.org, actor: me, action, target, detail, country: requestMeta(req).country };
  await orgsFor(env).log(e);
}

const memberView = (m: { owner: string; email: string; role: Role; created: number; totp_enabled?: number | null }) => ({ id: m.owner, email: m.email, role: m.role, joined: m.created, twoFactor: !!m.totp_enabled });

export async function orgRoutes(req: Request, env: Env, owners: Owners, me: Me, parts: string[]): Promise<Response | null> {
  const [, , area, a, b] = parts; // v1 me <area> <a> <b>
  if (area !== 'orgs' && area !== 'org' && area !== 'invites' && area !== 'share-offers' && area !== 'sessions') return null;
  if (!env.DB) return fail(501, 'Organizations need the account database.');
  const orgs = orgsFor(env);
  const need = (action: Action) => (can(me, action) ? null : fail(403, denied(action)));

  // ---- My organizations ----
  if (area === 'orgs') {
    if (!a && req.method === 'GET') return json({ current: me.org, orgs: (await orgs.forOwner(me.id)).map(o => ({ id: o.id, name: o.name, personal: !!o.personal, role: o.role })) });
    if (!a && req.method === 'POST') {
      const out = await orgs.create(me.id, (await body<{ name?: string }>(req))?.name);
      if ('error' in out) return fail(400, out.error);
      await owners.switchOrg(me, out.id);
      await audit(env, req, me, 'org.create', out.id, out.name, out.id);
      return json({ id: out.id, name: out.name }, 201);
    }
    if (a && b === 'switch' && req.method === 'POST')
      return (await owners.switchOrg(me, a)) ? json({ ok: true, current: a }) : fail(404, 'You are not a member of this organization.');
    return fail(404, 'not found');
  }

  // ---- Invitations sent to me ----
  if (area === 'invites') {
    if (!a && req.method === 'GET')
      return json({ invites: (await orgs.invitesFor(me.email)).map(i => ({ id: i.id, org: i.org, name: i.name, role: i.role, invitedBy: i.invited_by_email, created: i.created, expires: i.expires })) });
    if (a === 'accept' && req.method === 'POST') {
      const r = (await body<{ token?: string; id?: string }>(req)) ?? {};
      const out = await orgs.accept(me, r);
      if ('error' in out) return fail(400, out.error);
      await owners.switchOrg(me, out.org);
      await audit(env, req, me, 'invite.accept', me.email, `joined as ${out.role}`, out.org);
      return json({ ok: true, org: out.org, role: out.role });
    }
    if (a && b === 'decline' && req.method === 'POST') {
      const i = await orgs.decline(me.email, a);
      if (!i) return fail(404, 'invitation not found');
      await audit(env, req, me, 'invite.decline', me.email, null, i.org);
      return json({ ok: true });
    }
    return fail(404, 'not found');
  }

  // ---- Site share offers sent to my email (accepted into the current organization) ----
  if (area === 'share-offers') {
    if (!a && req.method === 'GET')
      return json({ offers: (await orgs.shareOffersFor(me.email)).map(f => ({ id: f.id, site: f.site, domain: f.domain, role: f.role, from: f.from_name, by: f.from_email, created: f.created, expires: f.expires })) });
    if (a && b === 'accept' && req.method === 'POST') {
      if (!can(me, 'org.edit')) return fail(403, denied('org.edit'));
      const out = await orgs.acceptShareOffer(me.email, a, me.org);
      if ('error' in out) return fail(400, out.error);
      await audit(env, req, me, 'share.receive', out.domain, `accepted an offer as ${out.role}`);
      await audit(env, req, me, 'site.share', out.domain, `with ${me.orgName} (${me.org}) as ${out.role}, offer accepted by ${me.email}`, out.from);
      return json({ ok: true, site: out.site, role: out.role });
    }
    if (a && b === 'decline' && req.method === 'POST')
      return (await orgs.declineShareOffer(me.email, a)) ? json({ ok: true }) : fail(404, 'offer not found');
    return fail(404, 'not found');
  }

  // ---- My sessions ----
  if (area === 'sessions') {
    if (!a && req.method === 'GET') return json({ sessions: await owners.sessions(me) });
    if (!a && req.method === 'DELETE') { await owners.revokeOtherSessions(me); return json({ ok: true }); }
    if (a && req.method === 'DELETE') return (await owners.revokeSession(me, a)) ? json({ ok: true, current: me.session.startsWith(a) }) : fail(404, 'session not found');
    return fail(404, 'not found');
  }

  // ---- The current organization ----
  if (!a && req.method === 'GET') {
    const org = await orgs.org(me.org);
    if (!org) return fail(404, 'organization not found');
    const manage = can(me, 'members.manage');
    const [members, invites, sharedIn, sharedOut, keys] = await Promise.all([
      orgs.members(me.org), manage ? orgs.invites(me.org) : Promise.resolve([]), orgs.sharedWith(me.org),
      orgs.sharedOut(me.org), can(me, 'keys.manage') || can(me, 'site.manage') ? orgs.apiKeys(me.org) : Promise.resolve([])
    ]);
    return json({
      org: { id: org.id, name: org.name, personal: !!org.personal, created: org.created },
      security: { require2fa: !!org.require_2fa, graceDays: org.require_2fa_grace ?? 0, since: org.require_2fa_since ?? null },
      me: { id: me.id, email: me.email, role: me.role }, permissions: actionsOf(me.role),
      roles: ROLES.map(r => ({ role: r, info: ROLE_INFO[r] })), shareRoles: SHARE_ROLES,
      members: members.map(memberView),
      invites: invites.map(i => ({ id: i.id, email: i.email, role: i.role, invitedBy: i.invited_by_email, created: i.created, expires: i.expires })),
      sharedWithUs: sharedIn.map(s => ({ site: s.id, domain: s.domain, verified: !!s.verified, role: s.share_role, from: { id: s.from_org, name: s.from_name }, since: s.shared })),
      sharedByUs: sharedOut.map(s => ({ site: s.site, domain: s.domain, org: { id: s.org, name: s.name }, role: s.role, since: s.created })),
      apiKeys: keys.map(k => ({ prefix: k.prefix, label: k.label, role: k.role, site: k.site, domain: k.domain, createdBy: k.created_by_email, created: k.created, lastUsed: k.last_used })),
      email: providers(env).email
    });
  }
  if (!a && req.method === 'PUT') {
    const no = need('org.edit'); if (no) return no;
    const out = await orgs.rename(me.org, (await body<{ name?: string }>(req))?.name);
    if ('error' in out) return fail(400, out.error);
    await audit(env, req, me, 'org.rename', me.org, out.name);
    return json(out);
  }

  if (a === 'invites' && !b && req.method === 'POST') {
    const no = need('members.manage'); if (no) return no;
    const r = await body<{ email?: string; role?: string }>(req);
    const email = normalizeEmail(r?.email);
    if (!email) return fail(400, 'email: a valid email address');
    if (r?.role === 'owner' && !can(me, 'owners.manage')) return fail(403, denied('owners.manage'));
    const out = await orgs.invite(me.org, email, r?.role, me.id);
    if ('error' in out) return fail(out.status ?? 400, out.error);
    const link = `${dashboard(env)}/invite#token=${out.token}`;
    const role = r!.role as Role;
    const sent = await sendEmail(env, email, `You're invited to ${me.orgName} on PageWatt`,
      `${me.email} invited you to join "${me.orgName}" on PageWatt as ${role}.\n\nOpen this link and log in with ${email} to accept (valid ${7} days, once):\n\n${link}\n\nIf you don't know them, ignore this email.`,
      `<p>${esc(me.email)} invited you to join <b>${esc(me.orgName)}</b> on PageWatt as <b>${role}</b>.</p><p><a href="${link}">Accept the invitation</a> (log in with ${esc(email)}; valid 7 days, once).</p><p>If you don't know them, ignore this email.</p>`)
      .catch(() => false);
    await audit(env, req, me, 'member.invite', email, `role ${role}`);
    // The link is safe to show the inviter: only someone logged in with the invited email can accept it.
    return json({ id: out.id, email, role, expires: out.expires, sent, ...(sent ? {} : { link }) }, 201);
  }
  if (a === 'invites' && b && req.method === 'DELETE') {
    const no = need('members.manage'); if (no) return no;
    const i = await orgs.revokeInvite(me.org, b);
    if (!i) return fail(404, 'invitation not found');
    await audit(env, req, me, 'invite.revoke', i.email);
    return json({ ok: true });
  }

  if (a === 'members' && b && (req.method === 'PUT' || req.method === 'DELETE')) {
    const no = need('members.manage'); if (no) return no;
    const target = await orgs.member(me.org, b);
    if (!target) return fail(404, 'member not found');
    // The platform owner's ownership can't be taken away by someone else.
    if (target.role === 'owner' && b !== me.id && isProtected(env, b)) return fail(403, PROTECTED);
    if (req.method === 'PUT') {
      const role = (await body<{ role?: string }>(req))?.role;
      if (!isRole(role)) return fail(400, 'role: owner, admin, developer, billing or viewer');
      if ((target.role === 'owner' || role === 'owner') && !can(me, 'owners.manage')) return fail(403, denied('owners.manage'));
      const out = await orgs.setRole(me.org, b, role);
      if ('error' in out) return fail(409, out.error);
      await audit(env, req, me, 'member.role', target.email, `${out.from} → ${role}`);
      return json({ ok: true, role });
    }
    if (target.role === 'owner' && !can(me, 'owners.manage')) return fail(403, denied('owners.manage'));
    const out = await orgs.removeMember(me.org, b);
    if ('error' in out) return fail(409, out.error);
    await audit(env, req, me, b === me.id ? 'member.leave' : 'member.remove', target.email, `was ${target.role}`);
    return json({ ok: true });
  }
  if (a === 'leave' && req.method === 'POST') {
    const out = await orgs.removeMember(me.org, me.id);
    if ('error' in out) return fail(409, out.error);
    await audit(env, req, me, 'member.leave', me.email, `was ${me.role}`);
    return json({ ok: true }); // the next request moves the session to another organization
  }
  if (a === 'transfer' && req.method === 'POST') {
    const no = need('owners.manage'); if (no) return no;
    const to = (await body<{ member?: string }>(req))?.member;
    if (typeof to !== 'string') return fail(400, 'member: the id of the member who becomes owner');
    const out = await orgs.transfer(me.org, me.id, to);
    if ('error' in out) return fail(409, out.error);
    await audit(env, req, me, 'ownership.transfer', out.member.email, `${me.email} is now admin`);
    return json({ ok: true });
  }
  if (a === 'shared' && b && req.method === 'DELETE') {
    const no = need('org.edit'); if (no) return no;
    const site = await orgs.siteFor(b, me.org);
    if (!site || !site.share_role) return fail(404, 'No site with this id is shared with this organization.');
    await orgs.unshare(b, me.org);
    await audit(env, req, me, 'share.drop', site.domain, null);
    await audit(env, req, me, 'share.drop', site.domain, `dropped by ${me.orgName}`, site.org);
    return json({ ok: true });
  }

  if (a === 'audit' && req.method === 'GET') {
    const no = need('audit.view'); if (no) return no;
    const u = new URL(req.url);
    const before = Number(u.searchParams.get('before')) || null, limit = Math.min(200, Math.max(1, Number(u.searchParams.get('limit')) || 50));
    const rows = await orgs.audit(me.org, before, limit);
    return json({ entries: rows.map(r => ({ id: r.id, at: r.at, actor: r.actor_email, action: r.action, target: r.target, detail: r.detail, country: r.country })), more: rows.length === limit });
  }
  if (a === 'audit.csv' && req.method === 'GET') {
    const no = need('audit.view'); if (no) return no;
    const rows: Awaited<ReturnType<Orgs['audit']>> = [];
    for (let before: number | null = null, i = 0; i < 50; i++) { // at most 50,000 rows
      const page = await orgs.audit(me.org, before, 1000);
      rows.push(...page);
      if (page.length < 1000) break;
      before = page[page.length - 1]!.id;
    }
    return new Response(auditCsv(rows), { headers: {
      'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store',
      'content-disposition': `attachment; filename="pagewatt-audit-${new Date().toISOString().slice(0, 10)}.csv"`
    } });
  }
  return fail(404, 'not found');
}

/** Sharing routes for a site already resolved for the current organization (shareRole set when it was shared with us). */
export async function shareRoutes(req: Request, env: Env, me: Me, site: Site & { share_role: Role | null }, parts: string[]): Promise<Response | null> {
  const [, , , , what, ref] = parts; // v1 me sites :id shares :org
  if (what !== 'shares') return null;
  const orgs = orgsFor(env);
  const res = { org: site.org, shareRole: site.share_role };
  if (!ref && req.method === 'GET') {
    if (!can(me, 'site.view', res)) return fail(403, denied('site.view'));
    return json({ shares: (await orgs.sharesOf(site.id)).map(s => ({ org: { id: s.org, name: s.name }, role: s.role, since: s.created })) });
  }
  if (!ref && req.method === 'POST') {
    if (!can(me, 'site.manage', res)) return fail(403, denied('site.manage'));
    const r = await body<{ org?: string; role?: string }>(req);
    const out = await orgs.share(site, typeof r?.org === 'string' ? r.org.trim() : r?.org, r?.role, me.id);
    if ('error' in out) return fail(out.status ?? 400, out.error);
    if ('offer' in out) {
      // Same answer whether or not the address has an account: sharing by email reveals nothing.
      const link = `${dashboard(env)}/org/sites`;
      await sendEmail(env, out.email, `${me.orgName} wants to share ${site.domain} with you on PageWatt`,
        `${me.email} (${me.orgName}) offers you ${r!.role} access to ${site.domain} on PageWatt.\n\nLog in with ${out.email} and open Organization > Shared sites to accept it into one of your organizations (valid 7 days):\n\n${link}\n\nIf you don't know them, ignore this email.`,
        `<p>${esc(me.email)} (${esc(me.orgName)}) offers you <b>${r!.role}</b> access to <b>${esc(site.domain)}</b> on PageWatt.</p><p><a href="${link}">Review the offer</a> (log in with ${esc(out.email)}; valid 7 days).</p><p>If you don't know them, ignore this email.</p>`).catch(() => null);
      await audit(env, req, me, 'site.share', site.domain, `offered to ${out.email} as ${r!.role}`);
      return json({ ok: true, offer: true, message: `If ${out.email} has or creates a PageWatt account, they can accept the offer in Organization > Shared sites for 7 days.` }, 202);
    }
    await audit(env, req, me, 'site.share', site.domain, `with ${out.org.name} (${out.org.id}) as ${r!.role}`);
    await audit(env, req, me, 'share.receive', site.domain, `from ${me.orgName} as ${r!.role}`, out.org.id);
    return json({ ok: true, org: { id: out.org.id, name: out.org.name }, role: r!.role }, 201);
  }
  if (ref && req.method === 'DELETE') {
    // The owning organization stops sharing; the receiving one can drop it too.
    const receiving = ref === me.org && !!site.share_role;
    if (receiving ? !can(me, 'org.edit') : !can(me, 'site.manage', res)) return fail(403, denied(receiving ? 'org.edit' : 'site.manage'));
    await orgs.unshare(site.id, ref);
    await audit(env, req, me, 'site.unshare', site.domain, receiving ? 'dropped by the receiving organization' : `with ${ref}`, receiving ? site.org : undefined);
    await audit(env, req, me, 'site.unshare', site.domain, receiving ? `dropped by ${me.orgName}` : `by ${me.orgName}`, receiving ? me.org : ref);
    return json({ ok: true });
  }
  return fail(404, 'not found');
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
