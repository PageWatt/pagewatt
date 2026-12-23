// Payment routes (SPEC §8, M5 part 3). Stripe test mode until the legal check (stripe.ts refuses live keys).
//
// With SETTLEMENT "direct" none of this runs: buyers pay sites themselves (direct.ts, direct-routes.ts).
//
// Organization (dashboard session; the session's current organization pays and is paid):
//   GET    /v1/me/money                          card, usage, charges, disputes; Connect account, earnings, transfers  billing.view
//   (every POST below needs billing.manage: owner, admin or billing)
//   POST   /v1/me/money/portal                   → {url} Stripe customer portal: card, invoices, billing details
//   POST   /v1/me/money/card/refresh             after the portal: keeps which card Stripe will charge
//   POST   /v1/me/money/payouts {country}        → {url} Stripe Connect onboarding (Express) to be paid
//   POST   /v1/me/money/payouts/refresh          re-reads whether payouts are enabled
//   POST   /v1/me/money/payouts/dashboard        → {url} the site owner's Stripe Express dashboard (payouts, bank, tax forms)
//   POST   /v1/me/money/disputes {charge, reason}
// Admin (admin token):
//   GET    /v1/admin/money                       totals, open disputes, recent charges and transfers
//   POST   /v1/admin/money/run {payouts?}        billing now: import receipts, charge (and pay out)
//   GET    /v1/admin/money/reconcile             PageWatt's records against Stripe, to the cent
//   POST   /v1/admin/disputes/:id {refundCents|null, note}
//
// The hourly cron runs billing; on Mondays (UTC) it also pays out.

import { body, fail, json, sameSecret, type Env } from './http.ts';
import { d1 } from './db.ts';
import { can, currentMember, denied } from './iam.ts';
import { audit } from './org-routes.ts';
import { Money, NANO_PER_CENT, MIN_CHARGE_CENTS, DISPUTE_DAYS } from './money.ts';
import type { Owners } from './owners.ts';
import { Direct } from './direct.ts';
import { directAdminView, directRoutes, isDirect, ownOrgs, runDirect } from './direct-routes.ts';
import { stripeFor, stripeV2For, testMode, type StripeCall } from './stripe.ts';

const marketDO = (env: Env) => env.MARKET.get(env.MARKET.idFromName('global'));
const dashboard = (env: Env) => (env.DASHBOARD_ORIGIN ?? 'https://dashboard.pagewatt.com').replace(/\/$/, '');
const usd = (nano: number) => Math.round(nano / NANO_PER_CENT) / 100;

/** Imports new receipts, charges payers, stops the bids of payers whose card failed, and pays out if asked. */
export async function runBilling(env: Env, opts: { payouts?: boolean } = {}) {
  if (!env.DB) return { skipped: 'no database' };
  if (isDirect(env)) return runDirect(env);
  const money = new Money(d1(env.DB), stripeFor(env));
  let imported = 0;
  for (let from = await money.lastHour(), i = 0; i < 20; i++) {
    const page = await marketDO(env).receiptsFrom(from, 1000);
    imported += await money.importReceipts(page);
    if (page.length < 1000) break;
    from = page[page.length - 1]!.hour;
  }
  const { charged, failed } = await money.charge();
  let stopped = 0;
  for (const payer of new Set(failed)) {
    const sites = await env.DB.prepare('SELECT id FROM sites WHERE org = ?').bind(payer).all<{ id: string }>();
    stopped += await marketDO(env).cancelOwners([`buyer:${payer}`, ...sites.results.map(s => `site:${s.id}`)]);
  }
  const transfers = opts.payouts ? await money.payout() : [];
  return { imported, charged: charged.length, chargedCents: charged.reduce((s, c) => s + c.cents, 0), failed: failed.length, bidsStopped: stopped, transfers: transfers.length, transferredCents: transfers.filter(t => t.state === 'succeeded').reduce((s, t) => s + t.cents, 0) };
}

/** Countries Stripe Connect recipient accounts can be paid in from a US platform (the common ones; Stripe has the full list). */
const COUNTRIES = new Set(['US', 'FR', 'DE', 'GB', 'ES', 'IT', 'NL', 'BE', 'CH', 'AT', 'IE', 'PT', 'LU', 'SE', 'DK', 'FI', 'NO', 'PL', 'CZ', 'CA', 'AU', 'NZ', 'JP', 'SG', 'HK']);

async function cardLabel(stripe: StripeCall, pm: string): Promise<string> {
  const m = await stripe('GET', `/payment_methods/${pm}`);
  return m.card ? `${m.card.brand} •••• ${m.card.last4}, expires ${String(m.card.exp_month).padStart(2, '0')}/${m.card.exp_year}` : m.type;
}

export async function payRoutes(req: Request, env: Env, owners: Owners, parts: string[]): Promise<Response> {
  if (!env.DB) return fail(501, 'Payments are not enabled on this platform.');
  const stripe = stripeFor(env);
  const money = new Money(d1(env.DB), stripe);

  // ---- Admin ----
  if (parts[1] === 'admin') {
    const bearer = (req.headers.get('authorization') ?? '').replace(/^Bearer /, '');
    if (!env.ADMIN_TOKEN || !(await sameSecret(bearer, env.ADMIN_TOKEN))) return fail(401, 'admin token required');
    const [, , area, what] = parts;
    if (area === 'money' && !what && req.method === 'GET' && isDirect(env)) return json(await directAdminView(env));
    if (area === 'money' && !what && req.method === 'GET') {
      const t = await money.totals();
      return json({
        testMode: testMode(env), enabled: !!stripe, minChargeUsd: MIN_CHARGE_CENTS / 100, disputeDays: DISPUTE_DAYS,
        // Usage exact (nano-dollars → USD, as the market view shows it); charges and transfers stay in cents.
        usage: { gmvUsd: t.usage.amount / 1e9, feesUsd: t.usage.fee / 1e9, referenceHours: t.usage.work / 3.6e6, platformSitesNetUsd: t.usage.platformSites / 1e9 },
        charges: { usd: t.charges.cents / 100, refundedUsd: t.charges.refunded / 100, count: t.charges.count, failed: t.charges.failed },
        transfers: { usd: t.transfers.cents / 100, count: t.transfers.count },
        disputes: await money.disputes('open'),
        recentCharges: await env.DB.prepare('SELECT * FROM charges ORDER BY created DESC LIMIT 50').all().then(r => r.results),
        recentTransfers: await env.DB.prepare('SELECT * FROM transfers ORDER BY created DESC LIMIT 50').all().then(r => r.results)
      });
    }
    if (area === 'money' && what === 'run' && req.method === 'POST')
      return json(await runBilling(env, { payouts: !!(await body<{ payouts?: boolean }>(req))?.payouts }));
    if (area === 'money' && what === 'reconcile' && req.method === 'GET') return json(await money.reconcile());
    if (area === 'disputes' && what && req.method === 'POST') {
      const r = await body<{ refundCents?: number | null; note?: string }>(req);
      const out = await money.decideDispute(what, typeof r?.refundCents === 'number' ? r.refundCents : null, r?.note?.slice(0, 500) ?? null);
      return 'error' in out ? fail(400, out.error) : json(out);
    }
    return fail(404, 'not found');
  }

  // ---- Organization ----
  const member = await currentMember(req, owners);
  if (!member) return fail(401, 'Log in first.');
  const action = req.method === 'GET' ? 'billing.view' : 'billing.manage';
  if (!can(member, action)) return fail(403, denied(action));
  const owner = { id: member.org }; // the organization pays and is paid
  const [, , , what, step] = parts; // v1 me money what step
  const me = (await money.owner(owner.id))!;
  const log = (what: string, detail?: string) => audit(env, req, member, what, member.orgName, detail);

  if (isDirect(env)) return directRoutes(req, env, owner.id, what, step, parts[5], log);

  if (!what && req.method === 'GET') {
    const [payer, payee, disputes] = await Promise.all([money.payer(owner.id), money.payee(owner.id), money.disputesOf(owner.id)]);
    return json({
      enabled: !!stripe, testMode: testMode(env), minChargeUsd: MIN_CHARGE_CENTS / 100, disputeDays: DISPUTE_DAYS,
      card: me.card,
      paying: { usedUsd: usd(payer.used), chargedUsd: usd(payer.charged), unbilledUsd: usd(payer.unbilled), charges: payer.charges.slice(0, 50).map(c => ({ id: c.id, usd: c.cents / 100, refundedUsd: c.refunded / 100, state: c.state, error: c.error, created: c.created, invoiceUrl: c.invoice_url ?? null })), disputes },
      earning: { account: !!me.stripe_account, payoutsEnabled: !!me.payouts_enabled, earnedUsd: usd(payee.earned), paidByBuyersUsd: usd(payee.paidByBuyers), payableUsd: usd(payee.payable), sentUsd: usd(payee.sent),
        transfers: payee.transfers.slice(0, 50).map(t => ({ id: t.id, usd: t.cents / 100, state: t.state, error: t.error, created: t.created })) }
    });
  }
  if (!stripe) return fail(503, 'Payments are not set up on this platform yet.');

  // Card and invoices are managed on Stripe: the customer portal (add or change the card, invoices, billing details).
  if (what === 'portal' && req.method === 'POST') {
    let customer = me.stripe_customer;
    if (!customer) {
      customer = (await stripe('POST', '/customers', { email: member.email, description: `PageWatt: ${member.orgName}`, metadata: { pagewatt_org: owner.id } }, `customer-${owner.id}`)).id as string;
      await money.setCustomer(owner.id, customer);
    } else await stripe('POST', `/customers/${customer}`, { email: member.email }); // so Stripe can email invoices (to whoever manages billing last)
    const s = await stripe('POST', '/billing_portal/sessions', { customer, return_url: `${dashboard(env)}/billing?portal=1` });
    return json({ url: s.url });
  }
  // After the portal: keeps which card Stripe will charge (the customer's default, or their only card).
  if (what === 'card' && step === 'refresh' && req.method === 'POST') {
    if (!me.stripe_customer) return json({ card: null });
    const c = await stripe('GET', `/customers/${me.stripe_customer}`);
    let pm: string | null = typeof c.invoice_settings?.default_payment_method === 'string' ? c.invoice_settings.default_payment_method : null;
    if (!pm) {
      const list = await stripe('GET', '/payment_methods', { customer: me.stripe_customer, type: 'card', limit: 1 });
      pm = list.data?.[0]?.id ?? null;
      if (pm) await stripe('POST', `/customers/${me.stripe_customer}`, { invoice_settings: { default_payment_method: pm } });
    }
    const label = pm ? await cardLabel(stripe, pm) : null;
    await money.setPaymentMethod(owner.id, pm, label);
    if (pm !== me.stripe_payment_method) await log('billing.card', label ?? 'removed');
    return json({ card: label });
  }

  if (what === 'payouts' && !step && req.method === 'POST') {
    // Accounts v2: a "recipient" account that receives transfers, with Stripe's Express dashboard.
    const v2 = stripeV2For(env)!;
    let account = me.stripe_account;
    if (!account) {
      const country = String((await body<{ country?: string }>(req))?.country ?? '').toUpperCase();
      if (!COUNTRIES.has(country)) return fail(400, `country: one of ${[...COUNTRIES].join(', ')}`);
      const a = await v2('POST', '/v2/core/accounts', {
        contact_email: member.email, identity: { country }, dashboard: 'express',
        defaults: { responsibilities: { fees_collector: 'application', losses_collector: 'application' } },
        configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
        metadata: { pagewatt_org: owner.id }
      }, `account-${owner.id}-${country}`);
      account = a.id as string;
      await money.setAccount(owner.id, account, false);
      await log('billing.payouts', `Stripe Connect account created (${country})`);
    }
    const link = await v2('POST', '/v2/core/account_links', {
      account, use_case: { type: 'account_onboarding', account_onboarding: { refresh_url: `${dashboard(env)}/billing?payouts=retry`, return_url: `${dashboard(env)}/billing?payouts=done` } }
    });
    return json({ url: link.url });
  }
  // Sites follow their payouts, bank details and tax forms in Stripe's Express dashboard.
  if (what === 'payouts' && step === 'dashboard' && req.method === 'POST') {
    if (!me.stripe_account) return fail(404, 'No payout account yet.');
    return json({ url: (await stripe('POST', `/accounts/${me.stripe_account}/login_links`)).url });
  }
  if (what === 'payouts' && step === 'refresh' && req.method === 'POST') {
    if (!me.stripe_account) return fail(404, 'No payout account yet.');
    const a = await stripeV2For(env)!('GET', `/v2/core/accounts/${me.stripe_account}?include=configuration.recipient&include=requirements`);
    const enabled = a.configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers?.status === 'active';
    await money.setAccount(owner.id, me.stripe_account, enabled);
    const due = (a.requirements?.entries ?? []).filter((e: any) => e.awaiting_action_from === 'user').map((e: any) => e.description);
    return json({ payoutsEnabled: enabled, due });
  }

  if (what === 'disputes' && !step && req.method === 'POST') {
    const r = await body<{ charge?: string; reason?: string }>(req);
    const out = await money.openDispute(owner.id, String(r?.charge ?? ''), r?.reason);
    if ('error' in out) return fail(400, out.error);
    await log('billing.dispute', `charge ${String(r?.charge ?? '').slice(0, 8)}`);
    return json(out, 201);
  }
  return fail(404, 'not found');
}

/** Why an organization cannot pay for market work now, or null: no agreement or overdue payments (direct), no saved card (Stripe). */
export async function payProblem(env: Env, org: string): Promise<string | null> {
  if (env.DB && isDirect(env)) return (await ownOrgs(env)).includes(org) ? null : new Direct(d1(env.DB)).buyProblem(org);
  if (!env.DB || !stripeFor(env)) return null; // payments off (self-hosted, local): nothing to check
  return (await new Money(d1(env.DB), null).owner(org))?.stripe_payment_method ? null
    : 'Save a payment method first (dashboard, Billing). In test mode, use a Stripe test card such as 4242 4242 4242 4242.';
}
/** Why an organization cannot sell capacity now, or null. */
export async function sellProblem(env: Env, org: string): Promise<string | null> {
  if (!env.DB || !isDirect(env)) return null;
  // PageWatt's own organizations sell to its own bids, which pay nobody: no payment details needed (see sellerTerms).
  if ((await ownOrgs(env)).includes(org)) return null;
  return new Direct(d1(env.DB)).sellProblem(org);
}
