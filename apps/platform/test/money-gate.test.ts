// The M5 money gate against real Stripe (test mode): PAGEWATT_STRIPE_GATE=1 npx vitest run apps/platform/test/money-gate.test.ts
// Reads STRIPE_SECRET_KEY from apps/platform/.prod.vars (never printed). Refuses anything but a test key.
// Simulates a day of market sales by 3 buyers on 2 sites, charges hourly, refunds a dispute, pays out
// (to PAGEWATT_GATE_ACCOUNT, an onboarded test Connect account), then reconciles every charge, refund and transfer with Stripe.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Receipt } from '@pagewatt/spec';
import { Money } from '../src/money.ts';
import { Owners } from '../src/owners.ts';
import { stripeFor } from '../src/stripe.ts';
import { memoryDb } from './helpers.ts';

const run = !!process.env.PAGEWATT_STRIPE_GATE;
describe.skipIf(!run)('money gate (real Stripe, test mode)', () => {
  it('charges, refunds and transfers reconcile with Stripe to the cent', async () => {
    const key = readFileSync(join(import.meta.dirname, '..', '.prod.vars'), 'utf8').match(/STRIPE_SECRET_KEY=(.+)/)![1]!.trim();
    expect(key.startsWith('sk_test_')).toBe(true);
    const stripe = stripeFor({ STRIPE_SECRET_KEY: key })!;
    const db = memoryDb();
    let t = Date.now();
    const owners = new Owners(db, () => t);
    const m = new Money(db, stripe, () => t);

    const buyers = await Promise.all(['a', 'b', 'c'].map(x => owners.ownerFor(`gate-buyer-${x}@pagewatt.com`)));
    for (const b of buyers) {
      const cus = await stripe('POST', '/customers', { description: 'PageWatt money gate (test)', metadata: { pagewatt: 'gate' } });
      // pm_card_bypassPending: test card whose funds are available at once (so transfers can follow).
      const pm = await stripe('POST', '/payment_methods/pm_card_bypassPending/attach', { customer: cus.id }).catch(async () =>
        stripe('POST', '/payment_methods/pm_card_visa/attach', { customer: cus.id }));
      await m.setCustomer(b.id, cus.id); await m.setPaymentMethod(b.id, pm.id, 'test card');
    }
    const sellers = await Promise.all(['x', 'y'].map(x => owners.ownerFor(`gate-seller-${x}@pagewatt.com`)));
    const sites: string[] = [];
    for (const [i, s] of sellers.entries()) {
      const site = await owners.addSite(s.id, `gate-${i}.pagewatt.com`);
      if ('error' in site) throw new Error(site.error);
      await owners.markVerified(site); sites.push(site.id);
      // An onboarded test Connect account (transfers active) receives the payouts: PAGEWATT_GATE_ACCOUNT=acct_…
      if (process.env.PAGEWATT_GATE_ACCOUNT) await m.setAccount(s.id, process.env.PAGEWATT_GATE_ACCOUNT, true);
    }

    // 24 hours of sales: random amounts per buyer and site, fee 1%, charged at the end of every hour.
    let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const h0 = Math.floor(t / 3600_000) * 3600;
    let charges = 0;
    for (let h = 0; h < 24; h++) {
      const receipts: Receipt[] = [];
      for (const [bi, b] of buyers.entries()) for (const site of sites) {
        const amount = Math.floor(rnd() * 0.4e9 * (bi + 1)) + 13; // up to $0.40–$1.20 per site and hour, odd nano-dollars
        receipts.push({ v: 2, hour: h0 + h * 3600, market: 'm', bid: `bid-${bi}`, buyer: `buyer:${b.id}`, seller: `site:${site}`, work: 1000 + h, amount, fee: Math.round(amount * 0.01) });
      }
      await m.importReceipts(receipts);
      const r = await m.charge();
      expect(r.failed).toEqual([]);
      charges += r.charged.length;
    }
    expect(charges).toBeGreaterThan(40);

    // One dispute, partly refunded.
    const first = (await m.payer(buyers[2]!.id)).charges.at(-1)!;
    const d = await m.openDispute(buyers[2]!.id, first.id, 'gate test: results of one hour were wrong');
    expect(await m.decideDispute((d as { id: string }).id, 25, 'gate test refund')).toEqual({ ok: true });

    // Payouts once the dispute window has passed (only when Connect accounts exist).
    t += 8 * 864e5;
    const transfers = await m.payout();
    const rec = await m.reconcile();
    if (process.env.PAGEWATT_GATE_OUT) (await import('node:fs')).writeFileSync(process.env.PAGEWATT_GATE_OUT, JSON.stringify({ charges, transfers: transfers.length, ...rec }, null, 1));
    expect(rec.problems).toEqual([]);
    expect(rec.stripe).toEqual(rec.pagewatt);
    for (const b of buyers) expect((await m.payer(b.id)).unbilled).toBeLessThan(0.5e9 + 1e7); // at most the minimum charge left unbilled
  }, 600_000);
});
