// Direct payments: buyers pay the sites that did their work themselves, with the site's own payment link or
// instructions. PageWatt computes what is owed from signed receipts and never receives, holds or sends money.
//
// - Tab: what one paying organization owes one selling organization, for all its sites and devices together = receipted
//   work (usage rows marked direct) less the payments the seller confirmed (or wrote off). Work for one's own sites, and
//   by sites run by the platform, is owed to nobody.
// - Statement: one a month for each buyer, on the 1st (UTC), listing every seller owed at least STATEMENT_CENTS, due within
//   DUE_DAYS. Smaller amounts wait for a later one. When a seller's limit is nearly reached before that, the statement goes
//   out early, at most once every EARLY_DAYS. A buyer may pay earlier, from one cent.
// - Payment: the buyer pays on the site's side, then says so here ("sent"); the site confirms it or says it did not arrive.
//   A seller may choose that a payment it does not answer within CONFIRM_DAYS counts as received (off by default).
// - Limits: each seller sets how much one buyer may owe it; the auction stops matching that pair at the limit (market.ts).
// - Overdue: a statement past its date, with no payment ever declared for it, stops the buyer's bids everywhere until it
//   is dealt with. Once a payment is declared, only the pair is limited: a site that never answers, or disagrees,
//   cannot shut a buyer out of the market.

import type { Db } from './db.ts';
import { OWN_PAGES } from './own-pages.ts';

export const STATEMENT_CENTS = 500;
/** How much one buyer may owe one seller when it has not chosen (cents), and the most it may choose. */
export const TAB_LIMIT_CENTS = 1000, MAX_TAB_LIMIT_CENTS = 100_000;
export const DUE_DAYS = 14;
/** Unanswered payments count as received after this long, for sellers that chose it. */
export const CONFIRM_DAYS = 14;
/** Between two statements sent early, and the part of a seller's limit that calls for one. */
const EARLY_DAYS = 7, NEARLY = 0.9;
/** Nano-dollars per cent. */
const NANO = 10_000_000;
const DAY = 864e5;

export interface Details { link: string | null; note: string | null; limitCents: number; autoConfirm: boolean; terms: number | null }
export interface PaymentRow {
  id: string; payer: string; seller: string; payee: string; cents: number; kind: 'paid' | 'waived';
  state: 'sent' | 'confirmed' | 'rejected'; reference: string | null; created: number; decided: number | null;
  /** 1: counted as received because the seller, which chose this, did not answer. */
  auto?: number;
}
export interface Tab {
  payer: string; payee: string;
  /** The seller's sites and devices that did the work (nano-dollars), most first. */
  sites: Array<{ site: string; used: number }>;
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
export function cleanDetails(r: { link?: unknown; note?: unknown; limitUsd?: unknown; autoConfirm?: unknown } | null): { link: string | null; note: string | null; limitCents: number; autoConfirm: boolean } | Err {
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
  return { link, note, limitCents: Math.round(usd * 100), autoConfirm: r?.autoConfirm === true };
}

export class Direct {
  constructor(private db: Db, private now: () => number = () => Date.now()) {}

  // ---- Settings of an organization ----

  async details(org: string): Promise<Details> {
    const r = await this.db.first<{ pay_link: string | null; pay_note: string | null; tab_limit: number | null; direct_terms: number | null; auto_confirm: number }>(
      'SELECT pay_link, pay_note, tab_limit, direct_terms, auto_confirm FROM orgs WHERE id = ?', org);
    return { link: r?.pay_link ?? null, note: r?.pay_note ?? null, limitCents: r?.tab_limit ?? TAB_LIMIT_CENTS, autoConfirm: !!r?.auto_confirm, terms: r?.direct_terms ?? null };
  }
  async setDetails(org: string, d: { link: string | null; note: string | null; limitCents: number; autoConfirm: boolean }) {
    await this.db.run('UPDATE orgs SET pay_link = ?, pay_note = ?, tab_limit = ?, auto_confirm = ? WHERE id = ?', d.link, d.note, d.limitCents, d.autoConfirm ? 1 : 0, org);
  }
  async acceptTerms(org: string) { await this.db.run('UPDATE orgs SET direct_terms = COALESCE(direct_terms, ?) WHERE id = ?', this.now(), org); }

  /** The organization paid for a selling site's work and its limit per buyer (nano-dollars); org null when nobody is. */
  /**
   * own: PageWatt's own organizations. One of them may sell without payment details (its sites and computers serve
   * PageWatt's own bids, which pay nobody); outside buyers then get no credit with it (limit 0) until it has some.
   */
  async sellerTerms(site: string, own: string[] = []): Promise<{ org: string | null; limit: number }> {
    // PageWatt's demo pages are run by the platform, whichever organization lists them in its dashboard: nobody is owed
    // for their work, as for any platform-run site.
    if (site in OWN_PAGES) return { org: null, limit: TAB_LIMIT_CENTS * NANO };
    const org = site.startsWith('fleet-')
      ? (await this.db.first<{ org: string }>('SELECT org FROM fleet_settings WHERE site = ?', site))?.org ?? null
      : (await this.db.first<{ org: string | null }>('SELECT org FROM sites WHERE id = ? AND verified = 1', site))?.org ?? null;
    if (!org) return { org, limit: TAB_LIMIT_CENTS * NANO };
    const d = await this.details(org);
    return { org, limit: own.includes(org) && !d.link && !d.note ? 0 : d.limitCents * NANO };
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
    const key = (x: { payer: string; payee: string }) => `${x.payer}|${x.payee}`;
    const byTab = new Map<string, PaymentRow[]>();
    for (const p of payments) byTab.set(key(p), [...(byTab.get(key(p)) ?? []), p]);
    const since = new Map(dues.map(d => [key(d), d.since]));
    const pairs = new Map<string, { payer: string; payee: string; used: number; sites: Tab['sites'] }>();
    for (const u of used) {
      const t = pairs.get(key(u)) ?? { payer: u.payer, payee: u.payee, used: 0, sites: [] };
      t.used += u.used; t.sites.push({ site: u.seller, used: u.used });
      pairs.set(key(u), t);
    }
    return [...pairs.values()].map(u => {
      const mine = byTab.get(key(u)) ?? [], s = since.get(key(u)) ?? null;
      const paid = mine.filter(p => p.state === 'confirmed').reduce((n, p) => n + p.cents * NANO, 0);
      const owed = Math.max(0, u.used - paid), sent = mine.find(p => p.state === 'sent') ?? null;
      const rejected = s === null ? null : mine.filter(p => p.state === 'rejected' && p.created >= s).at(-1) ?? null;
      const due = s === null ? null : s + DUE_DAYS * DAY, ok = payable.has(u.payee);
      return {
        payer: u.payer, payee: u.payee, sites: u.sites.sort((a, b) => b.used - a.used || (a.site < b.site ? -1 : 1)), used: u.used, paid, owed, since: s, due, sent, rejected, payable: ok,
        overdue: due !== null && due < this.now() && !sent && !rejected && ok, openCents: sent ? 0 : Math.floor(owed / NANO)
      };
    });
  }
  private async tab(payer: string, payee: string) {
    return (await this.tabs({ payer })).find(t => t.payee === payee) ?? null;
  }

  /**
   * What each payer has paid, per selling site, as the market keeps it. A payment is made to the seller for all its
   * sites; it is counted against them in a fixed order. Only the sum matters: the limit is on the seller's total.
   */
  async paidTotals(payer?: string): Promise<Array<[payer: string, site: string, nano: number]>> {
    const out = new Map<string, [string, string, number]>();
    for (const t of await this.tabs(payer ? { payer } : {})) {
      let left = t.paid;
      for (const s of [...t.sites].sort((a, b) => (a.site < b.site ? -1 : 1))) {
        const nano = Math.min(left, s.used), k = `${t.payer}|${s.site}`, row = out.get(k) ?? [t.payer, s.site, 0];
        left -= nano; row[2] += nano; out.set(k, row);
      }
    }
    return [...out.values()];
  }

  /** Writes the statements that are due, closes tabs back under the amount, and finds late ones. Returns what is new, per payer. */
  async statements(): Promise<{ issued: Array<{ payer: string; tabs: Tab[] }>; overdue: Tab[]; newlyOverdue: Tab[] }> {
    const now = this.now(), all = await this.tabs(), newlyOverdue: Tab[] = [], open = new Map<string, Tab[]>();
    for (const t of all) {
      const reached = t.owed >= STATEMENT_CENTS * NANO;
      // The time to pay starts once the seller has said how it is paid.
      if (reached && t.since === null && t.payable && !t.sent) open.set(t.payer, [...(open.get(t.payer) ?? []), t]);
      else if (!reached && t.since !== null) await this.clearDue(t);
    }
    const issued: Array<{ payer: string; tabs: Tab[] }> = [];
    if (open.size) {
      const d = new Date(now), month = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
      const last = new Map((await this.db.all<{ payer: string; at: number }>('SELECT payer, MAX(at) AS at FROM direct_statements GROUP BY payer')).map(r => [r.payer, r.at]));
      const limits = new Map((await this.db.all<{ id: string; tab_limit: number }>('SELECT id, tab_limit FROM orgs WHERE tab_limit IS NOT NULL')).map(o => [o.id, o.tab_limit]));
      for (const [payer, tabs] of open) {
        const at = last.get(payer) ?? 0;
        let send = now - at >= EARLY_DAYS * DAY && tabs.some(t => t.owed >= NEARLY * (limits.get(t.payee) ?? TAB_LIMIT_CENTS) * NANO);
        if (!send && at < month) {
          // The monthly statement: something was already owed when the month began.
          const before = new Map((await this.db.all<{ payee: string; used: number }>(
            'SELECT payee, SUM(amount) AS used FROM usage WHERE direct = 1 AND payer = ? AND payee IS NOT NULL AND hour < ? GROUP BY payee', payer, month / 1000)).map(r => [r.payee, r.used]));
          send = tabs.some(t => (before.get(t.payee) ?? 0) - t.paid >= STATEMENT_CENTS * NANO);
        }
        if (!send) continue;
        await this.db.batch([
          ...tabs.map(t => [`INSERT OR IGNORE INTO direct_due (payer, seller, payee, since) VALUES (?, '', ?, ?)`, payer, t.payee, now] as [string, ...Array<string | number | null>]),
          ['INSERT OR IGNORE INTO direct_statements (payer, at, sellers, cents) VALUES (?, ?, ?, ?)', payer, now, tabs.length, tabs.reduce((n, t) => n + t.openCents, 0)]
        ]);
        issued.push({ payer, tabs: tabs.map(t => ({ ...t, since: now, due: now + DUE_DAYS * DAY })) });
      }
    }
    const overdue = all.filter(t => t.overdue && t.owed >= STATEMENT_CENTS * NANO);
    for (const t of overdue) {
      const row = await this.db.first<{ warned: number }>('SELECT warned FROM direct_due WHERE payer = ? AND payee = ?', t.payer, t.payee);
      if (!row || row.warned) continue;
      await this.db.run('UPDATE direct_due SET warned = 1 WHERE payer = ? AND payee = ?', t.payer, t.payee);
      newlyOverdue.push(t);
    }
    return { issued, overdue, newlyOverdue };
  }
  private clearDue(t: { payer: string; payee: string }) {
    return this.db.run('DELETE FROM direct_due WHERE payer = ? AND payee = ?', t.payer, t.payee);
  }

  /** Payments left without an answer for CONFIRM_DAYS, to sellers that chose this: they count as received. */
  async autoConfirm(): Promise<PaymentRow[]> {
    const rows = await this.db.all<PaymentRow>(
      `SELECT p.* FROM direct_payments p JOIN orgs g ON g.id = p.payee WHERE p.state = 'sent' AND p.created <= ? AND g.auto_confirm = 1`, this.now() - CONFIRM_DAYS * DAY);
    for (const p of rows) {
      await this.db.run(`UPDATE direct_payments SET state = 'confirmed', auto = 1, decided = ? WHERE id = ? AND state = 'sent'`, this.now(), p.id);
      await this.clearDue(p);
    }
    return rows;
  }

  // ---- Payments ----

  /** The buyer says it paid `cents` to a seller. */
  async declare(payer: string, payee: string, cents: unknown, reference: unknown): Promise<PaymentRow | Err> {
    const t = await this.tab(payer, payee);
    if (!t) return { error: 'You have no tab with this seller.' };
    if (t.sent) return { error: 'A payment to this seller is already waiting for its answer.' };
    if (!Number.isInteger(cents) || (cents as number) < 1 || (cents as number) > t.openCents) return { error: `cents: from 1 to ${t.openCents}, what you owe this seller` };
    return this.add(payer, payee, cents as number, 'paid', 'sent', reference);
  }
  /** The site records a payment it received without being told, or writes an amount off. */
  async record(payee: string, payer: string, cents: unknown, kind: unknown): Promise<PaymentRow | Err> {
    if (kind !== 'paid' && kind !== 'waived') return { error: 'kind: paid (you received it) or waived (you write it off)' };
    const t = await this.tab(payer, payee);
    if (!t) return { error: 'This buyer has no tab with you.' };
    if (t.sent) return { error: 'This buyer says a payment was sent: confirm it, or say it did not arrive, first.' };
    if (!Number.isInteger(cents) || (cents as number) < 1 || (cents as number) > t.openCents) return { error: `cents: from 1 to ${t.openCents}, what this buyer owes` };
    const p = await this.add(payer, payee, cents as number, kind, 'confirmed', null);
    if (!('error' in p)) await this.clearDue(p);
    return p;
  }
  private async add(payer: string, payee: string, cents: number, kind: PaymentRow['kind'], state: PaymentRow['state'], reference: unknown): Promise<PaymentRow | Err> {
    const p: PaymentRow = {
      id: crypto.randomUUID(), payer, seller: '', payee, cents, kind, state, created: this.now(), decided: state === 'sent' ? null : this.now(),
      reference: typeof reference === 'string' && reference.trim() ? reference.trim().slice(0, 100) : null
    };
    try {
      await this.db.run('INSERT INTO direct_payments (id, payer, seller, payee, cents, kind, state, reference, created, decided) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        p.id, payer, p.seller, payee, cents, kind, state, p.reference, p.created, p.decided);
    } catch (e) {
      // Two at once: the unique index keeps one.
      if (/UNIQUE/i.test((e as Error).message)) return { error: 'A payment to this seller is already waiting for its answer.' };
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
      const t = await this.tab(p.payer, payee);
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
    return late ? `${late} payment${late > 1 ? 's are' : ' is'} overdue: pay the seller${late > 1 ? 's' : ''} first (dashboard, Billing).` : null;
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
