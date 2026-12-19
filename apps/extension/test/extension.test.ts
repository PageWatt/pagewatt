import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SharedFiles, type Env } from '../src/files.ts';
import { choiceOf, readSettings } from '../src/settings.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const url = (file: string) => `https://huggingface.co/org/model/resolve/${'a'.repeat(40)}/${file}`;

function setup(content: Record<string, string>) {
  const cache = new Map<string, ArrayBuffer>(), store: Record<string, unknown> = { settings: {} }, fetched: string[] = [];
  let t = 0;
  const env: Env = {
    cache: {
      match: async k => { const b = cache.get(String(k)); return b && new Response(b); },
      put: async (k, r) => { cache.set(String(k), await r.arrayBuffer()); },
      delete: async k => cache.delete(String(k))
    },
    store: { get: async () => ({ ...store }), set: async v => { Object.assign(store, v); }, remove: async k => { delete store[k]; } },
    fetch: async u => { fetched.push(u); const c = content[u]; return c === undefined ? new Response('', { status: 404 }) : new Response(c); },
    now: () => ++t
  };
  return { files: new SharedFiles(env), cache, store, fetched };
}
const text = (b: ArrayBuffer | null) => b && new TextDecoder().decode(b);

describe('shared model files', () => {
  it('downloads a file once, whatever site asks', async () => {
    const s = setup({ [url('onnx/model.onnx')]: 'weights' });
    let n = 0;
    expect(text(await s.files.get(url('onnx/model.onnx'), sha('weights'), 100, b => { n += b; }))).toBe('weights');
    expect(text(await s.files.get(url('onnx/model.onnx'), sha('weights'), 100))).toBe('weights');
    expect(s.fetched).toHaveLength(1);
    expect(n).toBe(7);
    expect(await s.files.list()).toMatchObject([{ model: 'org/model', path: 'onnx/model.onnx', bytes: 7, used: 2 }]);
  });
  it('refuses and does not keep content that does not match its hash', async () => {
    const s = setup({ [url('a')]: 'tampered' });
    expect(await s.files.get(url('a'), sha('real'), 100)).toBeNull();
    expect(s.cache.size).toBe(0);
    expect(await s.files.list()).toEqual([]);
  });
  it('fetches only model files at an exact commit', async () => {
    const s = setup({});
    for (const u of ['https://evil.example/x', 'http://huggingface.co/org/model/resolve/' + 'a'.repeat(40) + '/x', 'https://huggingface.co/org/model/resolve/main/x',
      url('../x'), url('a/../../x'), url('x?y=1'), url('%2e%2e/x'), 'https://huggingface.co.evil.example/org/model/resolve/' + 'a'.repeat(40) + '/x', undefined, 5])
      expect(await s.files.get(u, sha('x'), 100)).toBeNull();
    expect(await s.files.get(url('x'), 'nothash', 100)).toBeNull();
    expect(s.fetched).toEqual([]);
  });
  it('stays within the limit, dropping the least recently used files', async () => {
    const s = setup({ [url('a')]: 'aaaa', [url('b')]: 'bbbb', [url('c')]: 'cccc', [url('big')]: 'x'.repeat(50) });
    await s.files.get(url('a'), sha('aaaa'), 10);
    await s.files.get(url('b'), sha('bbbb'), 10);
    await s.files.get(url('a'), sha('aaaa'), 10); // used again
    await s.files.get(url('c'), sha('cccc'), 10);
    expect((await s.files.list()).map(f => f.path).sort()).toEqual(['a', 'c']);
    expect(await s.files.get(url('big'), sha('x'.repeat(50)), 10)).toBeNull();
    expect((await s.files.list()).map(f => f.path).sort()).toEqual(['a', 'c']);
    await s.files.makeRoom(0);
    expect(s.cache.size).toBe(0);
    expect(s.store).toEqual({ settings: {} });
  });
});

describe('the choice', () => {
  it('is "ask" until the person chooses, and for anything unexpected', () => {
    for (const v of [undefined, null, {}, { mode: 'yes' }, { mode: true }, 'all']) expect(choiceOf(readSettings(v))).toEqual({ mode: 'ask', scope: [], cap: 0 });
  });
  it('gives a site only the kinds of work that were chosen', () => {
    expect(choiceOf(readSettings({ mode: 'all', exchange: false, market: false, cap: 20 }))).toEqual({ mode: 'all', scope: ['own', 'platform'], cap: 20 });
    expect(choiceOf(readSettings({ mode: 'all', cap: 900 }))).toEqual({ mode: 'all', scope: ['own', 'platform', 'exchange', 'market'], cap: 30 });
    expect(choiceOf(readSettings({ mode: 'never' })).scope).toEqual([]);
  });
});
