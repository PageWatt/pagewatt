import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyOrder, keyId } from '@pagewatt/spec';
import { Client, Key, Order, fromOpenAIBatch, toOpenAIBatch } from '../src/index.ts';

afterEach(() => vi.unstubAllGlobals());

function stubFetch(answer: (url: string, body: any) => unknown) {
  const sent: Array<{ url: string; body: any }> = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    sent.push({ url, body });
    return new Response(JSON.stringify(answer(url, body)), { status: 200 });
  });
  return sent;
}

describe('JS SDK', () => {
  it('signs orders the platform accepts, with the right kid', async () => {
    const key = await Key.create();
    const sent = stubFetch(() => ({ id: 'o1', state: 'review' }));
    const o = await new Client(key, 'https://api.test').order({ name: 't' }, { sitemap: 'https://news.example.com/sitemap.xml', usdPerHour: 0.1, budgetUsd: 5 });
    expect(o.id).toBe('o1');
    const { order, signature } = sent[0]!.body;
    expect(await verifyOrder({ order, signature }, key.privateJwk.x)).toBe(true);
    const parsed = JSON.parse(order);
    expect(parsed.kid).toBe(await keyId(key.privateJwk.x));
    expect(parsed.from).toEqual({ type: 'sitemap', url: 'https://news.example.com/sitemap.xml' });
    expect(parsed.inputs).toEqual([]);
    expect((await Key.fromJwk(key.privateJwk)).publicJwk).toEqual(key.publicJwk);
    // The key file the dashboard downloads wraps the JWK.
    expect((await Key.fromJwk({ kid: await key.kid(), label: 'key', privateJwk: key.privateJwk } as { privateJwk: typeof key.privateJwk })).publicJwk).toEqual(key.publicJwk);
  });

  it('refuses unclear orders and slices big batches', async () => {
    const c = new Client(await Key.create(), 'https://api.test');
    await expect(c.order({}, { budgetUsd: 1, usdPerHour: 0.1 })).rejects.toThrow(/inputs/);
    await expect(c.order({}, { urls: ['https://a.example/x'], budgetUsd: 1 })).rejects.toThrow(/price/);
    let n = 0;
    const sent = stubFetch(() => ({ id: `o${++n}`, state: 'review' }));
    const inputs = Array.from({ length: 250 }, (_, i) => ({ ref: `https://a.example/${i}`, input: `t${i}` }));
    const orders = await c.batch({}, { inputs, chunk: 100, usdPerHour: 0.1, budgetUsd: 10 });
    expect(orders.map(o => o.id)).toEqual(['o1', 'o2', 'o3']);
    expect(sent.map(s => JSON.parse(s.body.order).bid.budgetUsd)).toEqual([4, 4, 2]);
  });

  it('pages through results until the work is finished', async () => {
    const pages = [
      { results: Array.from({ length: 1000 }, (_, i) => ({ seq: i })), next: 999, finished: false },
      { results: [{ seq: 1000 }], next: 1000, finished: true }];
    stubFetch(() => pages.shift());
    const got = [];
    for await (const r of new Order(new Client(await Key.create(), 'https://api.test'), 'o').results({ wait: true, pollMs: 0 })) got.push(r);
    expect(got).toHaveLength(1001);
  });
});

describe('OpenAI batch files', () => {
  const lines = [
    { custom_id: 'https://news.example.com/a', url: '/v1/embeddings', body: { model: 'text-embedding-3-small', input: ['one', 'two'] } },
    { custom_id: 'q1', url: '/v1/chat/completions', body: { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'Summarize.' }], metadata: { pagewatt_ref: 'https://news.example.com/b' } } }
  ];

  it('become PageWatt inputs and come back as batch output lines', () => {
    const jsonl = lines.map(l => JSON.stringify(l)).join('\n');
    const inputs = fromOpenAIBatch(jsonl);
    expect(inputs.map(i => i.input)).toEqual(['one', 'two', 'Summarize.']);
    expect(inputs.every(i => i.ref.startsWith('https://news.example.com/'))).toBe(true);
    const results = inputs.map((x, seq) => ({ seq, ref: x.ref, verified: true, output: seq < 2 ? [[seq, 0.5]] : 'A summary.' }));
    const out = toOpenAIBatch(jsonl, results).trim().split('\n').map(l => JSON.parse(l));
    expect(out[0].response.body.data.map((d: any) => d.embedding)).toEqual([[0, 0.5], [1, 0.5]]);
    expect(out[1].response.body.choices[0].message.content).toBe('A summary.');
    expect(JSON.parse(toOpenAIBatch(jsonl, results.slice(0, 1)).split('\n')[0]!).error.code).toBe('not_finished');
  });

  it('needs a public page for every line', () => {
    expect(() => fromOpenAIBatch([{ custom_id: 'x', url: '/v1/embeddings', body: { input: 'a' } }])).toThrow(/public page/);
    expect(() => fromOpenAIBatch([{ custom_id: 'https://a.example/', url: '/v1/images/generations', body: {} }])).toThrow(/not supported/);
  });
});
