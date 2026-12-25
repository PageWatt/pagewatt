import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

const good = 'self.onmessage = () => {};';
const sha = createHash('sha256').update(good).digest('hex');

async function load(body: string) {
  vi.resetModules();
  (globalThis as any).__WORKER_SHA256__ = sha;
  const made: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body)));
  vi.stubGlobal('Worker', class { constructor(url: string) { made.push(url); } });
  const m = await import('../src/worker-remote.ts');
  m.setWorkerUrl('https://cdn.example/runner.js');
  return { m, made };
}

describe('worker.js from the CDN', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('starts the worker when the file matches the pinned hash', async () => {
    const { m, made } = await load(good);
    await m.makeWorker();
    expect(made).toHaveLength(1);
    expect(made[0]).toMatch(/^blob:/);
    expect((fetch as any).mock.calls[0][0]).toBe(`https://cdn.example/worker-${sha.slice(0, 16)}.js`);
  });
  it('refuses a changed file', async () => {
    const { m, made } = await load(good + '//x');
    await expect(m.makeWorker()).rejects.toThrow('does not match');
    expect(made).toHaveLength(0);
  });
});
