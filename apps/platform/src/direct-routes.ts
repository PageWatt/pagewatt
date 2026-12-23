// Direct payments: routes and hourly run (direct.ts holds the rules). Used when SETTLEMENT is "direct".
//
// Organization (dashboard session; billing.view to read, billing.manage to change):
//   GET  /v1/me/money                            mode "direct": terms, how we are paid, tabs we owe and are owed, payments
//   POST /v1/me/money/terms                      agree to pay sites directly (needed before bidding)
//   PUT  /v1/me/money/details {link?, note?, limitUsd?, autoConfirm?}   how buyers pay us, how much one buyer may owe us, unanswered payments
//   POST /v1/me/money/pay {payee, cents, reference?}   "I have paid this seller"
//   POST /v1/me/money/payments/:id/(confirm|reject)            the site's answer
//   POST /v1/me/money/record {buyer, cents, kind}      the seller records a payment it received (paid) or writes it off (waived)
// Admin (pay.ts): GET /v1/admin/money, POST /v1/admin/money/run, as with Stripe.

import { sendEmail } from './auth.ts';
import { protectedIds } from './protected.ts';
import { d1 } from './db.ts';
import { cleanDetails, CONFIRM_DAYS, Direct, DUE_DAYS, STATEMENT_CENTS, type PaymentRow, type Tab } from './direct.ts';
import { body, fail, json, type Env } from './http.ts';
import { Money } from './money.ts';

const marketDO = (env: Env) => env.MARKET.get(env.MARKET.idFromName('global'));
const dashboard = (env: Env) => (env.DASHBOARD_ORIGIN ?? 'https://dashboard.pagewatt.com').replace(/\/$/, '');
const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
export const isDirect = (env: Pick<Env, 'SETTLEMENT'>) => env.SETTLEMENT === 'direct';

/** Emails the people who manage an organization's billing (nothing without an email key). */
async function notify(env: Env, org: string, subject: string, text: string) {
  if (!env.RESEND_API_KEY) return;
  const to = await d1(env.DB!).all<{ email: string }>(`SELECT o.email FROM members m JOIN owners o ON o.id = m.owner WHERE m.org = ? AND m.role IN ('owner', 'billing')`, org);
  const full = `${text}\n\n${dashboard(env)}/billing\n\nThe payment is made between the buyer and the site. PageWatt does not receive or send it.`;
  const html = `<p>${full.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n\n/g, '</p><p>').replace(/\n/g, '<br>')}</p>`;
  await Promise.allSettled(to.map(p => sendEmail(env, p.email, subject, full, html)));
}

/**
 * Names shown to the other party: a seller by its sites (its devices as "Devices of …"), a buyer by its buyer name.
 * A personal organization is named after its email address, which is never shown to others.
 */
async function names(env: Env, tabs: Tab[], payments: PaymentRow[] = [], admin = false) {
  const db = d1(env.DB!), sites = new Map<string, string>(), org = new Map<string, string>();
  for (const id of new Set([...tabs, ...payments].flatMap(t => [t.payer, t.payee]))) {
    const name = (await db.first<{ name: string }>('SELECT name FROM buyers WHERE owner = ?', id))?.name ?? (await db.first<{ name: string }>('SELECT name FROM orgs WHERE id = ?', id))?.name;
    org.set(id, !name ? 'Deleted organization' : name.includes('@') && !admin ? `Account ${id.slice(0, 8)}` : name);
  }
  for (const t of tabs) for (const { site } of t.sites) if (!sites.has(site)) {
    const domain = (await db.first<{ domain: string }>('SELECT domain FROM sites WHERE id = ?', site))?.domain;
    sites.set(site, domain ?? (site.startsWith('fleet-') ? `Devices of ${org.get(t.payee)}` : site));
  }
  const orgName = (id: string) => org.get(id) ?? id, siteName = (id: string) => sites.get(id) ?? id;
  /** The seller's site that did most of this buyer's work, and how many others did some. */
  const seller = (p: { payer: string; payee: string }) => {
    const t = tabs.find(x => x.payer === p.payer && x.payee === p.payee);
    return !t ? orgName(p.payee) : siteName(t.sites[0]!.site) + (t.sites.length > 1 ? ` and ${t.sites.length - 1} other${t.sites.length > 2 ? 's' : ''}` : '');
  };
  return { site: siteName, org: orgName, seller };
}

/** Tells the market who is paid for a site's work and its limit per buyer (after selling starts). */
export async function syncSeller(env: Env, site: string) {
  if (!isDirect(env) || !env.DB) return;
  const t = await new Direct(d1(env.DB)).sellerTerms(site, await ownOrgs(env));
  await marketDO(env).directSync({ terms: [[site, t.org, t.limit]] });
}

/** Organizations owned by the platform's owner (PROTECTED_ACCOUNTS): they never pay money, so their bids run only on their own or the platform's sites. */
export async function ownOrgs(env: Env): Promise<string[]> {
  const ids = [...protectedIds(env)];
  if (!env.DB || !ids.length) return [];
  return (await d1(env.DB).all<{ org: string }>(`SELECT DISTINCT org FROM members WHERE role = 'owner' AND owner IN (${ids.map(() => '?').join(',')})`, ...ids)).map(r => r.org);
}
/** Before a bid is placed: the market must already know that this payer pays nobody. */
export async function syncOwnPayer(env: Env, org: string) {
  if (isDirect(env) && (await ownOrgs(env)).includes(org)) await marketDO(env).directSync({ own: [org] });
}

/** Hourly: receipts become tabs, statements go out, overdue buyers stop, the market's copies are refreshed. */
export async function runDirect(env: Env, now = Date.now()) {
  const db = d1(env.DB!), direct = new Direct(db, () => now), money = new Money(db, null), m = marketDO(env);
  const info = await m.directInfo();
  let imported = 0;
  for (let from = await money.lastHour(), i = 0; i < 20; i++) {
    const page = await m.receiptsFrom(from, 1000);
    imported += await money.importReceipts(page, info.from);
    if (page.length < 1000) break;
    from = page[page.length - 1]!.hour;
  }
  const payers: Array<[string, string]> = [];
  for (const b of info.unknown) { const p = await direct.payerOf(b.owner); if (p) payers.push([b.bid, p]); }
  const terms: Array<[string, string | null, number]> = [], own = await ownOrgs(env);
  for (const site of info.sellers) { const t = await direct.sellerTerms(site, own); terms.push([site, t.org, t.limit]); }
  const auto = await direct.autoConfirm();
  await m.directSync({ own, payers, terms, paid: await direct.paidTotals() });

  const s = await direct.statements();
  let stopped = 0;
  for (const payer of new Set(s.overdue.map(t => t.payer))) {
    const sites = await db.all<{ id: string }>('SELECT id FROM sites WHERE org = ?', payer);
    stopped += await m.cancelOwners([`buyer:${payer}`, ...sites.map(x => `site:${x.id}`)]);
  }
  const all = s.issued.length || s.newlyOverdue.length || auto.length ? await direct.tabs() : [];
  const n = await names(env, all, auto), lines = (tabs: Tab[]) => tabs.map(t => `${n.seller(t)}: ${usd(Math.floor(t.owed / 1e7))}`).join('\n');
  const total = (tabs: Tab[]) => usd(tabs.reduce((c, t) => c + Math.floor(t.owed / 1e7), 0)), sellers = (k: number) => (k === 1 ? '1 seller' : `${k} sellers`);
  for (const { payer, tabs } of s.issued) await notify(env, payer, `PageWatt statement: ${total(tabs)} to pay to ${sellers(tabs.length)}`,
    `This statement lists the amounts owed for work bought in the PageWatt market.\n\n${lines(tabs)}\n\nPlease pay each seller directly within ${DUE_DAYS} days, then mark the payment as sent in Billing.`);
  for (const payer of new Set(s.newlyOverdue.map(t => t.payer))) {
    const tabs = s.newlyOverdue.filter(t => t.payer === payer);
    await notify(env, payer, `PageWatt: ${total(tabs)} is overdue`,
      `These payments are overdue.\n\n${lines(tabs)}\n\nOpen bids have been stopped. New bids can be placed once the payments are marked as sent in Billing.`);
  }
  for (const p of auto) await notify(env, p.payee, `PageWatt: a payment of ${usd(p.cents)} was confirmed automatically`,
    `${n.org(p.payer)} reported a payment of ${usd(p.cents)} more than ${CONFIRM_DAYS} days ago. It was not answered, so it now counts as received, as chosen in Billing.`);
  return { mode: 'direct', imported, statements: s.issued.length, overdue: s.overdue.length, bidsStopped: stopped, autoConfirmed: auto.length };
}

/** GET /v1/admin/money in direct mode. */
export async function directAdminView(env: Env) {
  const db = d1(env.DB!), direct = new Direct(db), all = await direct.tabs(), tabs = [...all].sort((a, b) => b.owed - a.owed).slice(0, 100);
  const payments = await db.all<PaymentRow>('SELECT * FROM direct_payments ORDER BY created DESC LIMIT 50'), n = await names(env, all, payments, true);
  const label = (t: { payer: string; payee: string }) => ({ buyer: n.org(t.payer), payer: t.payer, site: n.seller(t) });
  return {
    mode: 'direct', enabled: true, statementUsd: STATEMENT_CENTS / 100, dueDays: DUE_DAYS, totals: await direct.totals(),
    tabs: tabs.map(t => ({ ...label(t), usedUsd: t.used / 1e9, paidUsd: t.paid / 1e9, owedUsd: t.owed / 1e9, due: t.due, overdue: t.overdue, sent: !!t.sent, rejected: !!t.rejected, payable: t.payable })),
    payments: payments.map(p => ({ ...label(p), id: p.id, usd: p.cents / 100, kind: p.kind, state: p.state, auto: !!p.auto, created: p.created }))
  };
}

async function view(env: Env, org: string) {
  const direct = new Direct(d1(env.DB!));
  const [d, owe, owed, out, received] = await Promise.all([
    direct.details(org), direct.tabs({ payer: org }), direct.tabs({ payee: org }), direct.payments({ payer: org }), direct.payments({ payee: org })]);
  const n = await names(env, [...owe, ...owed], [...out, ...received]);
  // How to pay a site is shown only to buyers that have a tab with it.
  const payees = new Map<string, { link: string | null; note: string | null; limitUsd: number }>();
  for (const id of new Set(owe.map(t => t.payee))) { const x = await direct.details(id); payees.set(id, { link: x.link, note: x.note, limitUsd: x.limitCents / 100 }); }
  const tab = (t: Tab) => ({
    siteName: n.seller(t), sites: t.sites.map(s => ({ name: n.site(s.site), usedUsd: s.used / 1e9 })), usedUsd: t.used / 1e9, paidUsd: t.paid / 1e9, owedUsd: t.owed / 1e9, openCents: t.openCents, due: t.due, overdue: t.overdue,
    sent: t.sent && { id: t.sent.id, usd: t.sent.cents / 100, reference: t.sent.reference, created: t.sent.created },
    rejected: t.rejected && { id: t.rejected.id, usd: t.rejected.cents / 100, created: t.rejected.created }
  });
  const payment = (p: PaymentRow) => ({ id: p.id, siteName: n.seller(p), buyer: n.org(p.payer), usd: p.cents / 100, kind: p.kind, state: p.state, auto: !!p.auto, reference: p.reference, created: p.created });
  return {
    mode: 'direct', statementUsd: STATEMENT_CENTS / 100, dueDays: DUE_DAYS, confirmDays: CONFIRM_DAYS, terms: d.terms, paysNobody: (await ownOrgs(env)).includes(org),
    details: { link: d.link, note: d.note, limitUsd: d.limitCents / 100, autoConfirm: d.autoConfirm },
    paying: { tabs: owe.map(t => ({ ...tab(t), payee: t.payee, ...payees.get(t.payee)! })), payments: out.map(payment) },
    earning: { tabs: owed.map(t => ({ ...tab(t), payer: t.payer, buyer: n.org(t.payer), limitUsd: d.limitCents / 100 })), payments: received.map(payment) }
  };
}

/** /v1/me/money/… for a member who may already view (GET) or manage (other methods) billing. */
export async function directRoutes(req: Request, env: Env, org: string, what: string | undefined, id: string | undefined, act: string | undefined,
  log: (what: string, detail?: string) => Promise<void>): Promise<Response> {
  const db = d1(env.DB!), direct = new Direct(db), m = marketDO(env);
  /** The market learns of a confirmed payment at once; if that fails, the hourly run repeats it. */
  const tellMarket = async (p: PaymentRow) => {
    try { await m.directSync({ paid: await direct.paidTotals(p.payer) }); } catch (e) { console.log('direct payment sync', (e as Error).message); }
  };

  if (!what && req.method === 'GET') return json(await view(env, org));
  if (what === 'terms' && req.method === 'POST') {
    await direct.acceptTerms(org);
    await log('billing.terms', 'agreed to pay sites directly');
    return json({ ok: true });
  }
  if (what === 'details' && req.method === 'PUT') {
    const d = cleanDetails(await body(req));
    if ('error' in d) return fail(400, d.error);
    await direct.setDetails(org, d);
    const sites = [...await db.all<{ id: string }>('SELECT id FROM sites WHERE org = ? AND verified = 1', org), ...await db.all<{ id: string }>('SELECT site AS id FROM fleet_settings WHERE org = ?', org)];
    if (sites.length) await m.directSync({ terms: sites.map(s => [s.id, org, d.limitCents * 1e7] as [string, string, number]) });
    await log('billing.details', `${d.link ? new URL(d.link).host : 'instructions'}, limit ${usd(d.limitCents)} per buyer${d.autoConfirm ? ', automatic confirmation' : ''}`);
    return json({ ok: true });
  }
  if (what === 'pay' && req.method === 'POST') {
    const r = await body<{ payee?: string; cents?: number; reference?: string }>(req);
    const p = await direct.declare(org, String(r?.payee ?? ''), r?.cents, r?.reference);
    if ('error' in p) return fail(409, p.error);
    const n = await names(env, await direct.tabs({ payer: org }), [p]), auto = (await direct.details(p.payee)).autoConfirm;
    await log('billing.paid', `${usd(p.cents)} to ${n.seller(p)}`);
    await notify(env, p.payee, `PageWatt: a payment of ${usd(p.cents)} was sent to you`,
      `${n.org(org)} reports a payment of ${usd(p.cents)} for work done by ${n.seller(p)}. Please check that it arrived, then confirm it or report it as not received in Billing.${auto ? ` Without an answer, it counts as received after ${CONFIRM_DAYS} days, as chosen in Billing.` : ''}`);
    return json({ id: p.id }, 201);
  }
  if (what === 'payments' && id && (act === 'confirm' || act === 'reject') && req.method === 'POST') {
    const received = act === 'confirm', p = await direct.decide(id, org, received);
    if ('error' in p) return fail(409, p.error);
    if (received) await tellMarket(p);
    const n = await names(env, await direct.tabs({ payee: org }), [p]);
    await log(received ? 'billing.received' : 'billing.notreceived', `${usd(p.cents)} from ${n.org(p.payer)}`);
    await notify(env, p.payer, `PageWatt: ${n.seller(p)} ${received ? 'received' : 'did not receive'} your payment`, received
      ? `${n.seller(p)} confirmed your payment of ${usd(p.cents)}.`
      : `${n.seller(p)} reports that your payment of ${usd(p.cents)} did not arrive. Please check it with your payment provider and contact the site.`);
    return json({ ok: true, state: p.state });
  }
  if (what === 'record' && req.method === 'POST') {
    const r = await body<{ buyer?: string; cents?: number; kind?: string }>(req);
    const p = await direct.record(org, String(r?.buyer ?? ''), r?.cents, r?.kind);
    if ('error' in p) return fail(409, p.error);
    await tellMarket(p);
    await log(p.kind === 'paid' ? 'billing.received' : 'billing.waived', `${usd(p.cents)} from ${(await names(env, [], [p])).org(p.payer)}`);
    return json({ ok: true }, 201);
  }
  return fail(404, 'not found');
}
