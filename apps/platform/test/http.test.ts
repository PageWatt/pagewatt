import { describe, expect, it } from 'vitest';
import { body, tooDeep, tooMany, type Env } from '../src/http.ts';

describe('request checks', () => {
  it('refuse JSON nested far beyond any real request, and count brackets in text as text', async () => {
    expect(tooDeep('['.repeat(65))).toBe(true);
    expect(tooDeep(JSON.stringify({ a: [{ b: [1, 2] }], text: '[{'.repeat(500) + '\\"' }))).toBe(false);
    const req = (text: string) => new Request('https://api.example/', { method: 'POST', body: text });
    expect(await body(req('['.repeat(20_000) + ']'.repeat(20_000)))).toBeNull();
    expect(await body(req('{"a":[1]}'))).toEqual({ a: [1] });
  });

  it('limit requests per address, and only when the binding exists', async () => {
    const seen: string[] = [];
    const env = { RATE: { limit: async ({ key }: { key: string }) => { seen.push(key); return { success: seen.length < 2 }; } } } as unknown as Env;
    const req = new Request('https://api.example/', { headers: { 'cf-connecting-ip': '203.0.113.9' } });
    expect(await tooMany(req, env)).toBeNull();
    expect((await tooMany(req, env))!.status).toBe(429);
    expect(seen).toEqual(['203.0.113.9', '203.0.113.9']);
    expect(await tooMany(req, {} as Env)).toBeNull();
  });
});
