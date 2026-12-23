import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AUCTION_SECONDS } from '@pagewatt/spec';
import { orgBlockers } from '../src/deletion.ts';
import { cleanDetails, Direct, DUE_DAYS } from '../src/direct.ts';
import { payProblem } from '../src/pay.ts';
import { directRoutes, runDirect, syncOwnPayer, syncSeller } from '../src/direct-routes.ts';
import { Market } from '../src/market.ts';
import { Money } from '../src/money.ts';
import { Orgs } from '../src/orgs.ts';
import { Owners } from '../src/owners.ts';
import type { Sql } from '../src/queue.ts';
import { memoryD1, memoryDb, sqlite } from './helpers.ts';

function memorySql(): Sql {
  const db = new DatabaseSync(':memory:');
  return { exec(q, ...p) { const st = db.prepare(q); return (/^\s*SELECT/i.test(q) ? st.all(...p) : (st.run(...p), [])) as any[]; } };
}
const DAY = 864e5, HOUR = 3600e3, START = Date.UTC(2027, 0, 4);

/** A platform in direct mode: the account database, and the market behind the same calls as its Durable Object. */
function platform() {
  let t = START - HOUR; // tabs start on the next full hour
  vi.spyOn(Date, 'now').mockImplementation(() => t); // the routes read the same clock
  const raw = sqlite(), db = memoryDb(raw), market = new Market(memorySql(), () => t, true);
  const stub = {
    directInfo: async () => ({ from: market.directFrom(), sellers: market.sellerSites(), unknown: market.unknownPayers() }),
    receiptsFrom: async (h: number, n: number) => market.receiptsFrom(h, n),
    cancelOwners: async (o: string[]) => market.cancelOwners(o),
    directSync: async (s: any) => {
      for (const x of s.own ?? []) market.setOwnPayer(x);
      for (const x of s.payers ?? []) market.setPayer(x[0], x[1]);
      for (const x of s.terms ?? []) market.setSellerTerms(x[0], x[1], x[2]);
      for (const x of s.paid ?? []) market.setPaid(x[0], x[1], x[2]);
    }
  };
  const env = { DB: memoryD1(raw), SETTLEMENT: 'direct', MARKET: { idFromName: (x: string) => x, get: () => stub } } as any;
  const owners = new Owners(db, () => t), orgs = new Orgs(db, () => t), direct = new Direct(db, () => t);
  let lease = 0;
  return {
    db, env, market, direct, owners,
    now: () => t, at: (x: number) => { t = x; }, pass: (ms: number) => { t += ms; },
    async org(name: string) {
      const person = await owners.ownerFor(`${name.toLowerCase()}@example.org`);
      const o = await orgs.create(person.id, name); if ('error' in o) throw new Error(o.error);
      return { id: o.id, person: person.id };
    },
    async seller(name: string, domain: string, usdPerHour: number, limitUsd?: number) {
      const o = await this.org(name), site = await owners.addSite(o.id, domain, o.person);
      if ('error' in site) throw new Error(site.error);
      await owners.markVerified(site);
      await this.call(o.id, 'PUT', 'details', { link: `https://pay.example/${name}`, ...(limitUsd ? { limitUsd } : {}) });
      market.setSeller(site.id, usdPerHour * 1e6);
      await syncSeller(env, site.id);
      return { ...o, site: site.id };
    },
    bid(org: string, usdPerHour: number, budgetUsd = 10_000) {
      return market.placeBid({ owner: `buyer:${org}`, payer: org, site: `buyer-${org}`, job: 'j', market: 'm', price: usdPerHour * 1e6, budget: budgetUsd * 1e9 });
    },
    /** One auction in which readers of `sites` ask for work `asks` times each. */
    round(sites: string[], asks = 4, leaseMilli = 60_000) {
      t += AUCTION_SECONDS * 1000;
      for (const s of sites) for (let i = 0; i < 400; i++) market.observe(s);
      market.auction(new Map(market.openBids().map(b => [b.id, 1e12])), sites[0]);
      for (let i = 0; i < asks; i++) for (const s of sites) {
        const c = market.claim(s); if (!c) continue;
        const id = `L${++lease}`, cost = Math.min(c.limit, leaseMilli);
        market.confirm(c.id, id, cost); market.settle(id, cost);
      }
    },
    /** Writes receipts of past hours and runs the hourly job. */
    async hour() { t = (Math.floor(t / HOUR) + 2) * HOUR; market.expire(); market.closeHours(); return runDirect(env, t); },
    async call(org: string, method: string, path: string, body?: unknown) {
      const [what, id, act] = path.split('/');
      const r = await directRoutes(new Request('https://x.test/', { method, ...(body ? { body: JSON.stringify(body) } : {}) }), env, org, what || undefined, id, act, async () => {});
      return { status: r.status, ...(await r.json() as any) };
    },
    owed: (payer: string, site: string) => { const x = market.tab(payer, site); return x.used - x.paid; }
  };
}

describe('direct payments', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('a market of 3 buyers and 3 sites: tabs never pass their limit, payments reopen them, a buyer who never pays is stopped', async () => {
    const p = platform();
    const tales = await p.seller('Tales', 'tales.example', 40), news = await p.seller('News', 'news.example', 50, 25), wiki = await p.seller('Wiki', 'wiki.example', 60);
    const lab = await p.org('Lab'), press = await p.org('Press'), ghost = await p.org('Ghost');
    const sites = [tales.site, news.site, wiki.site], limit: Record<string, number> = { [tales.site]: 10e9, [news.site]: 25e9, [wiki.site]: 10e9 };
    expect(await p.direct.buyProblem(lab.id)).toContain('Agree');
    for (const b of [lab, press, ghost]) await p.call(b.id, 'POST', 'terms');
    expect(await p.direct.buyProblem(lab.id)).toBeNull();
    p.bid(lab.id, 100); p.bid(press.id, 90); p.bid(ghost.id, 120);

    // Work sold before the first full hour (test money) is owed to nobody.
    p.round(sites);
    for (const b of [lab, press, ghost]) for (const s of sites) expect(p.owed(b.id, s)).toBe(0);
    p.at(START);

    const siteOf: Record<string, string> = { [tales.id]: tales.site, [news.id]: news.site, [wiki.id]: wiki.site };
    let declared = 0, paidUsd = 0;
    for (let day = 0; day < 40; day++) {
      for (let k = 0; k < 10; k++) {
        p.round(sites);
        for (const b of [lab, press, ghost]) for (const s of sites) expect(p.owed(b.id, s)).toBeLessThanOrEqual(limit[s]!);
      }
      await p.hour();
      // Lab and Press pay each statement in full; the sites confirm.
      for (const b of [lab, press]) for (const tab of (await p.call(b.id, 'GET', '')).paying.tabs) {
        if (!tab.due) continue;
        expect(tab.link).toMatch(/^https:\/\/pay\.example/);
        const r = await p.call(b.id, 'POST', 'pay', { payee: tab.payee, cents: tab.openCents, reference: 'inv 1' });
        expect(r.status).toBe(201); declared++;
        const site = siteOf[tab.payee]!, before = p.owed(b.id, site);
        expect((await p.call(tab.payee, 'POST', `payments/${r.id}/confirm`)).status).toBe(200);
        expect(p.owed(b.id, site)).toBe(before - tab.openCents * 1e7); // the market knows at once
        paidUsd += tab.openCents / 100;
      }
      p.at(START + (day + 1) * DAY);
    }
    await p.hour();

    expect(declared).toBeGreaterThan(20); // a statement a week at most, for every seller at once
    // Ghost never owed a site more than its limit; after 14 days its bid was cancelled everywhere and new ones are refused.
    expect(p.owed(ghost.id, tales.site)).toBeGreaterThan(9.9e9);
    expect(p.owed(ghost.id, news.site)).toBeLessThan(25e9); // stopped by the overdue rule before this site's higher limit
    expect(p.market.openBids().map(b => b.owner).sort()).toEqual([`buyer:${lab.id}`, `buyer:${press.id}`].sort());
    expect(await p.direct.buyProblem(ghost.id)).toContain('2 payments are overdue'); // the third was under $5 at the first statement, and is on the next one

    // The market's tabs and the signed receipts agree to the nano-dollar, the fee is 0, and Stripe's side has nothing to charge.
    for (const t of await p.direct.tabs()) expect(p.market.tab(t.payer, siteOf[t.payee]!)).toEqual({ used: t.used, paid: t.paid });
    expect((await p.direct.tabs()).length).toBe(9);
    expect((await p.direct.totals()).paidUsd).toBeCloseTo(paidUsd, 6);
    expect((await p.db.first<any>('SELECT SUM(fee) AS f FROM usage WHERE direct = 1')).f).toBe(0);
    const stripe = new Money(p.db, null, p.now);
    for (const b of [lab, press, ghost]) expect((await stripe.payer(b.id)).used).toBe((await p.db.first<any>('SELECT COALESCE(SUM(amount), 0) AS s FROM usage WHERE payer = ? AND direct = 0', b.id)).s);

    // Ghost says it paid one site, which did not receive it: no longer "overdue" there, but that tab stays full.
    const tab = (await p.call(ghost.id, 'GET', '')).paying.tabs.find((x: any) => x.payee === tales.id);
    const said = await p.call(ghost.id, 'POST', 'pay', { payee: tab.payee, cents: tab.openCents });
    expect((await p.call(tales.id, 'POST', `payments/${said.id}/reject`)).state).toBe('rejected');
    expect(p.owed(ghost.id, tales.site)).toBeGreaterThan(9.9e9);
    expect(await p.direct.buyProblem(ghost.id)).toContain('1 payment is overdue');
    // It turns up later: the site can still confirm it.
    expect((await p.call(tales.id, 'POST', `payments/${said.id}/confirm`)).status).toBe(200);
    expect(p.owed(ghost.id, tales.site)).toBeLessThan(1e7);
  }, 60_000);

  it('a buyer at its limits leaves the capacity, and the price, to the others', async () => {
    const p = platform();
    const only = await p.seller('Only', 'only.example', 40);
    const rich = await p.org('Rich'), small = await p.org('Small');
    const high = p.bid(rich.id, 200);
    p.at(START);
    for (let k = 0; k < 60 && p.owed(rich.id, only.site) < 9.9e9; k++) p.round([only.site]);
    expect(p.owed(rich.id, only.site)).toBeGreaterThan(9.9e9);
    const low = p.bid(small.id, 80), spent = p.market.bid(high)!.spent, before = p.market.bid(low)!.spent;
    p.round([only.site]); p.round([only.site]);
    expect(p.market.bid(high)!.spent - spent).toBeLessThan(0.1e9);
    expect(p.market.bid(low)!.spent).toBeGreaterThan(before);
    expect(p.market.lastPrice()).toBeLessThanOrEqual(80e6);
  });

  it('checks who may pay, confirm, record and write off, and for how much', async () => {
    const p = platform();
    const site = await p.seller('Tales', 'tales.example', 40), buyer = await p.org('Lab'), other = await p.org('Other');
    p.bid(buyer.id, 100); p.at(START);
    p.round([site.site]); await p.hour();
    const [tab] = (await p.call(buyer.id, 'GET', '')).paying.tabs;
    expect(tab).toMatchObject({ siteName: 'tales.example', limitUsd: 10, due: null });
    const pay = (org: string, cents: unknown) => p.call(org, 'POST', 'pay', { payee: tab.payee, cents });
    expect((await pay(buyer.id, tab.openCents + 1)).status).toBe(409);
    expect((await pay(buyer.id, 0.5)).status).toBe(409);
    expect((await pay(other.id, 1)).error).toContain('no tab');
    // Under the statement amount a buyer may still pay early, one payment at a time.
    const one = await pay(buyer.id, 10);
    expect(one.status).toBe(201);
    expect((await pay(buyer.id, 10)).status).toBe(409);
    for (const org of [buyer.id, other.id]) expect((await p.call(org, 'POST', `payments/${one.id}/confirm`)).status).toBe(409); // only the site answers
    expect((await orgBlockers(p.db, site.id, p.now())).map(b => b.what)).toEqual(['1 payment from buyers to confirm.']);
    expect((await p.call(site.id, 'POST', `payments/${one.id}/confirm`)).status).toBe(200);
    expect((await p.call(site.id, 'POST', `payments/${one.id}/confirm`)).status).toBe(409); // once
    expect((await orgBlockers(p.db, buyer.id, p.now()))[0]!.what).toContain('Owed to sites');
    // The site writes the rest off.
    expect((await p.call(other.id, 'POST', 'record', { buyer: buyer.id, cents: 1, kind: 'waived' })).status).toBe(409);
    expect((await p.call(site.id, 'POST', 'record', { buyer: buyer.id, cents: tab.openCents - 10, kind: 'waived' })).status).toBe(201);
    expect(p.owed(buyer.id, site.site)).toBeLessThan(1e7);
    expect(await orgBlockers(p.db, buyer.id, p.now())).toEqual([]);
    // A buyer that bought nothing here never sees how the site is paid.
    expect(JSON.stringify(await p.call(other.id, 'GET', ''))).not.toContain('pay.example');
  });

  it("owes nothing for one's own sites or sites run by the platform, and does not count time before the site can be paid", async () => {
    const p = platform();
    const own = await p.seller('Own', 'own.example', 40), bare = await p.org('Bare');
    const site = await p.owners.addSite(bare.id, 'bare.example', bare.person); if ('error' in site) throw new Error(site.error);
    await p.owners.markVerified(site);
    for (const s of [site.id, 'demo']) { p.market.setSeller(s, 40e6); await syncSeller(p.env, s); }
    p.bid(own.id, 100); p.at(START);
    for (let k = 0; k < 20; k++) p.round([own.site, site.id, 'demo']);
    await p.hour();
    const tabs = await p.direct.tabs();
    expect(tabs.flatMap(t => t.sites.map(s => s.site))).toEqual([site.id]); // not its own site, not the demo
    expect(p.market.tab(own.id, 'demo').used).toBeGreaterThan(10e9); // and these two have no limit
    expect(p.market.tab(own.id, own.site).used).toBeGreaterThan(10e9);
    expect(await p.direct.sellProblem(bare.id)).toContain('how buyers pay you');
    p.pass((DUE_DAYS + 5) * DAY);
    await p.hour();
    expect((await p.direct.tabs())[0]!.since).toBeNull(); // nobody can be late before the site says how it is paid
    expect(await orgBlockers(p.db, own.id, p.now())).toEqual([]);
  });

  it("lets PageWatt's own organizations sell without payment details, with no credit for outside buyers", async () => {
    const p = platform();
    const bare = await p.org('Bare');
    const site = await p.owners.addSite(bare.id, 'bare.example', bare.person); if ('error' in site) throw new Error(site.error);
    await p.owners.markVerified(site);
    expect((await p.direct.sellerTerms(site.id)).limit).toBeGreaterThan(0); // an ordinary seller: the default credit
    expect(await p.direct.sellerTerms(site.id, [bare.id])).toEqual({ org: bare.id, limit: 0 }); // own, no details: none
    expect((await p.direct.sellerTerms('poems-pagewatt-com', [bare.id])).org).toBeNull(); // a demo page: run by the platform
  });

  it('accepts only https payment links and sensible limits', () => {
    expect(cleanDetails({ link: 'javascript:alert(1)' })).toHaveProperty('error');
    expect(cleanDetails({ link: 'http://pay.example' })).toHaveProperty('error');
    expect(cleanDetails({ link: 'https://user:pw@pay.example' })).toHaveProperty('error');
    expect(cleanDetails({})).toHaveProperty('error');
    expect(cleanDetails({ note: 'Bank transfer, ask us', limitUsd: 4 })).toHaveProperty('error');
    expect(cleanDetails({ note: 'Bank transfer, ask us' })).toEqual({ link: null, note: 'Bank transfer, ask us', limitCents: 1000, autoConfirm: false });
    expect(cleanDetails({ note: 'Ask us', autoConfirm: true })).toMatchObject({ autoConfirm: true });
  });

  it('one amount, one limit and one payment for all the sites of a seller', async () => {
    const p = platform(), a = await p.seller('Duo', 'one.example', 40), lab = await p.org('Lab');
    const second = await p.owners.addSite(a.id, 'two.example', a.person); if ('error' in second) throw new Error(second.error);
    await p.owners.markVerified(second); p.market.setSeller(second.id, 40e6); await syncSeller(p.env, second.id);
    p.bid(lab.id, 100); p.at(START);
    const both = () => p.owed(lab.id, a.site) + p.owed(lab.id, second.id);
    for (let k = 0; k < 40; k++) { p.round([a.site, second.id]); expect(both()).toBeLessThanOrEqual(10e9); }
    expect(p.owed(lab.id, a.site)).toBeGreaterThan(0); expect(p.owed(lab.id, second.id)).toBeGreaterThan(0);
    await p.hour();
    const tabs = (await p.call(lab.id, 'GET', '')).paying.tabs;
    expect(tabs).toHaveLength(1);
    expect(tabs[0].siteName).toMatch(/^(one|two)\.example and 1 other$/);
    expect(tabs[0].sites).toHaveLength(2);
    const pay = await p.call(lab.id, 'POST', 'pay', { payee: a.id, cents: tabs[0].openCents });
    await p.call(a.id, 'POST', `payments/${pay.id}/confirm`);
    expect(both()).toBeLessThan(1e7); // the market counts the payment for both sites
    for (const s of [a.site, second.id]) expect(p.owed(lab.id, s)).toBeGreaterThanOrEqual(0);
  });

  it('sends a buyer one statement a month for every seller, early only when a limit is nearly reached', async () => {
    const p = platform(), lab = await p.org('Lab');
    const s = [await p.seller('Aa', 'a.example', 40, 100), await p.seller('Bb', 'b.example', 40, 100), await p.seller('Cc', 'c.example', 40, 100)];
    const work = (payee: string, dollars: number, at = p.now()) => p.db.run('INSERT INTO usage (hour, bid, seller, payer, payee, work, amount, fee, direct) VALUES (?, ?, ?, ?, ?, 1, ?, 0, 1)',
      Math.floor(at / 1000), crypto.randomUUID(), `s-${payee}`, lab.id, payee, dollars * 1e9);
    p.at(START); // 4 January
    await work(s[0]!.id, 20); await work(s[1]!.id, 7); await work(s[2]!.id, 3);
    p.pass(5 * DAY);
    expect((await p.direct.statements()).issued).toEqual([]); // not before the end of the month
    p.at(Date.UTC(2027, 1, 1, 1));
    const [feb, ...more] = (await p.direct.statements()).issued;
    expect(more).toEqual([]);
    expect(feb!.tabs.map(t => t.openCents).sort((x, y) => x - y)).toEqual([700, 2000]); // $3 waits for a later one
    p.pass(HOUR);
    expect((await p.direct.statements()).issued).toEqual([]); // once
    await work(s[2]!.id, 88); // 91 of 100: this seller is about to stop
    expect((await p.direct.statements()).issued).toEqual([]); // at most one a week
    p.pass(8 * DAY);
    expect((await p.direct.statements()).issued.map(i => i.tabs.map(t => t.payee))).toEqual([[s[2]!.id]]);
    // Each keeps its own date.
    expect((await p.direct.tabs()).map(t => t.overdue)).toEqual([false, false, false]);
    p.at(Date.UTC(2027, 1, 16));
    expect((await p.direct.statements()).newlyOverdue).toHaveLength(2);
  });

  it('counts an unanswered payment as received after 14 days, only for a seller that chose it', async () => {
    const p = platform(), yes = await p.seller('Yes', 'yes.example', 40), no = await p.seller('No', 'no.example', 40), lab = await p.org('Lab');
    await p.call(yes.id, 'PUT', 'details', { link: 'https://pay.example/Yes', autoConfirm: true });
    p.bid(lab.id, 100); p.at(START);
    for (let k = 0; k < 10; k++) p.round([yes.site, no.site]);
    await p.hour();
    for (const t of (await p.call(lab.id, 'GET', '')).paying.tabs) expect((await p.call(lab.id, 'POST', 'pay', { payee: t.payee, cents: t.openCents })).status).toBe(201);
    p.pass(13 * DAY);
    expect(await p.hour()).toMatchObject({ autoConfirmed: 0 });
    p.pass(DAY);
    expect(await p.hour()).toMatchObject({ autoConfirmed: 1 });
    expect(p.owed(lab.id, yes.site)).toBeLessThan(1e7);
    expect(p.owed(lab.id, no.site)).toBeGreaterThan(1e9);
    expect((await p.call(yes.id, 'GET', '')).earning.payments[0]).toMatchObject({ state: 'confirmed', auto: true });
    expect((await p.call(no.id, 'GET', '')).earning.payments[0]).toMatchObject({ state: 'sent', auto: false });
  });

  it('never matches a bid of PageWatt itself with a site that would be owed money', async () => {
    const p = platform();
    const ours = await p.seller('Ours', 'ours.example', 0.05), other = await p.seller('Other', 'other.example', 0.04);
    p.pass(2 * HOUR);
    const house = p.market.placeHouseBid({ owner: `buyer:${ours.id}`, payer: ours.id, site: 'tales', job: 'j', market: 'm', price: 0.1e6, budget: 0 } as any, 1e9, 'template');
    const sold = (site: string) => p.market.tab(ours.id, site).used;
    for (let i = 0; i < 5; i++) p.round([other.site, ours.site]);
    expect(sold(other.site)).toBe(0);
    expect(p.market.bid(house)!.spent).toBeGreaterThan(0); // it ran on its own site
    await p.hour();
    expect((await p.direct.tabs({ payer: ours.id })).reduce((n, x) => n + x.owed, 0)).toBe(0);
    // A test order the platform's owner places by hand is covered too, at any price.
    p.env.PROTECTED_ACCOUNTS = ours.person;
    await syncOwnPayer(p.env, ours.id);
    expect(await payProblem(p.env, ours.id)).toBeNull();
    p.bid(ours.id, 5);
    for (let i = 0; i < 5; i++) p.round([other.site, ours.site]);
    expect(sold(other.site)).toBe(0);
    // An ordinary buyer still uses the other site.
    const lab = await p.org('Lab');
    p.bid(lab.id, 0.2); p.round([other.site]);
    expect(p.market.tab(lab.id, other.site).used).toBeGreaterThan(0);
    expect(await payProblem(p.env, lab.id)).toContain('Agree to pay');
  });

  it('does not show the email address that names a personal organization to the other party', async () => {
    const p = platform(), news = await p.seller('News', 'news.example', 0.05);
    const person = await p.owners.ownerFor('someone@example.org');
    p.pass(2 * HOUR);
    p.bid(person.id, 0.2); p.round([news.site]); await p.hour();
    const seen = JSON.stringify(await p.call(news.id, 'GET', ''));
    expect(seen).toContain(`Account ${person.id.slice(0, 8)}`);
    expect(seen).not.toContain('someone@example.org');
  });
});
