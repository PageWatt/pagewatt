import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { keyId, newBuyerKey, type BuyOrder, type JobSpec } from '@pagewatt/spec';
import { Buyers, checkOrder, isBuyerSite, type FetchPage } from '../src/buyers.ts';
import { Owners } from '../src/owners.ts';
import { memoryDb } from './helpers.ts';

const embed = JSON.parse(readFileSync(join(import.meta.dirname, '../../../packages/spec/examples/embed-minilm.job.json'), 'utf8')) as JobSpec;
const page = 'It was the best of times, it was the worst of times, it was the age of wisdom, it was the age of foolishness.';
const web: FetchPage = async url => url.includes('private') ? { status: 403, text: '' } : { status: 200, text: `<html><body><p>${page.replace(/'/g, '&#39;')}</p></body></html>` };

function order(over: Partial<BuyOrder> = {}, job: Partial<JobSpec> = {}): BuyOrder {
  return {
    v: 1, kid: 'k', created: new Date(1_800_000_000_000).toISOString(),
    job: { ...embed, name: 'two-cities', source: { type: 'urls', urls: ['https://www.gutenberg.org/'] }, ...job },
    inputs: [{ ref: 'https://www.gutenberg.org/ebooks/98#1', input: page }, { ref: 'https://www.gutenberg.org/ebooks/98#2', input: page }],
    bid: { usdPerHour: 0.1, budgetUsd: 5 }, ...over
  };
}

describe('buyer orders: automated checks', () => {
  const now = 1_800_000_000_000;
  it('passes a clean order on public pages, with its price per reference hour', async () => {
    const c = await checkOrder(order(), 'new', now, web);
    expect(c.errors).toEqual([]);
    expect(c.flags).toEqual([]);
    expect(c.price).toBe(100_000);
    expect(c.pages.every(p => p.status === 200 && p.textFound)).toBe(true);
  });
  it('refuses old orders, private pages, uploads, non-https refs and budgets over the limit', async () => {
    expect((await checkOrder(order(), 'new', now + 25 * 3600e3, web)).errors.join()).toMatch(/24 hours/);
    expect((await checkOrder(order({ inputs: [{ ref: 'https://intranet.example.com/private', input: page }] }), 'new', now, web)).errors.join()).toMatch(/not publicly reachable/);
    expect((await checkOrder(order({}, { source: { type: 'upload', object: 'x' } }), 'new', now, web)).errors.join()).toMatch(/source/);
    expect((await checkOrder(order({ inputs: [{ ref: 'http://localhost/x', input: page }] }), 'new', now, web)).errors.join()).toMatch(/inputs\[0\]/);
    expect((await checkOrder(order({ bid: { usdPerHour: 0.1, budgetUsd: 500 } }), 'new', now, web)).errors.join()).toMatch(/at most \$100/);
    expect((await checkOrder(order({ bid: { usdPerHour: 0.1, budgetUsd: 500 } }), 'trusted', now, web)).errors).toEqual([]);
  });
  it('takes fragmented orders (pseudonymized fragments, opaque refs) and never private-fleet ones', async () => {
    const frag = { privacy: 'fragmented', visibility: 'pseudonymized', source: { type: 'upload', object: 'fragments' }, fragment: { format: 'pagewatt/pseudo@1', max_chars: 300 } } as Partial<JobSpec>;
    const inputs = [{ ref: 'a1b2c3', input: '[NAME_1] wrote to [ORG_1] about invoice [NUM_1].' }];
    const ok = await checkOrder(order({ inputs }, frag), 'new', now, web);
    expect(ok.errors).toEqual([]);
    expect(ok.pages).toEqual([]);
    expect((await checkOrder(order({ inputs: [{ ref: 'a1', input: 'Write to jane@example.org' }] }, frag), 'new', now, web)).errors.join()).toMatch(/email/);
    expect((await checkOrder(order({ inputs: [{ ref: 'https://x.example/page', input: '[NAME_1]' }] }, frag), 'new', now, web)).errors.join()).toMatch(/opaque/);
    const fleet = { privacy: 'private-fleet', visibility: 'org-private', modes: ['own'], source: { type: 'upload', object: 'x' }, fleet: { data: 'e2e' } } as Partial<JobSpec>;
    expect((await checkOrder(order({ inputs: [{ ref: 'a1', input: 'pwenc:v1:1:QUJD' }] }, fleet), 'new', now, web)).errors.join()).toMatch(/privacy|modes/);
  });
  it('flags personal data and text that is not on its page, for a person to review', async () => {
    const c = await checkOrder(order({ inputs: [{ ref: 'https://www.gutenberg.org/ebooks/98', input: 'Write to someone@example.org about the age of wisdom and foolishness here.' }] }), 'trusted', now, web);
    expect(c.errors).toEqual([]);
    expect(c.flags.join()).toMatch(/personal data/);
    expect(c.flags.join()).toMatch(/not found/);
  });
});

describe('buyer accounts', () => {
  it('makes a buyer queue that can never be a website, keys by id, and refuses a replayed order', async () => {
    const db = memoryDb();
    const owner = await new Owners(db).ownerFor('buyer@example.org');
    const b = new Buyers(db);
    const buyer = await b.create(owner.id, 'Example Lab');
    expect('site' in buyer && isBuyerSite(buyer.site)).toBe(true);
    const { publicJwk } = await newBuyerKey();
    const added = await b.addKey(owner.id, publicJwk.x, 'laptop');
    expect(added).toEqual({ kid: await keyId(publicJwk.x!) });
    const other = await new Owners(db).ownerFor('other@example.org');
    expect(await b.addKey(other.id, publicJwk.x, 'stolen')).toHaveProperty('error');
    const row = { id: 'o1', owner: owner.id, kid: 'k', signature: 's', text: '{"a":1}', job: 'j', bid: null, market: 'm', name: 'n', price: 1, budget: 5e9, deadline: null, inputs: 1, state: 'review' as const, checks: '{}', sample: '[]' };
    expect(await b.addOrder(row)).toBe(true);
    expect(await b.addOrder({ ...row, id: 'o2' })).toBe(false); // same signed text
    expect(await b.openBudget(owner.id)).toBe(5e9);
    await b.decide('o1', 'rejected', { note: 'not public' });
    expect(await b.openBudget(owner.id)).toBe(0);
    expect((await b.inState('review')).length).toBe(0);
  });
});
