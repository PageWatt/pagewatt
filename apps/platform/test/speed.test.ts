import { describe, expect, it } from 'vitest';
import { DAILY_MAX, speedRoute, speedSummary } from '../src/speed.ts';
import { d1 } from '../src/db.ts';
import { memoryD1, sqlite } from './helpers.ts';

const post = (b: unknown) => new Request('https://api.pagewatt.com/v1/speed', { method: 'POST', body: JSON.stringify(b), headers: { 'content-type': 'application/json' } });
const ok = { class: 'phone', os: 'Android', browser: 'Chrome', gpu: 'qualcomm adreno-6xx', f16: true, speed: 0.4, sustained: 0.3, seconds: 120 };

describe('speed test results', () => {
  it('stores valid results and reports medians per class and GPU', async () => {
    const db = d1(memoryD1(sqlite()));
    expect((await speedRoute(post(ok), db)).status).toBe(201);
    expect((await speedRoute(post({ ...ok, speed: 0.6, sustained: 0.5 }), db)).status).toBe(201);
    expect((await speedRoute(post({ ...ok, class: 'computer', gpu: 'intel xe', speed: 1, sustained: 0.95 }), db)).status).toBe(201);
    const s = await speedSummary(db) as any;
    expect(s.results).toBe(3);
    expect(s.classes.find((c: any) => c.class === 'phone')).toEqual({ class: 'phone', results: 2, speed: 0.5, sustained: 0.4 });
    expect(s.gpus[0]).toMatchObject({ gpu: 'qualcomm adreno-6xx', class: 'phone', results: 2 });
    expect(s.latest).toHaveLength(3);
    expect((await speedRoute(new Request('https://api.pagewatt.com/v1/speed'), db)).status).toBe(405); // no public list
  });
  it('refuses bad values and strips odd characters', async () => {
    const db = d1(memoryD1(sqlite()));
    for (const bad of [{ ...ok, class: 'watch' }, { ...ok, speed: -1 }, { ...ok, speed: 1e9 }, { ...ok, seconds: 2 }, { ...ok, sustained: 'fast' }])
      expect((await speedRoute(post(bad), db)).status).toBe(400);
    await speedRoute(post({ ...ok, gpu: '<script>alert(1)</script>' }), db);
    const s = await speedSummary(db) as any;
    expect(s.gpus[0].gpu).not.toMatch(/[<>]/);
  });
  it('stops storing past the daily limit', async () => {
    const raw = sqlite(), db = d1(memoryD1(raw));
    const ins = raw.prepare('INSERT INTO speed_results (id, created, class, os, browser, gpu, f16, speed, sustained, seconds) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (let i = 0; i < DAILY_MAX; i++) ins.run(String(i), Date.now(), 'phone', 'a', 'b', 'c', 1, 1, 1, 60);
    expect((await speedRoute(post(ok), db)).status).toBe(429);
  });
});
