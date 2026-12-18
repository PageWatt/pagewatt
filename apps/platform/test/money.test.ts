import { describe, expect, it } from 'vitest';
import type { Receipt } from '@pagewatt/spec';
import { Money, NANO_PER_CENT } from '../src/money.ts';
import { Orgs } from '../src/orgs.ts';
import { Owners } from '../src/owners.ts';
import type { StripeCall } from '../src/stripe.ts';
import { memoryDb } from './helpers.ts';

/** A fake Stripe that keeps payment intents, refunds and transfers like the real one (amounts in cents). */
function fakeStripe(declined = new Set<string>()) {
  const pis = new Map<string, any>(), transfers = new Map<string, any>(), keys = new Map<string, any>(), invoices = new Map<string, any>();
  let n = 0;
  const call: StripeCall = async (method, path, p = {}, key) => {
    if (key && keys.has(key)) return keys.get(key);
    let out: any;
    if (method === 'POST' && path === '/invoices') {
      out = { id: `in_${++n}`, customer: p.customer, status: 'draft', amount: 0, metadata: p.metadata }; invoices.set(out.id, out);
    } else if (method === 'POST' && path === '/invoiceitems') {
      invoices.get(p.invoice as string).amount += p.amount; out = { id: `ii_${++n}` };
    } else if (method === 'POST' && /^\/invoices\/[^/]+\/finalize$/.test(path)) {
      out = invoices.get(path.split('/')[2]!); out.status = 'open';
    } else if (method === 'POST' && /^\/invoices\/[^/]+\/pay$/.test(path)) {
      const inv = invoices.get(path.split('/')[2]!);
      if (declined.has(inv.customer)) throw new Error('Your card was declined.');
      const pi = { id: `pi_${++n}`, amount: inv.amount, amount_received: inv.amount, status: 'succeeded', metadata: inv.metadata, latest_charge: { amount_refunded: 0 } };
      pis.set(pi.id, pi);
      Object.assign(inv, { status: 'paid', amount_paid: inv.amount, pi: pi.id, hosted_invoice_url: `https://invoice.example/${inv.id}` });
      out = inv;
    } else if (method === 'GET' && path.startsWith('/invoices/')) {
      out = invoices.get(path.split('/')[2]!);
    } else if (method === 'GET' && path === '/invoice_payments') {
      const inv = invoices.get(p.invoice as string);
      out = { data: inv.pi ? [{ status: 'paid', payment: { type: 'payment_intent', payment_intent: inv.pi } }] : [] };
    } else if (method === 'POST' && path === '/refunds') {
      const pi = pis.get(p.payment_intent as string); pi.latest_charge.amount_refunded += p.amount; out = { id: `re_${++n}` };
    } else if (method === 'POST' && path === '/transfers') {
      out = { id: `tr_${++n}`, amount: p.amount, amount_reversed: 0, destination: p.destination }; transfers.set(out.id, out);
    } else if (method === 'GET' && path.startsWith('/payment_intents/')) out = pis.get(path.split('/')[2]!);
    else if (method === 'GET' && path.startsWith('/transfers/')) out = transfers.get(path.split('/')[2]!);
    else throw new Error(`fake stripe: ${method} ${path}`);
    if (key) keys.set(key, out);
    return out;
  };
  return { call, pis, transfers };
}

const receipt = (hour: number, bid: string, buyer: string, seller: string, amount: number): Receipt =>
  ({ v: 2, hour, market: 'm', bid, buyer, seller, work: 1000, amount, fee: Math.round(amount * 0.01) });

describe('money', () => {
  it('charges hourly in whole cents from $0.50, pays sites after the dispute window, refunds disputes, and reconciles to the cent', async () => {
    const db = memoryDb();
    let t = Date.UTC(2027, 0, 4);
    const owners = new Owners(db, () => t);
    const buyer = await owners.ownerFor('buyer@example.org'), seller = await owners.ownerFor('site@example.org'), broke = await owners.ownerFor('broke@example.org');
    const site = await owners.addSite(seller.id, 'tales.example.org');
    if ('error' in site) throw new Error(site.error);
    await owners.markVerified(site);
    const s = fakeStripe(new Set(['cus_broke']));
    const m = new Money(db, s.call, () => t);
    await m.setCustomer(buyer.id, 'cus_b'); await m.setPaymentMethod(buyer.id, 'pm_b', 'visa •••• 4242');
    await m.setCustomer(broke.id, 'cus_broke'); await m.setPaymentMethod(broke.id, 'pm_x', 'visa •••• 0002');
    await m.setAccount(seller.id, 'acct_s', true);

    const h0 = Math.floor(t / 1000);
    // $0.30 then $0.45 of work by the buyer from a verified site; $0.60 from the platform's demo site (no payee).
    await m.importReceipts([receipt(h0, 'b1', `buyer:${buyer.id}`, `site:${site.id}`, 0.3e9 + 7)]);
    expect((await m.charge()).charged).toEqual([]); // under $0.50: waits
    await m.importReceipts([receipt(h0 + 3600, 'b1', `buyer:${buyer.id}`, `site:${site.id}`, 0.45e9), receipt(h0 + 3600, 'b1', `buyer:${buyer.id}`, 'site:demo', 0.6e9),
      receipt(h0 + 3600, 'b9', `buyer:${broke.id}`, `site:${site.id}`, 0.8e9)]);
    await m.importReceipts([receipt(h0 + 3600, 'b1', `buyer:${buyer.id}`, 'site:demo', 0.6e9)]); // re-import: ignored
    const run = await m.charge();
    expect(run.charged.map(c => c.cents)).toEqual([135]); // $1.35 of $1.350000007: never more than used
    expect(run.failed).toEqual([broke.id]);
    expect((await m.payer(buyer.id)).unbilled).toBe(7); // the sub-cent rest carries over

    // Payouts wait for the dispute window, then pay only work its buyer paid for, net of fees.
    expect(await m.payout()).toEqual([]);
    t += 8 * 864e5;
    const [tr] = await m.payout();
    // Paid: the first $0.30 row, the demo row (no payee), and all but 7 nano-dollars of the $0.45 row.
    const net1 = 0.3e9 + 7 - Math.round((0.3e9 + 7) * 0.01), net2 = Math.floor((0.45e9 - Math.round(0.45e9 * 0.01)) * (0.45e9 - 7) / 0.45e9);
    expect(tr!.cents).toBe(Math.floor((net1 + net2) / NANO_PER_CENT)); // the broke buyer's $0.80 is not paid out
    expect(await m.payout()).toEqual([]); // nothing more until more is paid

    // A dispute within 7 days of the charge: too late now; a fresh charge can be contested and refunded.
    const charge = run.charged[0]!;
    expect(await m.openDispute(buyer.id, charge.id, 'the results for book 98 were empty')).toHaveProperty('error');
    await m.importReceipts([receipt(h0 + 9 * 86400, 'b2', `buyer:${buyer.id}`, `site:${site.id}`, 1e9)]);
    const c2 = (await m.charge()).charged[0]!;
    expect(c2.cents).toBe(100);
    const d = await m.openDispute(buyer.id, c2.id, 'the results for book 98 were empty');
    expect(d).toHaveProperty('id');
    expect(await m.decideDispute((d as { id: string }).id, 40, 'partial refund')).toEqual({ ok: true });
    expect([...s.pis.values()].find(p => p.id === c2.stripe_id).latest_charge.amount_refunded).toBe(40);

    const rec = await m.reconcile();
    expect(rec.problems).toEqual([]);
    expect(rec.pagewatt).toEqual({ chargedCents: 235, refundedCents: 40, transferredCents: tr!.cents });
    expect(rec.stripe).toEqual({ chargedCents: 235, refundedCents: 40, transferredCents: tr!.cents });
  });

  it('organizations pay and are paid: receipts name buyer:<org>, sites pay their organization, old receipts still import', async () => {
    const db = memoryDb();
    let t = Date.UTC(2027, 0, 4);
    const owners = new Owners(db, () => t), orgs = new Orgs(db, () => t);
    const ada = await owners.ownerFor('ada@example.org'), bob = await owners.ownerFor('bob@example.org');
    const lab = await orgs.create(ada.id, 'Example Lab') as { id: string };
    const press = await orgs.create(bob.id, 'Example Press') as { id: string };
    const site = await owners.addSite(press.id, 'press.example', bob.id);
    if ('error' in site) throw new Error(site.error);
    await owners.markVerified(site);
    const s = fakeStripe();
    const m = new Money(db, s.call, () => t);
    await m.setCustomer(lab.id, 'cus_lab'); await m.setPaymentMethod(lab.id, 'pm_lab', 'visa •••• 4242');
    await m.setAccount(press.id, 'acct_press', true);
    await m.setCustomer(ada.id, 'cus_ada'); await m.setPaymentMethod(ada.id, 'pm_ada', 'visa •••• 1881');
    // The person's own Stripe ids are not touched: billing lives on organizations.
    expect(await db.first('SELECT stripe_customer FROM owners WHERE id = ?', ada.id)).toEqual({ stripe_customer: null });

    const h0 = Math.floor(t / 1000);
    // An organization's bid, and a receipt from before organizations ("buyer:<account id>" = its personal organization).
    await m.importReceipts([receipt(h0, 'b1', `buyer:${lab.id}`, `site:${site.id}`, 1e9), receipt(h0, 'b0', `buyer:${ada.id}`, `site:${site.id}`, 0.5e9)]);
    expect(await db.all('SELECT bid, payer, payee FROM usage ORDER BY bid')).toEqual([
      { bid: 'b0', payer: ada.id, payee: press.id }, { bid: 'b1', payer: lab.id, payee: press.id }]);
    const run = await m.charge();
    expect(run.charged.map(c => [c.payer, c.cents]).sort()).toEqual([[ada.id, 50], [lab.id, 100]].sort());
    expect([...s.pis.values()].map(p => p.metadata.payer).sort()).toEqual([ada.id, lab.id].sort());
    t += 8 * 864e5;
    const [tr] = await m.payout();
    expect(tr).toMatchObject({ payee: press.id, state: 'succeeded' });
    expect([...s.transfers.values()][0].destination).toBe('acct_press');
  });
});
