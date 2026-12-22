// Buyers (SPEC §8.1): profiles, signing keys, signed orders, automated checks and the review queue.
//
// An order is a job manifest plus a bid, signed with the buyer's own Ed25519 key. Automated checks run
// on every order; orders from new buyers, or with anything flagged, wait in the admin review queue
// with their job created but no bid (so nothing runs). Trusted buyers' clean orders go live at once.
//
// A buyer is an organization (SPEC §3.5): the "owner" columns of buyers, buyer_keys and orders hold the
// organization's id (for accounts from before organizations, the same id as their personal organization).

import {
  hasReferenceSpeed, isPublicUrl, levelOf, fragmentInputProblems, keyId, ORDER_MAX_AGE_MS, orderProblems, personalData, taskInfo, unitSeconds, validateJob,
  type BuyOrder, type PersonalDataFinding
} from '@pagewatt/spec';
import { sha256, type Db } from './db.ts';

/** Buyer queues: "buyer--…". A site id made from a domain never has two dashes in a row. */
export const BUYER_PREFIX = 'buyer--';
export const isBuyerSite = (site: string) => site.startsWith(BUYER_PREFIX);

export const MAX_ORDER_INPUTS = 20_000;
/** Budget limits per order, USD: new buyers stay small until trusted. */
export const BUDGET_LIMIT = { new: 100, trusted: 10_000 } as const;
/** How many inputs' pages are fetched to check they are public and hold the text. */
const SAMPLED_PAGES = 3;

export type BuyerState = 'new' | 'trusted' | 'blocked';
export interface Buyer { owner: string; site: string; name: string; state: BuyerState; created: number }
export interface BuyerKey { kid: string; owner: string; x: string; label: string; created: number; revoked: number | null }
export type OrderState = 'review' | 'live' | 'rejected' | 'cancelled' | 'killed';
export interface OrderRow {
  id: string; owner: string; kid: string; sha256: string; signature: string; job: string; bid: string | null; market: string; name: string;
  price: number; budget: number; deadline: number | null; inputs: number; state: OrderState; checks: string; sample: string; note: string | null; created: number; decided: number | null;
}

export interface Checks {
  /** Things that refuse the order. */
  errors: string[];
  /** Things a person must look at: the order waits in review. */
  flags: string[];
  personalData: PersonalDataFinding[];
  pages: Array<{ url: string; status: number | null; textFound: boolean | null }>;
  /** An automatic bid's lowest price, µUSD per reference hour (price is then its highest). */
  min?: number;
}

export type FetchPage = (url: string) => Promise<{ status: number; text: string } | null>;

/** Fetches a page anonymously (no cookies, no credentials), up to 2 MB, within 8 s. */
export const fetchPage: FetchPage = async url => {
  try {
    const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(8000), headers: { 'user-agent': 'PageWatt order check (+https://pagewatt.com)' } });
    const type = r.headers.get('content-type') ?? '';
    const text = r.ok && /text|html|xml|json/.test(type) ? (await r.text()).slice(0, 2_000_000) : (await r.body?.cancel(), '');
    return { status: r.status, text };
  } catch { return null; }
};

const plain = (html: string) => html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;|&#34;/g, '"').replace(/&#39;|&apos;|&rsquo;|&#8217;/g, "'")
  .replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\s+/g, ' ').toLowerCase();
const words = (s: string) => s.replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * The automated checks of SPEC §8.1: a valid job on an approved runtime with a hash-pinned, tradable
 * model; public sources only; sampled pages reachable without login and holding the text sent;
 * no personal data patterns (flagged for review). Returns the checks and the order's price.
 */
export async function checkOrder(o: BuyOrder, state: BuyerState, now: number, fetchText: FetchPage): Promise<Checks & { price: number | null }> {
  const c: Checks & { price: number | null } = { errors: [], flags: [], personalData: [], pages: [], price: null };
  c.errors.push(...orderProblems(o));
  if (c.errors.length) return c;

  const age = now - Date.parse(o.created);
  if (age > ORDER_MAX_AGE_MS || age < -5 * 60_000) c.errors.push('created: sign the order within the last 24 hours');

  const v = validateJob(o.job);
  if (!v.ok) { c.errors.push(...v.errors.map(e => `job.${e}`)); return c; }
  // Privacy levels on the market (SPEC §6.5): open (public pages) or fragmented (pseudonymized
  // fragments the buyer made with @pagewatt/fragment). Private-fleet work is never sold; encrypted is not built yet.
  const level = levelOf(o.job);
  if (level === 'private-fleet' || level === 'encrypted') c.errors.push(`job.privacy: the market takes "open" or "fragmented" jobs${level === 'private-fleet' ? ' (private-fleet work runs only on your own devices)' : ''}`);
  if (!hasReferenceSpeed(o.job)) c.errors.push("job.model: this model has no measured reference speed yet, so it can't be traded");
  if (level === 'fragmented') {
    if (o.inputs.length > MAX_ORDER_INPUTS) c.errors.push(`inputs: at most ${MAX_ORDER_INPUTS} per order`);
    if (o.inputs.some(x => !/^[A-Za-z0-9_-]{1,64}$/.test(x.ref) || x.title !== undefined || x.url !== undefined)) c.errors.push('inputs: fragment refs are opaque ids (no page URLs or titles)');
    c.errors.push(...fragmentInputProblems(o.inputs, o.job.fragment!));
  } else if (o.from) {
    // Inputs read from a source by the platform (OrderSource): the source itself is checked below.
    if (level !== 'open') c.errors.push('from: orders reading a source are privacy "open" (public pages)');
  } else if (o.job.source.type !== 'urls') c.errors.push('job.source: {type: "urls", urls: [the sites or pages the inputs come from]}');
  else if (o.job.source.urls.length > 50 || o.job.source.urls.some(u => !isPublicUrl(u) || !u.startsWith('https://'))) c.errors.push('job.source.urls: up to 50 public https URLs');

  if (level !== 'fragmented' && o.inputs.length > MAX_ORDER_INPUTS) c.errors.push(`inputs: at most ${MAX_ORDER_INPUTS} per order`);
  const media = taskInfo(o.job).input !== 'text';
  const bad = level === 'fragmented' || o.from ? -1 : o.inputs.findIndex(x => !x.ref.startsWith('https://') || !isPublicUrl(x.ref.split('#')[0]) || !x.input || (media && (!x.input.startsWith('https://') || !isPublicUrl(x.input))));
  if (bad >= 0) c.errors.push(`inputs[${bad}]: ref must be the public https page it comes from${media ? ', and input a public https file URL' : ', and input non-empty text'}`);

  const seconds = unitSeconds(o.job);
  const b = o.bid;
  const price = typeof b.usdPerHour === 'number' ? Math.round(b.usdPerHour * 1e6) : seconds && typeof b.usdPerUnit === 'number' ? Math.round(b.usdPerUnit * 1e6 * 3600 / seconds) : NaN;
  if (!(price > 0) || price > 100e6) c.errors.push('bid: a price above 0 and at most $100 per reference hour');
  else c.price = price;
  const min = typeof b.minUsdPerHour === 'number' ? Math.round(b.minUsdPerHour * 1e6) : seconds && typeof b.minUsdPerUnit === 'number' ? Math.round(b.minUsdPerUnit * 1e6 * 3600 / seconds) : null;
  if (min !== null) { if (!(min > 0) || !(min < price)) c.errors.push('bid: the minimum must be above 0 and below the price'); else c.min = min; }
  const limit = BUDGET_LIMIT[state === 'trusted' ? 'trusted' : 'new'];
  if (b.budgetUsd > limit) c.errors.push(`bid.budgetUsd: at most $${limit} per order${state === 'trusted' ? '' : ' until your account is trusted'}`);
  if (b.deadline && Date.parse(b.deadline) <= now) c.errors.push('bid.deadline: a future date');
  if (c.errors.length) return c;

  // Personal data patterns: review, not refusal (public pages can hold a contact address).
  c.personalData = personalData(o.inputs);
  if (c.personalData.length) c.flags.push(`possible personal data in ${new Set(c.personalData.map(f => f.input)).size} input(s): ${[...new Set(c.personalData.map(f => f.kind))].join(', ')}`);

  // Sampled pages: public without login, and (for text) holding the text sent.
  // Fragmented orders have no pages to sample: their inputs are pseudonymized text the buyer supplied.
  if (o.from) {
    // The source, read as an anonymous visitor: the sitemap or list file, or a few of the listed URLs.
    const f = o.from;
    const seeds = f.type === 'urls' ? [...new Set([0, Math.floor(f.urls.length / 2), f.urls.length - 1])].slice(0, SAMPLED_PAGES).map(i => f.urls[i]!) : [f.url];
    for (const url of seeds) {
      const page = await fetchText(url);
      c.pages.push({ url, status: page?.status ?? null, textFound: null });
      if (!page || page.status >= 400) c.errors.push(`from: ${url} is not publicly reachable (${page ? `HTTP ${page.status}` : 'no answer'})`);
    }
    c.flags.push(...(state === 'trusted' ? [] : ['inputs are read from the order\'s source after review: check the source']));
    return c;
  }
  const picks = level === 'fragmented' ? [] : [...new Set([0, Math.floor(o.inputs.length / 2), o.inputs.length - 1])].slice(0, SAMPLED_PAGES);
  for (const i of picks) {
    const x = o.inputs[i]!;
    const page = await fetchText(x.ref.split('#')[0]!);
    let textFound: boolean | null = null;
    if (page && page.status < 300 && !media) {
      const t = words(x.input), body = plain(page.text);
      const probe = t.length <= 80 ? t : t.slice(Math.floor(t.length / 2) - 40, Math.floor(t.length / 2) + 40);
      textFound = body.includes(probe.trim()) || probe.split(' ').filter(w => w.length > 3).slice(1, -1).slice(0, 8).every(w => body.includes(w));
    }
    c.pages.push({ url: x.ref, status: page?.status ?? null, textFound });
    if (!page || page.status >= 400) c.errors.push(`inputs[${i}].ref: ${x.ref} is not publicly reachable (${page ? `HTTP ${page.status}` : 'no answer'})`);
    else if (textFound === false) c.flags.push(`inputs[${i}]: its text was not found on ${x.ref}`);
    if (media) {
      const file = await fetchText(x.input);
      if (!file || file.status >= 400) c.errors.push(`inputs[${i}].input: ${x.input} is not publicly reachable`);
    }
  }
  return c;
}

/** The email of the first owner of buyer b's organization. */
const OWNER_EMAIL = `(SELECT o.email FROM members m JOIN owners o ON o.id = m.owner WHERE m.org = b.owner AND m.role = 'owner' ORDER BY m.created LIMIT 1)`;

export class Buyers {
  constructor(private db: Db, private now: () => number = () => Date.now()) {}

  buyer(owner: string) { return this.db.first<Buyer>('SELECT * FROM buyers WHERE owner = ?', owner); }
  bySite(site: string) { return this.db.first<Buyer>('SELECT * FROM buyers WHERE site = ?', site); }
  /** Every buyer, with the email of its organization's first owner (for reviewers). */
  all() { return this.db.all<Buyer & { email: string | null }>(`SELECT b.*, ${OWNER_EMAIL} AS email FROM buyers b ORDER BY b.created DESC`); }

  async create(owner: string, nameInput: unknown): Promise<Buyer | { error: string }> {
    const name = typeof nameInput === 'string' ? nameInput.trim().replace(/\s+/g, ' ').slice(0, 80) : '';
    if (name.length < 2) return { error: 'name: the person or organization buying (shown to reviewers only)' };
    const found = await this.buyer(owner);
    if (found) return found;
    const site = BUYER_PREFIX + owner.replace(/[^a-z0-9]/g, '').slice(0, 12);
    await this.db.run('INSERT INTO buyers (owner, site, name, state, created) VALUES (?, ?, ?, ?, ?)', owner, site, name, 'new', this.now());
    return (await this.buyer(owner))!;
  }
  async setState(owner: string, state: BuyerState) { await this.db.run('UPDATE buyers SET state = ? WHERE owner = ?', state, owner); }

  // ---- Keys ----

  async addKey(owner: string, x: unknown, labelInput: unknown): Promise<{ kid: string } | { error: string }> {
    if (typeof x !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(x)) return { error: 'x: an Ed25519 public key (the "x" of its JWK, 43 characters)' };
    const kid = await keyId(x);
    const label = typeof labelInput === 'string' && labelInput.trim() ? labelInput.trim().slice(0, 60) : 'key';
    if ((await this.db.all('SELECT 1 FROM buyer_keys WHERE owner = ? AND revoked IS NULL', owner)).length >= 10) return { error: 'At most 10 keys: revoke one first.' };
    await this.db.run('INSERT OR IGNORE INTO buyer_keys (kid, owner, x, label, created) VALUES (?, ?, ?, ?, ?)', kid, owner, x, label, this.now());
    const row = await this.db.first<BuyerKey>('SELECT * FROM buyer_keys WHERE kid = ?', kid);
    return row?.owner === owner ? { kid } : { error: 'This key belongs to another account.' };
  }
  keys(owner: string) { return this.db.all<BuyerKey>('SELECT * FROM buyer_keys WHERE owner = ? ORDER BY created', owner); }
  key(kid: string) { return this.db.first<BuyerKey>('SELECT * FROM buyer_keys WHERE kid = ? AND revoked IS NULL', kid); }
  async revokeKey(owner: string, kid: string) { await this.db.run('UPDATE buyer_keys SET revoked = ? WHERE owner = ? AND kid = ? AND revoked IS NULL', this.now(), owner, kid); }

  // ---- Orders ----

  async seen(text: string) { return !!(await this.db.first('SELECT 1 FROM orders WHERE sha256 = ?', await sha256(text))); }

  async addOrder(o: Omit<OrderRow, 'sha256' | 'created' | 'decided' | 'note'> & { text: string }): Promise<boolean> {
    try {
      await this.db.run(`INSERT INTO orders (id, owner, kid, sha256, signature, job, bid, market, name, price, budget, deadline, inputs, state, checks, sample, created)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        o.id, o.owner, o.kid, await sha256(o.text), o.signature, o.job, o.bid, o.market, o.name, o.price, o.budget, o.deadline, o.inputs, o.state, o.checks, o.sample, this.now());
      return true;
    } catch { return false; } // the same signed order, sent twice
  }
  order(id: string) { return this.db.first<OrderRow>('SELECT * FROM orders WHERE id = ?', id); }
  orders(owner: string, limit = 100) { return this.db.all<OrderRow>('SELECT * FROM orders WHERE owner = ? ORDER BY created DESC LIMIT ?', owner, limit); }
  inState(state: OrderState, limit = 100) { return this.db.all<OrderRow & { buyer: string; email: string; buyerState: BuyerState }>(
    `SELECT r.*, b.name AS buyer, ${OWNER_EMAIL} AS email, b.state AS buyerState FROM orders r JOIN buyers b ON b.owner = r.owner
      WHERE r.state = ? ORDER BY r.created LIMIT ?`, state, limit); }
  /** Open budget across a buyer's orders in review or live, nano-dollars. */
  async openBudget(owner: string) { return (await this.db.first<{ s: number | null }>(`SELECT SUM(budget) AS s FROM orders WHERE owner = ? AND state IN ('review', 'live')`, owner))?.s ?? 0; }
  async decide(id: string, state: OrderState, fields: { bid?: string | null; note?: string | null } = {}) {
    await this.db.run('UPDATE orders SET state = ?, bid = COALESCE(?, bid), note = COALESCE(?, note), decided = ? WHERE id = ?', state, fields.bid ?? null, fields.note ?? null, this.now(), id);
  }
}
