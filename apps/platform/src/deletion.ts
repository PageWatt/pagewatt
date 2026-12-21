// Account and organization deletion, restore, purge, and "Download my data" (SPEC §3.5).
//
// Deletion is soft for 30 days (GRACE_DAYS): the organization (or account) is disabled at once and can be
// restored by an owner (or, for an account, by logging in again). The hourly cron then purges it in small
// batches (free plan: a few organizations and accounts per run). What must legally stay is kept with names
// and emails replaced by a tombstone id: signed market receipts (ids only), usage, charges, transfers,
// disputes. Stripe keeps its own records; the saved card is detached and the Connect account is listed for
// the platform admin to close.
//
//   GET    /v1/me/account/export                  everything we hold about me and my organizations (JSON)
//   GET    /v1/me/account/deletion                what deleting my account would do, and what blocks it
//   POST   /v1/me/account/delete {confirm, code?} confirm: my email; code: when 2FA is on
//   GET    /v1/me/account/deleted-orgs            organizations I own that are scheduled for deletion
//   POST   /v1/me/account/deleted-orgs/:id/restore
//   GET    /v1/me/org/deletion                    what blocks deleting the current organization   owners.manage
//   POST   /v1/me/org/delete {confirm, code?}     confirm: the organization's name                 owners.manage
//
// Accounts listed in PROTECTED_ACCOUNTS (protected.ts) and organizations they own can't be deleted.

import { dashboard, sendEmail } from './auth.ts';
import { d1, sha256, type Db } from './db.ts';
import { fleetSite } from './fleet.ts';
import { body, fail, json, type Env } from './http.ts';
import { can, denied, requestMeta } from './iam.ts';
import { MIN_CHARGE_CENTS, Money, NANO_PER_CENT } from './money.ts';
import { orgsFor } from './org-routes.ts';
import type { Me, Owner, Owners } from './owners.ts';
import { isProtected, PROTECTED, protectedIds } from './protected.ts';
import { twoFactorFor, verified } from './security.ts';
import { stripeFor } from './stripe.ts';
import { Direct } from './direct.ts';
import { purgeMessages } from './contact.ts';

export const GRACE_DAYS = 30;
/** Per hourly run: organizations and accounts purged (each organization is a few dozen writes). */
export const PURGE_ORGS_PER_RUN = 2, PURGE_ACCOUNTS_PER_RUN = 5;

const queue = (env: Env, id: string) => env.SITES.get(env.SITES.idFromName(id));
const marketDO = (env: Env) => env.MARKET.get(env.MARKET.idFromName('global'));
const usd = (nano: number) => `$${(Math.round(nano / NANO_PER_CENT) / 100).toFixed(2)}`;

export interface Blocker { what: string; fix: string }

/** Money still in flight for an organization: deletion waits until it settles. */
export async function orgBlockers(db: Db, org: string, now = Date.now()): Promise<Blocker[]> {
  const money = new Money(db, null, () => now);
  const out: Blocker[] = [];
  const payer = await money.payer(org);
  if (payer.unbilled >= MIN_CHARGE_CENTS * NANO_PER_CENT)
    out.push({ what: `Unbilled usage: ${usd(payer.unbilled)}.`, fix: 'It is charged automatically at the next hourly billing. Try again once the charge has gone through (Billing tab).' });
  const pending = payer.charges.filter(c => c.state === 'pending');
  if (pending.length) out.push({ what: `${pending.length} charge${pending.length > 1 ? 's' : ''} in progress.`, fix: 'Wait for the charge to succeed or fail (usually within the hour). A failed charge must be paid from the Stripe customer portal.' });
  const failed = payer.charges.filter(c => c.state === 'failed');
  if (failed.length && payer.unbilled > 0) out.push({ what: 'A charge failed and is still owed.', fix: 'Update the card in Billing → Manage card; the next hourly billing charges it again.' });
  const disputes = (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM disputes WHERE payer = ? AND state = 'open'`, org))?.n ?? 0;
  if (disputes) out.push({ what: `${disputes} open dispute${disputes > 1 ? 's' : ''}.`, fix: 'Wait for the platform admin to decide them (Billing tab).' });
  const payee = await money.payee(org);
  const owed = payee.paidByBuyers - payee.sent;
  if (owed >= NANO_PER_CENT) out.push({ what: `Earnings not paid out yet: ${usd(owed)}.`, fix: 'Earnings are paid on Mondays once older than the 7-day dispute window. Finish payouts setup (Billing tab) and wait for the last payout.' });
  const transfers = payee.transfers.filter(t => t.state === 'pending').length;
  if (transfers) out.push({ what: `${transfers} payout${transfers > 1 ? 's' : ''} in progress.`, fix: 'Wait for the payout to finish (Monday).' });
  // Direct payments. A site that does not answer, or disagrees, must not be able to keep an account from being deleted.
  const direct = new Direct(db, () => now);
  const owe = (await direct.tabs({ payer: org })).filter(t => t.openCents >= 1 && t.payable && !t.rejected);
  if (owe.length) out.push({ what: `Owed to sites: ${usd(owe.reduce((s, t) => s + t.owed, 0))}.`, fix: 'Pay each site directly and mark the payment as sent (Billing tab).' });
  const answer = (await direct.tabs({ payee: org })).filter(t => t.sent).length;
  if (answer) out.push({ what: `${answer} payment${answer > 1 ? 's' : ''} from buyers to confirm.`, fix: 'Say whether each payment arrived (Billing tab).' });
  return out;
}

/** True when a protected account owns this organization. */
async function protectedOrg(env: Env, db: Db, org: string) {
  const ids = protectedIds(env);
  if (!ids.size) return false;
  return (await db.all<{ owner: string }>(`SELECT owner FROM members WHERE org = ? AND role = 'owner'`, org)).some(r => ids.has(r.owner));
}

async function sitesOf(db: Db, org: string) { return db.all<{ id: string; domain: string }>('SELECT id, domain FROM sites WHERE org = ?', org); }

/** Disables an organization now (purged after the grace period): stops its sites, cancels its market bids and open orders, withdraws invitations. */
export async function softDeleteOrg(env: Env, req: Request, actor: Owner, org: { id: string; name: string }, withAccount: string | null = null) {
  const db = d1(env.DB!), now = Date.now();
  const sites = await sitesOf(db, org.id);
  await orgsFor(env).log({ org: org.id, actor, action: 'org.delete', target: org.name, detail: `scheduled; purged after ${GRACE_DAYS} days unless restored`, country: requestMeta(req).country });
  await db.batch([
    ['UPDATE orgs SET deleted_at = ?, deleted_by = ?, deleted_with = ? WHERE id = ?', now, actor.id, withAccount, org.id],
    [`UPDATE invites SET revoked = ? WHERE org = ? AND accepted IS NULL AND revoked IS NULL`, now, org.id],
    [`UPDATE orders SET state = 'cancelled', decided = ? WHERE owner = ? AND state IN ('review', 'live')`, now, org.id]
  ]);
  await Promise.allSettled([
    marketDO(env).cancelOwners([`buyer:${org.id}`, ...sites.map(s => `site:${s.id}`)]),
    ...sites.map(s => queue(env, s.id).setStopped(s.id, true))
  ]);
  // Tell the members (when an email service is set up).
  const members = await db.all<{ email: string }>('SELECT o.email FROM members m JOIN owners o ON o.id = m.owner WHERE m.org = ? AND m.owner != ?', org.id, actor.id);
  const until = new Date(now + GRACE_DAYS * 864e5).toISOString().slice(0, 10);
  await Promise.allSettled(members.map(m => sendEmail(env, m.email, `"${org.name}" is scheduled for deletion on PageWatt`,
    `${actor.email} deleted the organization "${org.name}" on PageWatt. Its sites stopped. An owner can restore it until ${until} from ${dashboard(env)}/security; after that it is erased.`,
    `<p>${esc(actor.email)} deleted the organization <b>${esc(org.name)}</b> on PageWatt. Its sites stopped.</p><p>An owner can restore it until ${until} from <a href="${dashboard(env)}/security">Account security</a>; after that it is erased.</p>`)));
}

export async function restoreOrg(env: Env, req: Request, actor: Owner, org: string): Promise<boolean> {
  const db = d1(env.DB!);
  const row = await db.first<{ name: string }>('SELECT name FROM orgs WHERE id = ? AND deleted_at IS NOT NULL', org);
  if (!row) return false;
  await db.run('UPDATE orgs SET deleted_at = NULL, deleted_by = NULL, deleted_with = NULL WHERE id = ?', org);
  await Promise.allSettled((await sitesOf(db, org)).map(s => queue(env, s.id).setStopped(s.id, false)));
  await orgsFor(env).log({ org, actor, action: 'org.restore', target: row.name, detail: 'cancelled orders and market bids stay cancelled', country: requestMeta(req).country });
  return true;
}

/** Logging in to an account scheduled for deletion restores it, with the organizations deleted along with it. */
export async function restoreAccount(env: Env, req: Request, owner: Owner): Promise<boolean> {
  if (!env.DB) return false;
  const db = d1(env.DB);
  if (!(await db.first('SELECT 1 FROM owners WHERE id = ? AND deleted_at IS NOT NULL', owner.id))) return false;
  await db.run('UPDATE owners SET deleted_at = NULL WHERE id = ?', owner.id);
  for (const o of await db.all<{ id: string }>('SELECT id FROM orgs WHERE deleted_with = ? AND deleted_at IS NOT NULL', owner.id)) await restoreOrg(env, req, owner, o.id);
  return true;
}

/** What deleting an account would do: organizations deleted with it, left, and what blocks it. */
export async function accountPlan(env: Env, db: Db, me: Owner) {
  const memberships = await db.all<{ org: string; name: string; personal: number; role: string; members: number; owners: number }>(
    `SELECT g.id AS org, g.name, g.personal, m.role,
       (SELECT COUNT(*) FROM members x WHERE x.org = g.id) AS members,
       (SELECT COUNT(*) FROM members x WHERE x.org = g.id AND x.role = 'owner') AS owners
     FROM members m JOIN orgs g ON g.id = m.org WHERE m.owner = ? AND g.deleted_at IS NULL`, me.id);
  const del: Array<{ id: string; name: string }> = [], leave: Array<{ id: string; name: string }> = [], blockers: Array<Blocker & { org?: string }> = [];
  if (isProtected(env, me.id)) blockers.push({ what: PROTECTED, fix: 'Protected accounts are set by the platform admin.' });
  for (const m of memberships) {
    if (m.members === 1) {
      del.push({ id: m.org, name: m.name });
      for (const b of await orgBlockers(db, m.org)) blockers.push({ ...b, org: m.name });
    } else if (m.role === 'owner' && m.owners === 1) {
      blockers.push({ org: m.name, what: `You are the only owner of "${m.name}", which has other members.`, fix: 'Make another member owner (Organization → Members → Transfer ownership) or delete the organization first.' });
    } else leave.push({ id: m.org, name: m.name });
  }
  return { delete: del, leave, blockers };
}

/** Purges organizations and accounts whose grace period is over: a few per run (hourly cron). */
export async function purgeDeleted(env: Env, now = Date.now()) {
  if (!env.DB) return { orgs: 0, accounts: 0 };
  const db = d1(env.DB), cutoff = now - GRACE_DAYS * 864e5;
  // Expired login links (they hold an email address), sessions and trusted devices are not kept.
  await db.run('DELETE FROM login_links WHERE expires < ?', now - 864e5);
  await db.run('DELETE FROM sessions WHERE expires < ?', now);
  await db.run('DELETE FROM trusted_devices WHERE expires < ?', now);
  await purgeMessages(db, now);
  const orgs = await db.all<{ id: string }>('SELECT id FROM orgs WHERE deleted_at IS NOT NULL AND deleted_at < ? ORDER BY deleted_at LIMIT ?', cutoff, PURGE_ORGS_PER_RUN);
  for (const o of orgs) await purgeOrg(env, db, o.id);
  const accounts = await db.all<{ id: string; email: string }>(
    `SELECT id, email FROM owners WHERE deleted_at IS NOT NULL AND deleted_at < ?
       AND NOT EXISTS (SELECT 1 FROM orgs WHERE deleted_with = owners.id) ORDER BY deleted_at LIMIT ?`, cutoff, PURGE_ACCOUNTS_PER_RUN);
  for (const a of accounts) await purgeAccount(db, a);
  return { orgs: orgs.length, accounts: accounts.length };
}

export const tombstone = async (id: string) => `deleted-${(await sha256(`tombstone:${id}`)).slice(0, 16)}`;

async function purgeOrg(env: Env, db: Db, org: string) {
  const t = await tombstone(org);
  const row = await db.first<{ stripe_customer: string | null; stripe_payment_method: string | null; stripe_account: string | null }>('SELECT stripe_customer, stripe_payment_method, stripe_account FROM orgs WHERE id = ?', org);
  const sites = await sitesOf(db, org);
  // The private fleet's queue (private jobs, encrypted inputs and results) and its market seller entry.
  const fleet = await fleetSite(org);
  // Durable Object data (jobs, results, crawl, webhooks) and the market's seller entries.
  await Promise.allSettled([...sites.map(s => s.id), fleet].flatMap(id => [queue(env, id).wipe(id), marketDO(env).setSeller(id, null)]));
  // Stripe: detach the saved card (Stripe keeps the customer and invoice records it must keep).
  const stripe = stripeFor(env);
  if (stripe && row?.stripe_payment_method) await stripe('POST', `/payment_methods/${row.stripe_payment_method}/detach`).catch(() => null);
  const ids = sites.map(s => s.id);
  const inSites = ids.length ? `(${ids.map(() => '?').join(', ')})` : `('')`;
  await db.batch([
    ...(row?.stripe_account ? [['INSERT OR IGNORE INTO connect_closures (stripe_account, tombstone, at) VALUES (?, ?, ?)', row.stripe_account, t, Date.now()] as [string, ...Array<string | number | null>]] : []),
    [`DELETE FROM api_keys WHERE site IN ${inSites}`, ...ids],
    [`DELETE FROM site_shares WHERE org = ? OR site IN ${inSites}`, org, ...ids],
    ['DELETE FROM sites WHERE org = ?', org],
    ['DELETE FROM recipes WHERE org = ?', org],
    // Private fleet: wrapped keys, devices (public keys, pairing secrets' hashes), settings.
    ['DELETE FROM fleet_keys WHERE org = ?', org],
    ['DELETE FROM fleet_work WHERE contributor IN (SELECT contributor FROM fleet_devices WHERE org = ?)', org],
    ['DELETE FROM fleet_devices WHERE org = ?', org],
    ['DELETE FROM fleet_settings WHERE org = ?', org],
    ['DELETE FROM invites WHERE org = ?', org],
    ['DELETE FROM members WHERE org = ?', org],
    ['DELETE FROM buyer_keys WHERE owner = ?', org],
    ['DELETE FROM buyers WHERE owner = ?', org],
    ['DELETE FROM audit WHERE org = ?', org],
    // Kept for accounting and tax, with the organization replaced by its tombstone id.
    ['UPDATE usage SET payer = ? WHERE payer = ?', t, org],
    ['UPDATE usage SET payee = ? WHERE payee = ?', t, org],
    ['UPDATE charges SET payer = ? WHERE payer = ?', t, org],
    ['UPDATE transfers SET payee = ? WHERE payee = ?', t, org],
    ['UPDATE direct_payments SET payer = ?, reference = NULL WHERE payer = ?', t, org],
    ['UPDATE direct_payments SET payee = ?, reference = NULL WHERE payee = ?', t, org],
    ['DELETE FROM direct_due WHERE payer = ? OR payee = ?', org, org],
    ['DELETE FROM direct_statements WHERE payer = ?', org],
    ['UPDATE disputes SET payer = ?, reason = ? WHERE payer = ?', t, '(deleted)', org],
    [`UPDATE orders SET owner = ?, sample = '', note = NULL WHERE owner = ?`, t, org],
    ['UPDATE sessions SET org = NULL WHERE org = ?', org],
    ['DELETE FROM orgs WHERE id = ?', org]
  ]);
}

async function purgeAccount(db: Db, a: { id: string; email: string }) {
  await db.batch([
    ['DELETE FROM sessions WHERE owner = ?', a.id],
    ['DELETE FROM recovery_codes WHERE owner = ?', a.id],
    ['DELETE FROM totp_failures WHERE owner = ?', a.id],
    ['DELETE FROM trusted_devices WHERE owner = ?', a.id],
    ['DELETE FROM login_links WHERE email = ?', a.email],
    ['DELETE FROM members WHERE owner = ?', a.id],
    // Devices this person enrolled in any private fleet, and the keys wrapped for them.
    ['DELETE FROM fleet_keys WHERE device IN (SELECT id FROM fleet_devices WHERE owner = ?)', a.id],
    ['DELETE FROM fleet_work WHERE contributor IN (SELECT contributor FROM fleet_devices WHERE owner = ?)', a.id],
    ['DELETE FROM fleet_devices WHERE owner = ?', a.id],
    ['UPDATE invites SET email = ? WHERE email = ?', '(deleted)', a.email],
    // Other organizations' audit logs keep the event, without the email.
    ['UPDATE audit SET actor_email = NULL WHERE actor = ?', a.id],
    ['UPDATE audit SET target = ? WHERE target = ?', '(deleted account)', a.email],
    ['DELETE FROM owners WHERE id = ?', a.id]
  ]);
}

/** "Download my data": the account, its organizations and, where the role allows, their sites, jobs, money and audit. */
async function exportData(env: Env, db: Db, me: Me) {
  const account = await db.first<{ id: string; email: string; created: number; totp_enabled: number | null }>('SELECT id, email, created, totp_enabled FROM owners WHERE id = ?', me.id);
  const sessions = await db.all('SELECT created, last_seen, expires, country, device FROM sessions WHERE owner = ? AND pending = 0', me.id);
  const trusted = await db.all('SELECT created, expires, country, device FROM trusted_devices WHERE owner = ?', me.id);
  const orgs = [];
  for (const m of await db.all<{ id: string; name: string; personal: number; created: number; role: string }>(
    'SELECT g.id, g.name, g.personal, g.created, m.role FROM members m JOIN orgs g ON g.id = m.org WHERE m.owner = ?', me.id)) {
    const admin = m.role === 'owner' || m.role === 'admin';
    const sites = await db.all<{ id: string; domain: string; verified: number; created: number }>('SELECT id, domain, verified, created FROM sites WHERE org = ?', m.id);
    const withJobs = await Promise.all(sites.map(async s => ({
      ...s,
      jobs: await queue(env, s.id).jobs().catch(() => null),
      receipts: admin ? await marketDO(env).sellerReceipts(s.id).catch(() => null) : undefined
    })));
    orgs.push({
      id: m.id, name: m.name, personal: !!m.personal, created: m.created, role: m.role, sites: withJobs,
      members: admin ? await db.all('SELECT o.email, m.role, m.created FROM members m JOIN owners o ON o.id = m.owner WHERE m.org = ?', m.id) : undefined,
      recipes: await db.all('SELECT id, name, draft, created FROM recipes WHERE org = ?', m.id),
      // Private fleet: one's own devices (admins: all), the idle choice and the private jobs (their results stay encrypted).
      fleet: {
        settings: await db.first('SELECT idle, key_version, updated FROM fleet_settings WHERE org = ?', m.id),
        devices: await db.all(`SELECT id, label, created, revoked, owner = ? AS mine, secret IS NOT NULL AS paired,
          (SELECT SUM(tasks) FROM fleet_work w WHERE w.contributor = fleet_devices.contributor) AS tasks FROM fleet_devices WHERE org = ?${admin ? '' : ' AND owner = ?'}`,
          ...(admin ? [me.id, m.id] : [me.id, m.id, me.id])),
        jobs: await queue(env, await fleetSite(m.id)).jobs().catch(() => null)
      },
      money: admin || m.role === 'billing' ? {
        usage: await db.all('SELECT hour, bid, seller, payer, payee, work, amount, fee FROM usage WHERE payer = ? OR payee = ?', m.id, m.id),
        charges: await db.all('SELECT id, cents, state, refunded, created, invoice_url FROM charges WHERE payer = ?', m.id),
        transfers: await db.all('SELECT id, cents, state, created FROM transfers WHERE payee = ?', m.id),
        paymentDetails: await db.first('SELECT pay_link, pay_note, tab_limit, auto_confirm, direct_terms FROM orgs WHERE id = ?', m.id),
        directPayments: await db.all('SELECT id, payer, seller, payee, cents, kind, state, auto, reference, created, decided FROM direct_payments WHERE payer = ? OR payee = ?', m.id, m.id),
        statements: await db.all('SELECT at, sellers, cents FROM direct_statements WHERE payer = ?', m.id),
        disputes: await db.all('SELECT id, charge, reason, state, cents, note, created, decided FROM disputes WHERE payer = ?', m.id),
        orders: await db.all('SELECT id, job, market, name, price, budget, state, created FROM orders WHERE owner = ?', m.id)
      } : undefined,
      audit: admin ? await db.all('SELECT at, actor_email, action, target, detail, country FROM audit WHERE org = ? ORDER BY id', m.id) : undefined
    });
  }
  return {
    exported: new Date().toISOString(), note: 'Money amounts in nano-dollars (usage) or cents (charges, transfers). Times in milliseconds since 1970 (usage hours in seconds).',
    account: account && { id: account.id, email: account.email, created: account.created, twoFactor: !!account.totp_enabled }, sessions, trustedDevices: trusted, organizations: orgs
  };
}

/** A 2FA code is required for deletions when 2FA is on. */
async function secondFactorOk(req: Request, env: Env, me: Me, code: unknown): Promise<Response | null> {
  const tf = twoFactorFor(env);
  if (!(await tf.enabled(me.id))) return null;
  if (typeof code !== 'string' || !code.trim()) return fail(400, 'code: a code from your authenticator app (or a recovery code)');
  return verified(req, env, tf, me, code);
}

export async function deletionRoutes(req: Request, env: Env, owners: Owners, me: Me, parts: string[]): Promise<Response | null> {
  const [, , area, a, b, c] = parts;
  const orgArea = area === 'org' && (a === 'deletion' || a === 'delete');
  if (area !== 'account' && !orgArea) return null;
  if (!env.DB) return fail(501, 'Accounts need the account database.');
  const db = d1(env.DB);

  if (area === 'account') {
    if (a === 'export' && req.method === 'GET')
      return new Response(JSON.stringify(await exportData(env, db, me), null, 2), { headers: {
        'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
        'content-disposition': `attachment; filename="pagewatt-my-data-${new Date().toISOString().slice(0, 10)}.json"`
      } });
    if (a === 'deletion' && req.method === 'GET') return json({ ...await accountPlan(env, db, me), graceDays: GRACE_DAYS, protected: isProtected(env, me.id) });
    if (a === 'delete' && req.method === 'POST') {
      if (isProtected(env, me.id)) return fail(403, PROTECTED);
      const r = await body<{ confirm?: string; code?: string }>(req);
      if (typeof r?.confirm !== 'string' || r.confirm.trim().toLowerCase() !== me.email) return fail(400, 'confirm: type your email address to confirm.');
      const no = await secondFactorOk(req, env, me, r.code); if (no) return no;
      const plan = await accountPlan(env, db, me);
      if (plan.blockers.length) return json({ error: 'Your account can\'t be deleted yet.', blockers: plan.blockers }, 409);
      for (const o of plan.leave) {
        await orgsFor(env).log({ org: o.id, actor: me, action: 'member.leave', target: me.email, detail: 'account deleted', country: requestMeta(req).country });
        await db.run('DELETE FROM members WHERE org = ? AND owner = ?', o.id, me.id);
      }
      for (const o of plan.delete) await softDeleteOrg(env, req, me, o, me.id);
      await db.batch([
        ['UPDATE owners SET deleted_at = ? WHERE id = ?', Date.now(), me.id],
        ['DELETE FROM sessions WHERE owner = ?', me.id],
        ['DELETE FROM trusted_devices WHERE owner = ?', me.id]
      ]);
      return json({ ok: true, graceDays: GRACE_DAYS, restore: 'Log in again within the grace period to restore your account.' }, 200, { 'set-cookie': '__Host-pw_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0' });
    }
    if (a === 'deleted-orgs' && !b && req.method === 'GET') {
      const rows = await db.all<{ id: string; name: string; deleted_at: number }>(
        `SELECT g.id, g.name, g.deleted_at FROM members m JOIN orgs g ON g.id = m.org WHERE m.owner = ? AND m.role = 'owner' AND g.deleted_at IS NOT NULL`, me.id);
      return json({ orgs: rows.map(r => ({ id: r.id, name: r.name, deletedAt: r.deleted_at, purgeAfter: r.deleted_at + GRACE_DAYS * 864e5 })) });
    }
    if (a === 'deleted-orgs' && b && c === 'restore' && req.method === 'POST') {
      if (!(await db.first(`SELECT 1 FROM members WHERE org = ? AND owner = ? AND role = 'owner'`, b, me.id))) return fail(404, 'No organization you own is scheduled for deletion with this id.');
      return (await restoreOrg(env, req, me, b)) ? json({ ok: true }) : fail(404, 'This organization is not scheduled for deletion.');
    }
    return fail(404, 'not found');
  }

  // ---- The current organization ----
  if (!can(me, 'owners.manage')) return fail(403, denied('owners.manage'));
  const prot = await protectedOrg(env, db, me.org);
  if (a === 'deletion' && req.method === 'GET')
    return json({ name: me.orgName, personal: me.personal, protected: prot, blockers: prot ? [{ what: PROTECTED, fix: 'Protected accounts are set by the platform admin.' }] : await orgBlockers(db, me.org), graceDays: GRACE_DAYS });
  if (a === 'delete' && req.method === 'POST') {
    if (prot) return fail(403, PROTECTED);
    if (me.personal) return fail(400, 'This is your personal organization: it is deleted with your account (Account security → Delete account).');
    const r = await body<{ confirm?: string; code?: string }>(req);
    if (typeof r?.confirm !== 'string' || r.confirm.trim() !== me.orgName) return fail(400, 'confirm: type the organization\'s name exactly to confirm.');
    const no = await secondFactorOk(req, env, me, r.code); if (no) return no;
    const blockers = await orgBlockers(db, me.org);
    if (blockers.length) return json({ error: 'This organization can\'t be deleted yet.', blockers }, 409);
    await softDeleteOrg(env, req, me, { id: me.org, name: me.orgName });
    return json({ ok: true, graceDays: GRACE_DAYS });
  }
  void owners;
  return fail(404, 'not found');
}

const esc = (s: string) => s.replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);
