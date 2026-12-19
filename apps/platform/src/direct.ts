// Direct payments: buyers pay the sites that did their work themselves, with the site's own payment link or
// instructions. PageWatt computes what is owed from signed receipts and never receives, holds or sends money.
//
// - Tab: what one paying organization owes one selling site = receipted work (usage rows marked direct) less the
//   payments that site confirmed (or wrote off). Work for one's own sites, and by sites run by the platform, is owed to nobody.
// - Statement: a tab that reaches STATEMENT_CENTS is due within DUE_DAYS. A buyer may pay earlier, from one cent.
// - Payment: the buyer pays on the site's side, then says so here ("sent"); the site confirms it or says it did not arrive.
// - Limits: each site sets how much one buyer may owe it; the auction stops matching that pair at the limit (market.ts).
// - Overdue: a statement past its date, with no payment ever declared for it, stops the buyer's bids everywhere until it
//   is dealt with. Once a payment is declared, only the pair is limited: a site that never answers, or disagrees,
//   cannot shut a buyer out of the market.

import type { Db } from './db.ts';

export const STATEMENT_CENTS = 500;
/** How much one buyer may owe one site when the site has not chosen (cents), and the most it may choose. */
export const TAB_LIMIT_CENTS = 1000, MAX_TAB_LIMIT_CENTS = 100_000;
export const DUE_DAYS = 14;
/** Nano-dollars per cent. */
const NANO = 10_000_000;
const DAY = 864e5;

export interface Details { link: string | null; note: string | null; limitCents: number; terms: number | null }
export interface PaymentRow {
  id: string; payer: string; seller: string; payee: string; cents: number; kind: 'paid' | 'waived';
  state: 'sent' | 'confirmed' | 'rejected'; reference: string | null; created: number; decided: number | null;
}
export interface Tab {
  payer: string; seller: string; payee: string;
  /** Nano-dollars of receipted work, confirmed payments, and the difference. */
  used: number; paid: number; owed: number;
  /** When the statement was issued, when it is due, and whether it is past due with no payment declared. */
  since: number | null; due: number | null; overdue: boolean;
  /** A payment waiting for the site's answer; the last one the site said it did not receive since the statement. */
  sent: PaymentRow | null; rejected: PaymentRow | null;
  /** Whole cents that can still be declared as paid. */
  openCents: number;
  /** The site has said how to pay it. */
  payable: boolean;
}
type Err = { error: string };

/** Checks what a site enters about how it is paid. */
export function cleanDetails(r: { link?: unknown; note?: unknown; limitUsd?: unknown } | null): { link: string | null; note: string | null; limitCents: number } | Err {
  const link = typeof r?.link === 'string' && r.link.trim() ? r.link.trim() : null;
  const note = typeof r?.note === 'string' && r.note.trim() ? r.note.trim() : null;
  if (link) {
    let u: URL;
    try { u = new URL(link); } catch { return { error: 'link: a full https address, e.g. https://buy.stripe.com/… or https://paypal.me/…' }; }
    if (u.protocol !== 'https:' || u.username || u.password || link.length > 500) return { error: 'link: an https address of at most 500 characters' };
  }
  if (note && note.length > 500) return { error: 'note: at most 500 characters' };
  if (!link && !note) return { error: 'Give a payment link, payment instructions, or both.' };
  const usd = r?.limitUsd === undefined || r.limitUsd === null ? TAB_LIMIT_CENTS / 100 : r.limitUsd;
  if (typeof usd !== 'number' || !(usd >= STATEMENT_CENTS / 100) || usd > MAX_TAB_LIMIT_CENTS / 100)
    return { error: `limitUsd: from ${STATEMENT_CENTS / 100} to ${MAX_TAB_LIMIT_CENTS / 100}` };
  return { link, note, limitCents: Math.round(usd * 100) };
}

export class Direct {
  constructor(private db: Db, private now: () => number = () => Date.now()) {}

  // ---- Settings of an organization ----

  async details(org: string): Promise<Details> {
    const r = await this.db.first<{ pay_link: string | null; pay_note: string | null; tab_limit: number | null; direct_terms: number | null }>(
      'SELECT pay_link, pay_note, tab_limit, direct_terms FROM orgs WHERE id = ?', org);
    return { link: r?.pay_link ?? null, note: r?.pay_note ?? null, limitCents: r?.tab_limit ?? TAB_LIMIT_CENTS, terms: r?.direct_terms ?? null };
  }
  async setDetails(org: string, d: { link: string | null; note: string | null; limitCents: number }) {
    await this.db.run('UPDATE orgs SET pay_link = ?, pay_note = ?, tab_limit = ? WHERE id = ?', d.link, d.note, d.limitCents, org);
  }
  async acceptTerms(org: string) { await this.db.run('UPDATE orgs SET direct_terms = COALESCE(direct_terms, ?) WHERE id = ?', this.now(), org); }

  /** The organization paid for a selling site's work and its limit per buyer (nano-dollars); org null when nobody is. */
  async sellerTerms(site: string): Promise<{ org: string | null; limit: number }> {
    const org = site.startsWith('fleet-')
      ? (await this.db.first<{ org: string }>('SELECT org FROM fleet_settings WHERE site = ?', site))?.org ?? null
      : (await this.db.first<{ org: string | null }>('SELECT org FROM sites WHERE id = ? AND verified = 1', site))?.org ?? null;
    return { org, limit: (org ? (await this.details(org)).limitCents : TAB_LIMIT_CENTS) * NANO };
  }
  /** The organization behind a bid's owner ("buyer:<org>" or "site:<id>"), or null. */
  async payerOf(owner: string): Promise<string | null> {
    return owner.startsWith('buyer:') ? owner.slice(6) : owner.startsWith('site:') ? (await this.sellerTerms(owner.slice(5))).org : null;
  }

  // ---- Tabs ----

  /** Tabs of a paying organization, of a paid one, or all. */
  async tabs(filter: { payer?: string; payee?: string } = {}): Promise<Tab[]> {
    const where = filter.payer ? ' AND payer = ?' : filter.payee ? ' AND payee = ?' : '';
    const arg = filter.payer ?? filter.payee, args = arg ? [arg] : [];
    const used = await this.db.all<{ payer: string; seller: string; payee: string; used: number }>(
      `SELECT payer, seller, payee, SUM(amount) AS used FROM usage WHERE direct = 1 AND payer IS NOT NULL AND payee IS NOT NULL AND payer <> payee${where}
        GROUP BY payer, seller, payee`, ...args);
    if (!used.length) return [];
    const payments = await this.db.all<PaymentRow>(`SELECT * FROM direct_payments WHERE 1 = 1${where} ORDER BY created`, ...args);
    const dues = await this.db.all<{ payer: string; seller: string; payee: string; since: number }>(`SELECT * FROM direct_due WHERE 1 = 1${where}`, ...args);
    const payable = new Set((await this.db.all<{ id: string }>('SELECT id FROM orgs WHERE pay_link IS NOT NULL OR pay_note IS NOT NULL')).map(o => o.id));
    const key = (x: { payer: string; seller: string; payee: string }) => `${x.payer}|${x.seller}|${x.payee}`;
    const byTab = new Map<string, PaymentRow[]>();
    for (const p of payments) byTab.set(key(p), [...(byTab.get(key(p)) ?? []), p]);
    const since = new Map(dues.map(d => [key(d), d.since]));
    return used.map(u => {
      const mine = byTab.get(key(u)) ?? [], s = since.get(key(u)) ?? null;
      const paid = mine.filter(p => p.state === 'confirmed').reduce((n, p) => n + p.cents * NANO, 0);
      const owed = Math.max(0, u.used - paid), sent = mine.find(p => p.state === 'sent') ?? null;
      const rejected = s === null ? null : mine.filter(p => p.state === 'rejected' && p.created >= s).at(-1) ?? null;
      const due = s === null ? null : s + DUE_DAYS * DAY, ok = payable.has(u.payee);
      return {
        payer: u.payer, seller: u.seller, payee: u.payee, used: u.used, paid, owed, since: s, due, sent, rejected, payable: ok,
        overdue: due !== null && due < this.now() && !sent && !rejected && ok, openCents: sent ? 0 : Math.floor(owed / NANO)
      };
    });
  }
  private async tab(payer: string, seller: string, payee: string) {
    return (await this.tabs({ payer })).find(t => t.seller === seller && t.payee === payee) ?? null;
  }

  /** Everything a payer has paid a selling site (what the market subtracts from its own running total). */
  async paidTotal(payer: string, seller: string): Promise<number> {
    return ((await this.db.first<{ c: number | null }>(
      `SELECT SUM(cents) AS c FROM direct_payments WHERE payer = ? AND seller = ? AND state = 'confirmed'`, payer, seller))?.c ?? 0) * NANO;
  }
  /** All payment totals, for the hourly check of the market's tabs. */
  async paidTotals(): Promise<Array<[string, string, number]>> {
    return (await this.db.all<{ payer: string; seller: string; c: number }>(
      `SELECT payer, seller, SUM(cents) AS c FROM direct_payments WHERE state = 'confirmed' GROUP BY payer, seller`)).map(r => [r.payer, r.seller, r.c * NANO]);
  }

  /** Issues statements for tabs that reached the amount and closes those back under it. Returns what is new. */
  async statements(): Promise<{ issued: Tab[]; overdue: Tab[]; newlyOverdue: Tab[] }> {
    const all = await this.tabs(), issued: Tab[] = [], newlyOverdue: Tab[] = [];
    for (const t of all) {
      const reached = t.owed >= STATEMENT_CENTS * NANO;
      // The time to pay starts once the site has said how it is paid.
      if (reached && t.since === null && t.payable) {
        await this.db.run('INSERT OR IGNORE INTO direct_due (payer, seller, payee, since) VALUES (?, ?, ?, ?)', t.payer, t.seller, t.payee, this.now());
        issued.push({ ...t, since: this.now(), due: this.now() + DUE_DAYS * DAY });
      } else if (!reached && t.since !== null) await this.clearDue(t);
    }
    const overdue = all.filter(t => t.overdue && t.owed >= STATEMENT_CENTS * NANO);
    for (const t of overdue) {
      const row = await this.db.first<{ warned: number }>('SELECT warned FROM direct_due WHERE payer = ? AND seller = ? AND payee = ?', t.payer, t.seller, t.payee);
      if (!row || row.warned) continue;
      await this.db.run('UPDATE direct_due SET warned = 1 WHERE payer = ? AND seller = ? AND payee = ?', t.payer, t.seller, t.payee);
      newlyOverdue.push(t);
    }
    return { issued, overdue, newlyOverdue };
  }
  private clearDue(t: { payer: string; seller: string; payee: string }) {
    return this.db.run('DELETE FROM direct_due WHERE payer = ? AND seller = ? AND payee = ?', t.payer, t.seller, t.payee);
  }

  // ---- Payments ----

  /** The buyer says it paid `cents` to a site. */
  async declare(payer: string, seller: string, payee: string, cents: unknown, reference: unknown): Promise<PaymentRow | Err> {
    const t = await this.tab(payer, seller, payee);
    if (!t) return { error: 'You have no tab with this site.' };
    if (t.sent) return { error: 'A payment to this site is already waiting for its answer.' };
    if (!Number.isInteger(cents) || (cents as number) < 1 || (cents as number) > t.openCents) return { error: `cents: from 1 to ${t.openCents}, what you owe this site` };
    return this.add(payer, seller, payee, cents as number, 'paid', 'sent', reference);
  }
  /** The site records a payment it received without being told, or writes an amount off. */
  async record(payee: string, payer: string, seller: string, cents: unknown, kind: unknown): Promise<PaymentRow | Err> {
    if (kind !== 'paid' && kind !== 'waived') return { error: 'kind: paid (you received it) or waived (you write it off)' };
    const t = await this.tab(payer, seller, payee);
    if (!t) return { error: 'This buyer has no tab with your site.' };
    if (t.sent) return { error: 'This buyer says a payment was sent: confirm it, or say it did not arrive, first.' };
    if (!Number.isInteger(cents) || (cents as number) < 1 || (cents as number) > t.openCents) return { error: `cents: from 1 to ${t.openCents}, what this buyer owes` };
    const p = await this.add(payer, seller, payee, cents as number, kind, 'confirmed', null);
    if (!('error' in p)) await this.clearDue(p);
    return p;
  }
  private async add(payer: string, seller: string, payee: string, cents: number, kind: PaymentRow['kind'], state: PaymentRow['state'], reference: unknown): Promise<PaymentRow | Err> {
    const p: PaymentRow = {
      id: crypto.randomUUID(), payer, seller, payee, cents, kind, state, created: this.now(), decided: state === 'sent' ? null : this.now(),
      reference: typeof reference === 'string' && reference.trim() ? reference.trim().slice(0, 100) : null
    };
    try {
      await this.db.run('INSERT INTO direct_payments (id, payer, seller, payee, cents, kind, state, reference, created, decided) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        p.id, payer, seller, payee, cents, kind, state, p.reference, p.created, p.decided);
    } catch (e) {
      // Two at once: the unique index keeps one.
      if (/UNIQUE/i.test((e as Error).message)) return { error: 'A payment to this site is already waiting for its answer.' };
      throw e;
    }
    return p;
  }
  /** The site's answer: received or not. A payment it first said was missing can still be confirmed later. */
  async decide(id: string, payee: string, received: boolean): Promise<PaymentRow | Err> {
    const p = await this.db.first<PaymentRow>('SELECT * FROM direct_payments WHERE id = ? AND payee = ?', id, payee);
    if (!p) return { error: 'No such payment.' };
    if (p.state === 'confirmed' || (p.state === 'rejected' && !received)) return { error: 'This payment is already answered.' };
    if (p.state === 'rejected') {
      const t = await this.tab(p.payer, p.seller, payee);
      if (!t || t.sent || p.cents > t.openCents) return { error: 'The tab has changed since: record the payment on the tab instead.' };
    }
    const done: PaymentRow = { ...p, state: received ? 'confirmed' : 'rejected', decided: this.now() };
    await this.db.run('UPDATE direct_payments SET state = ?, decided = ? WHERE id = ? AND state = ?', done.state, done.decided, id, p.state);
    // The statement closes; what is left, if it is enough, gets a new one with a new date.
    if (received) await this.clearDue(done);
    return done;
  }

  payments(filter: { payer?: string; payee?: string }, limit = 50): Promise<PaymentRow[]> {
    return this.db.all<PaymentRow>(`SELECT * FROM direct_payments WHERE ${filter.payer ? 'payer' : 'payee'} = ? ORDER BY created DESC LIMIT ?`, filter.payer ?? filter.payee ?? '', limit);
  }

  // ---- Who may trade ----

  /** Why an organization cannot place bids now, or null. */
  async buyProblem(org: string): Promise<string | null> {
    if (!(await this.details(org)).terms) return 'Agree to pay sites directly first (dashboard, Billing).';
    const late = (await this.tabs({ payer: org })).filter(t => t.overdue).length;
    return late ? `${late} payment${late > 1 ? 's are' : ' is'} overdue: pay the site${late > 1 ? 's' : ''} first (dashboard, Billing).` : null;
  }
  /** Why an organization cannot sell now, or null. */
  async sellProblem(org: string): Promise<string | null> {
    const d = await this.details(org);
    return d.link || d.note ? null : 'Say how buyers pay you first (dashboard, Billing, Getting paid).';
  }

  /** Totals for the admin console (USD). */
  async totals() {
    const tabs = await this.tabs(), usd = (n: number) => n / 1e9;
    const p = await this.db.all<{ kind: string; state: string; cents: number }>('SELECT kind, state, SUM(cents) AS cents FROM direct_payments GROUP BY kind, state');
    const sum = (kind: string, state: string) => (p.find(x => x.kind === kind && x.state === state)?.cents ?? 0) / 100;
    return {
      tabs: tabs.length, usedUsd: usd(tabs.reduce((s, t) => s + t.used, 0)), owedUsd: usd(tabs.reduce((s, t) => s + t.owed, 0)),
      paidUsd: sum('paid', 'confirmed'), waivedUsd: sum('waived', 'confirmed'), waitingUsd: sum('paid', 'sent'), rejectedUsd: sum('paid', 'rejected'),
      overdue: tabs.filter(t => t.overdue).length
    };
  }
}
