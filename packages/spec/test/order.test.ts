import { describe, expect, it } from 'vitest';
import { keyId, newBuyerKey, orderProblems, personalData, signOrder, verifyOrder, type BuyOrder } from '../src/index.ts';

describe('buyer orders', () => {
  it('verify with the buyer key, and fail when changed by one byte or checked with another key', async () => {
    const { privateJwk, publicJwk } = await newBuyerKey();
    const order = { v: 1, kid: await keyId(publicJwk.x!), created: new Date().toISOString(), job: {}, inputs: [{ ref: 'https://a.org/p', input: 'text' }], bid: { usdPerHour: 0.1, budgetUsd: 5 } } as unknown as BuyOrder;
    const signed = await signOrder(order, privateJwk);
    expect(await verifyOrder(signed, publicJwk.x!)).toBe(true);
    expect(await verifyOrder({ ...signed, order: signed.order.replace('5}', '6}') }, publicJwk.x!)).toBe(false);
    expect(await verifyOrder(signed, (await newBuyerKey()).publicJwk.x!)).toBe(false);
    expect(await verifyOrder({ ...signed, signature: 'nonsense' }, publicJwk.x!)).toBe(false);
    expect(orderProblems(JSON.parse(signed.order))).toEqual([]);
    expect(orderProblems({ v: 1, inputs: [{ ref: 1 }] }).length).toBeGreaterThan(3);
  });

  it('flags personal data patterns, not ordinary numbers', () => {
    const found = personalData([
      { input: 'Write to jane.doe@example.org or call +33 6 12 34 56 78.' },
      { input: 'Card 4111 1111 1111 1111, IBAN FR14 2004 1010 0505 0001 3M02 606.' },
      { input: 'In 1984 the population was 1 234 567 and the ISBN 978-0-14-044913-6 was printed.' },
      { input: 'https://example.org/audio/talk.mp3' }
    ]);
    expect(found.map(f => `${f.kind}@${f.input}`).sort()).toEqual(['card@1', 'email@0', 'iban@1', 'phone@0']);
    expect(found[0]!.sample).not.toContain('jane.doe@example.org'); // masked
  });
});
