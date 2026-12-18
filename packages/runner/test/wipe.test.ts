import { describe, expect, it } from 'vitest';
import { isOurs, wipe } from '../src/wipe.ts';

class FakeStorage {
  m = new Map<string, string>();
  constructor(init: Record<string, string>) { for (const [k, v] of Object.entries(init)) this.m.set(k, v); }
  get length() { return this.m.size; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
  removeItem(k: string) { this.m.delete(k); }
}

describe('wipe', () => {
  it('removes only PageWatt keys, caches, databases and the cookie', async () => {
    const local = new FakeStorage({ 'pagewatt:key': 'abc', 'pagewatt:consent': 'yes:own', 'pagewatt:impact-keys': '[]', theme: 'dark', 'cart': '1', 'mypagewatt': 'x' });
    const session = new FakeStorage({ 'pagewatt-x': '1', login: 'y' });
    const doc = { cookie: 'session=abc; pagewatt_lend=1' };
    const cacheNames = new Set(['pagewatt-files', 'transformers-cache', 'site-assets']);
    const dbs = new Set(['pagewatt-fleet', 'host-db']);
    let usage = 500e6;
    const r = await wipe({
      local, session, doc, secure: true,
      caches: { keys: async () => [...cacheNames], delete: async n => { usage -= 300e6; return cacheNames.delete(n); } },
      idb: { databases: async () => [...dbs].map(name => ({ name })), deleteDatabase: n => { dbs.delete(n); return {}; } },
      estimate: async () => ({ usage })
    });
    expect([...local.m.keys()]).toEqual(['theme', 'cart', 'mypagewatt']);
    expect([...session.m.keys()]).toEqual(['login']);
    expect([...cacheNames]).toEqual(['transformers-cache', 'site-assets']);
    expect([...dbs]).toEqual(['host-db']);
    expect(doc.cookie).toMatch(/^pagewatt_lend=; Max-Age=0; Path=\/; SameSite=Lax; Secure$/);
    expect(r.freedBytes).toBe(300e6);
    expect(r.removed).toHaveLength(7);
  });
  it('leaves the cookie alone when absent and works without storage APIs', async () => {
    const doc = { cookie: 'pagewatt_lendx=1' };
    const r = await wipe({ doc });
    expect(doc.cookie).toBe('pagewatt_lendx=1');
    expect(r).toEqual({ removed: [], freedBytes: null });
  });
  it('names', () => {
    for (const n of ['pagewatt:key', 'pagewatt-files', 'pagewatt_lend']) expect(isOurs(n)).toBe(true);
    for (const n of ['pagewatt', 'transformers-cache', 'xpagewatt:']) expect(isOurs(n)).toBe(false);
  });
});
