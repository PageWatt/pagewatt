// Money (SPEC §8, M5 part 3): usage from signed receipts, hourly charges, weekly payouts, disputes.
// Payers and payees are organizations (SPEC §3.5): their Stripe customer, card and Connect account are on orgs.
//
// - Usage: every market receipt becomes a usage row (payer = the account behind the bid, payee = the
//   selling site's organization). Receipts name "buyer:<org>" or "site:<id>"; receipts from before organizations
//   named "buyer:<account>", which is the same id as that account's personal organization (migration 0007).
// - Charges: each run, a payer whose unbilled usage reaches MIN_CHARGE_CENTS gets a Stripe invoice, paid
//   at once with the card they saved on Stripe (Stripe emails it; it stays in the Stripe customer portal).
//   Below that, it waits (Stripe refuses tiny charges). Sub-cent remainders carry over: charges are whole cents of the running total, never more than was used.
// - Payouts: once a week, each payee gets the net (amount − fee) of usage that is older than the dispute
//   window, for the part its payer already paid (oldest usage is covered first), as a Stripe Connect transfer.
//   Sites run by the platform have no payee: their earnings stay with the platform.
// - Disputes: a payer contests a charge; the admin refunds (part or all) or rejects.

import type { Receipt } from '@pagewatt/spec';
import type { Db } from './db.ts';
import type { StripeCall } from './stripe.ts';

export const MIN_CHARGE_CENTS = 50;
export const DISPUTE_DAYS = 7;
export const NANO_PER_CENT = 10_000_000;

/** An organization's Stripe ids (the name predates organizations). */
export interface OwnerMoney { id: string; stripe_customer: string | null; stripe_payment_method: string | null; card: string | null; stripe_account: string | null; payouts_enabled: number }
export interface ChargeRow { id: string; payer: string; cents: number; state: 'pending' | 'succeeded' | 'failed'; stripe_id: string | null; error: string | null; refunded: number; created: number; stripe_invoice?: string | null; invoice_url?: string | null }
export interface TransferRow { id: string; payee: string; cents: number; state: 'pending' | 'succeeded' | 'failed'; stripe_id: string | null; error: string | null; created: number }

export class Money {
  constructor(private db: Db, private stripe: StripeCall | null, private now: () => number = () => Date.now()) {}

  // ---- Usage ----

  /** The newest receipt hour already imported (receipts of an hour are all written at once). */
  async lastHour(): Promise<number> { return (await this.db.first<{ h: number | null }>('SELECT MAX(hour) AS h FROM usage'))?.h ?? 0; }

  /**
   * Records receipts as usage (idempotent). From the hour `directFrom` on, buyers pay sites themselves (direct.ts):
   * those rows are marked direct and never charged or paid out here. Payer and payee are organization ids, or null when none (platform sites).
   */
  async importReceipts(receipts: Receipt[], directFrom: number | null = null): Promise<number> {
    const siteOwner = new Map<string, string | null>();
    const ownerOfSite = async (site: string) => {
      if (!siteOwner.has(site)) siteOwner.set(site, site.startsWith('fleet-')
        // A private fleet selling idle capacity (fleet.ts): its organization is paid.
        ? (await this.db.first<{ org: string }>('SELECT org FROM fleet_settings WHERE site = ?', site))?.org ?? null
        : (await this.db.first<{ org: string | null }>('SELECT org FROM sites WHERE id = ? AND verified = 1', site))?.org ?? null);
      return siteOwner.get(site)!;
    };
    const party = async (who: string) => who.startsWith('buyer:') ? who.slice(6) : who.startsWith('site:') ? ownerOfSite(who.slice(5)) : null;
    const rows: Array<[string, ...Array<string | number | null>]> = [];
    for (const r of receipts) {
      rows.push(['INSERT OR IGNORE INTO usage (hour, bid, seller, payer, payee, work, amount, fee, direct) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        r.hour, r.bid, r.seller.replace(/^site:/, ''), await party(r.buyer), await party(r.seller), r.work, r.amount, r.fee, directFrom !== null && r.hour >= directFrom ? 1 : 0]);
    }
    for (let i = 0; i < rows.length; i += 50) await this.db.batch(rows.slice(i, i + 50));
    return rows.length;
  }

  // ---- Accounts ----

  /** An organization's Stripe ids. */
  owner(id: string) { return this.db.first<OwnerMoney>('SELECT id, stripe_customer, stripe_payment_method, card, stripe_account, payouts_enabled FROM orgs WHERE id = ?', id); }
  async setCustomer(id: string, customer: string) { await this.db.run('UPDATE orgs SET stripe_customer = ? WHERE id = ?', customer, id); }
  async setPaymentMethod(id: string, pm: string | null, card: string | null) { await this.db.run('UPDATE orgs SET stripe_payment_method = ?, card = ? WHERE id = ?', pm, card, id); }
  async setAccount(id: string, account: string, enabled: boolean) { await this.db.run('UPDATE orgs SET stripe_account = ?, payouts_enabled = ? WHERE id = ?', account, enabled ? 1 : 0, id); }

  /** What an organization used, was charged and still owes (nano-dollars), and its charges. */
  async payer(id: string) {
    const used = (await this.db.first<{ s: number | null }>('SELECT SUM(amount) AS s FROM usage WHERE payer = ? AND direct = 0', id))?.s ?? 0;
    const charges = await this.db.all<ChargeRow>('SELECT * FROM charges WHERE payer = ? ORDER BY created DESC', id);
    const charged = charges.filter(c => c.state !== 'failed').reduce((s, c) => s + (c.cents - c.refunded) * NANO_PER_CENT, 0);
    const billed = charges.filter(c => c.state !== 'failed').reduce((s, c) => s + c.cents * NANO_PER_CENT, 0);
    return { used, charged, unbilled: Math.max(0, used - billed), charges };
  }

  /** What an organization's sites earned (net of fees, nano-dollars), what is payable, and its transfers. */
  async payee(id: string) {
    const all = await this.covered();
    const mine = all.filter(r => r.payee === id);
    const transfers = await this.db.all<TransferRow>('SELECT * FROM transfers WHERE payee = ? ORDER BY created DESC', id);
    const sent = transfers.filter(t => t.state !== 'failed').reduce((s, t) => s + t.cents * NANO_PER_CENT, 0);
    const cutoff = (this.now() - DISPUTE_DAYS * 864e5) / 1000;
    const net = (r: { amount: number; fee: number; paid: number }) => r.amount > 0 ? Math.floor((r.amount - r.fee) * r.paid / r.amount) : 0;
    const eligible = mine.filter(r => r.hour < cutoff).reduce((s, r) => s + net(r), 0);
    return {
      earned: mine.reduce((s, r) => s + r.amount - r.fee, 0),
      paidByBuyers: mine.reduce((s, r) => s + net(r), 0),
      payable: Math.max(0, eligible - sent), sent, transfers
    };
  }

  /** Every usage row with the part of it (`paid`, nano-dollars) its payer's charges, net of refunds, cover: oldest first. */
  private async covered() {
    const rows = await this.db.all<{ hour: number; payer: string | null; payee: string | null; amount: number; fee: number }>('SELECT hour, payer, payee, amount, fee FROM usage WHERE direct = 0 ORDER BY hour, bid, seller');
    const paid = new Map<string, number>();
    for (const c of await this.db.all<{ payer: string; n: number }>(`SELECT payer, SUM((cents - refunded) * ${NANO_PER_CENT}) AS n FROM charges WHERE state = 'succeeded' GROUP BY payer`)) paid.set(c.payer, c.n);
    const used = new Map<string, number>();
    return rows.map(r => {
      if (!r.payer) return { ...r, paid: 0 };
      const before = used.get(r.payer) ?? 0;
      used.set(r.payer, before + r.amount);
      return { ...r, paid: Math.max(0, Math.min(r.amount, (paid.get(r.payer) ?? 0) - before)) };
    });
  }

  // ---- Charges ----

  /** Charges every payer whose unbilled usage reached the minimum. Returns the payers whose charge failed. */
  async charge(): Promise<{ charged: ChargeRow[]; failed: string[] }> {
    const out = { charged: [] as ChargeRow[], failed: [] as string[] };
    if (!this.stripe) return out;
    // A charge left pending (the Worker stopped mid-way) is retried with the same idempotency key.
    for (const c of await this.db.all<ChargeRow>(`SELECT * FROM charges WHERE state = 'pending'`)) await this.sendCharge(c, out);
    const payers = await this.db.all<{ payer: string }>('SELECT DISTINCT payer FROM usage WHERE payer IS NOT NULL AND direct = 0');
    for (const { payer } of payers) {
      const p = await this.payer(payer);
      const cents = Math.floor(p.unbilled / NANO_PER_CENT);
      if (cents < MIN_CHARGE_CENTS) continue;
      if (p.charges.some(c => c.state === 'failed' && c.created > this.now() - 864e5)) continue; // retry a failed card once a day at most
      const c: ChargeRow = { id: crypto.randomUUID(), payer, cents, state: 'pending', stripe_id: null, error: null, refunded: 0, created: this.now() };
      await this.db.run('INSERT INTO charges (id, payer, cents, state, created) VALUES (?, ?, ?, ?, ?)', c.id, payer, cents, 'pending', c.created);
      await this.sendCharge(c, out);
    }
    return out;
  }

  private async sendCharge(c: ChargeRow, out: { charged: ChargeRow[]; failed: string[] }) {
    const o = await this.owner(c.payer);
    let state: ChargeRow['state'] = 'failed', stripeId: string | null = null, error: string | null = null, invoice: string | null = null, url: string | null = null;
    if (!o?.stripe_customer || !o.stripe_payment_method) error = 'no payment method';
    else {
      // A Stripe invoice, paid at once with the card saved in Stripe: Stripe emails it and keeps it in
      // the customer's portal. Each step has an idempotency key, so a retry never charges twice.
      try {
        const s = this.stripe!, meta = { pagewatt_charge: c.id, payer: c.payer };
        const inv = await s('POST', '/invoices', {
          customer: o.stripe_customer, collection_method: 'charge_automatically', auto_advance: false, pending_invoice_items_behavior: 'exclude',
          default_payment_method: o.stripe_payment_method, description: 'PageWatt market work. Each hour of work has a receipt signed by PageWatt.', metadata: meta
        }, `invoice-${c.id}`);
        invoice = inv.id;
        await s('POST', '/invoiceitems', { customer: o.stripe_customer, invoice: inv.id, amount: c.cents, currency: 'usd', description: 'Accepted work in the PageWatt market (reference compute)', metadata: meta }, `item-${c.id}`);
        if (inv.status === 'draft') await s('POST', `/invoices/${inv.id}/finalize`, {}, `finalize-${c.id}`);
        const paid = await s('POST', `/invoices/${inv.id}/pay`, { off_session: true }, `pay-${c.id}`);
        url = paid.hosted_invoice_url ?? null;
        if (paid.status === 'paid' && paid.amount_paid === c.cents) {
          const payments = await s('GET', '/invoice_payments', { invoice: inv.id });
          stripeId = payments.data?.find((p: any) => p.status === 'paid')?.payment?.payment_intent ?? null;
          if (stripeId) state = 'succeeded'; else error = 'paid invoice without a payment intent';
        } else error = `invoice ${paid.status}`;
      } catch (e) { error = (e as Error).message.slice(0, 300); }
    }
    await this.db.run('UPDATE charges SET state = ?, stripe_id = ?, error = ?, stripe_invoice = ?, invoice_url = ? WHERE id = ?', state, stripeId, error, invoice, url, c.id);
    if (state === 'succeeded') out.charged.push({ ...c, state, stripe_id: stripeId });
    else out.failed.push(c.payer);
  }

  // ---- Payouts ----

  /** Transfers each payee's payable earnings to their Connect account (whole cents). */
  async payout(): Promise<TransferRow[]> {
    const done: TransferRow[] = [];
    if (!this.stripe) return done;
    for (const t of await this.db.all<TransferRow>(`SELECT * FROM transfers WHERE state = 'pending'`)) done.push(await this.sendTransfer(t));
    const payees = await this.db.all<{ payee: string }>('SELECT DISTINCT payee FROM usage WHERE payee IS NOT NULL AND direct = 0');
    for (const { payee } of payees) {
      const o = await this.owner(payee);
      if (!o?.stripe_account || !o.payouts_enabled) continue;
      const cents = Math.floor((await this.payee(payee)).payable / NANO_PER_CENT);
      if (cents < 1) continue;
      const t: TransferRow = { id: crypto.randomUUID(), payee, cents, state: 'pending', stripe_id: null, error: null, created: this.now() };
      await this.db.run('INSERT INTO transfers (id, payee, cents, state, created) VALUES (?, ?, ?, ?, ?)', t.id, payee, cents, 'pending', t.created);
      done.push(await this.sendTransfer(t));
    }
    return done;
  }

  private async sendTransfer(t: TransferRow): Promise<TransferRow> {
    const o = await this.owner(t.payee);
    let state: TransferRow['state'] = 'failed', stripeId: string | null = null, error: string | null = null;
    try {
      const tr = await this.stripe!('POST', '/transfers', {
        amount: t.cents, currency: 'usd', destination: o?.stripe_account, description: 'PageWatt: your readers\' work sold in the market',
        metadata: { pagewatt_transfer: t.id, payee: t.payee }
      }, `transfer-${t.id}`);
      stripeId = tr.id; state = 'succeeded';
    } catch (e) { error = (e as Error).message.slice(0, 300); }
    await this.db.run('UPDATE transfers SET state = ?, stripe_id = ?, error = ? WHERE id = ?', state, stripeId, error, t.id);
    return { ...t, state, stripe_id: stripeId, error };
  }

  // ---- Disputes ----

  async openDispute(payer: string, chargeId: string, reason: unknown): Promise<{ id: string } | { error: string }> {
    const c = await this.db.first<ChargeRow>('SELECT * FROM charges WHERE id = ? AND payer = ?', chargeId, payer);
    if (!c || c.state !== 'succeeded') return { error: 'charge not found' };
    if (c.created < this.now() - DISPUTE_DAYS * 864e5) return { error: `Charges can be contested for ${DISPUTE_DAYS} days.` };
    if (typeof reason !== 'string' || reason.trim().length < 10) return { error: 'reason: say what was wrong (at least 10 characters), e.g. which results failed and why' };
    if (await this.db.first(`SELECT 1 FROM disputes WHERE charge = ? AND state = 'open'`, chargeId)) return { error: 'This charge is already contested.' };
    const id = crypto.randomUUID();
    await this.db.run('INSERT INTO disputes (id, charge, payer, reason, state, created) VALUES (?, ?, ?, ?, ?, ?)', id, chargeId, payer, reason.trim().slice(0, 2000), 'open', this.now());
    return { id };
  }
  disputes(state?: string) {
    return state ? this.db.all<any>(`SELECT d.*, c.cents AS charged, c.refunded, c.stripe_id FROM disputes d JOIN charges c ON c.id = d.charge WHERE d.state = ? ORDER BY d.created`, state)
      : this.db.all<any>(`SELECT d.*, c.cents AS charged, c.refunded, c.stripe_id FROM disputes d JOIN charges c ON c.id = d.charge ORDER BY d.created DESC LIMIT 200`);
  }
  disputesOf(payer: string) { return this.db.all<any>('SELECT id, charge, reason, state, cents, note, created, decided FROM disputes WHERE payer = ? ORDER BY created DESC', payer); }

  /** The admin's decision: refund `cents` (up to what is left of the charge) through Stripe, or reject. */
  async decideDispute(id: string, refundCents: number | null, note: string | null): Promise<{ ok: true } | { error: string }> {
    const d = await this.db.first<{ charge: string; state: string }>('SELECT charge, state FROM disputes WHERE id = ?', id);
    if (!d || d.state !== 'open') return { error: 'no open dispute with that id' };
    if (refundCents === null) {
      await this.db.run(`UPDATE disputes SET state = 'rejected', note = ?, decided = ? WHERE id = ?`, note, this.now(), id);
      return { ok: true };
    }
    const c = (await this.db.first<ChargeRow>('SELECT * FROM charges WHERE id = ?', d.charge))!;
    const cents = Math.min(Math.round(refundCents), c.cents - c.refunded);
    if (!(cents > 0)) return { error: 'refund: a positive number of cents, at most what is left of the charge' };
    if (!this.stripe || !c.stripe_id) return { error: 'payments are not set up' };
    await this.stripe('POST', '/refunds', { payment_intent: c.stripe_id, amount: cents, metadata: { pagewatt_dispute: id } }, `refund-${id}`);
    await this.db.batch([
      ['UPDATE charges SET refunded = refunded + ? WHERE id = ?', cents, c.id],
      [`UPDATE disputes SET state = 'refunded', cents = ?, note = ?, decided = ? WHERE id = ?`, cents, note, this.now(), id]
    ]);
    return { ok: true };
  }

  // ---- Totals and reconciliation ----

  /** Totals in PageWatt's records (nano-dollars for usage, cents for Stripe movements). */
  async totals() {
    const u = (await this.db.first<{ amount: number | null; fee: number | null; work: number | null }>('SELECT SUM(amount) AS amount, SUM(fee) AS fee, SUM(work) AS work FROM usage WHERE direct = 0'))!;
    const c = (await this.db.first<{ cents: number | null; refunded: number | null; n: number }>(`SELECT SUM(cents) AS cents, SUM(refunded) AS refunded, COUNT(*) AS n FROM charges WHERE state = 'succeeded'`))!;
    const t = (await this.db.first<{ cents: number | null; n: number }>(`SELECT SUM(cents) AS cents, COUNT(*) AS n FROM transfers WHERE state = 'succeeded'`))!;
    const failed = (await this.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM charges WHERE state = 'failed'`))!.n;
    const unpaidPlatform = (await this.db.first<{ s: number | null }>('SELECT SUM(amount - fee) AS s FROM usage WHERE payee IS NULL AND direct = 0'))!.s ?? 0;
    return {
      usage: { amount: u.amount ?? 0, fee: u.fee ?? 0, work: u.work ?? 0, platformSites: unpaidPlatform },
      charges: { cents: c.cents ?? 0, refunded: c.refunded ?? 0, count: c.n, failed },
      transfers: { cents: t.cents ?? 0, count: t.n }
    };
  }

  /** Compares PageWatt's charges, refunds and transfers with what Stripe has, to the cent. */
  async reconcile() {
    if (!this.stripe) return { ok: false, problems: ['payments are not set up'] };
    const problems: string[] = [];
    const ours = await this.db.all<ChargeRow>(`SELECT * FROM charges WHERE state = 'succeeded'`);
    let stripeCharged = 0, stripeRefunded = 0;
    for (const c of ours) {
      const pi = await this.stripe('GET', `/payment_intents/${c.stripe_id}`, { 'expand[]': 'latest_charge' });
      stripeCharged += pi.amount_received;
      stripeRefunded += pi.latest_charge?.amount_refunded ?? 0;
      if (pi.amount_received !== c.cents) problems.push(`charge ${c.id}: PageWatt ${c.cents}¢, Stripe ${pi.amount_received}¢`);
      if ((pi.latest_charge?.amount_refunded ?? 0) !== c.refunded) problems.push(`charge ${c.id}: refunded PageWatt ${c.refunded}¢, Stripe ${pi.latest_charge?.amount_refunded ?? 0}¢`);
      // Invoices carry PageWatt's charge id; their payment intent may not.
      const tagged = c.stripe_invoice ? (await this.stripe('GET', `/invoices/${c.stripe_invoice}`)).metadata?.pagewatt_charge : pi.metadata?.pagewatt_charge;
      if (tagged !== c.id) problems.push(`charge ${c.id}: Stripe metadata does not match`);
    }
    const transfers = await this.db.all<TransferRow>(`SELECT * FROM transfers WHERE state = 'succeeded'`);
    let stripeTransferred = 0;
    for (const t of transfers) {
      const tr = await this.stripe('GET', `/transfers/${t.stripe_id}`);
      stripeTransferred += tr.amount - (tr.amount_reversed ?? 0);
      if (tr.amount !== t.cents) problems.push(`transfer ${t.id}: PageWatt ${t.cents}¢, Stripe ${tr.amount}¢`);
    }
    const totals = await this.totals();
    // Never more charged than used, never more paid out than buyers paid net of fees.
    if (totals.charges.cents * NANO_PER_CENT > totals.usage.amount) problems.push('charged more than the usage');
    if (totals.transfers.cents * NANO_PER_CENT > totals.usage.amount - totals.usage.fee) problems.push('paid out more than the usage net of fees');
    return {
      ok: problems.length === 0, problems,
      pagewatt: { chargedCents: totals.charges.cents, refundedCents: totals.charges.refunded, transferredCents: totals.transfers.cents },
      stripe: { chargedCents: stripeCharged, refundedCents: stripeRefunded, transferredCents: stripeTransferred }
    };
  }
}
