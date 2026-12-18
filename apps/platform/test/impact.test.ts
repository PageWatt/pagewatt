import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { JobSpec } from '@pagewatt/spec';
import { Contributors, validKeys, whoOf } from '../src/impact.ts';
import { LEASE_TTL_SECONDS, Queue, type Sql } from '../src/queue.ts';
import { memoryDb } from './helpers.ts';

const example = (name: string): JobSpec =>
  JSON.parse(readFileSync(join(import.meta.dirname, '../../../packages/spec/examples', name + '.job.json'), 'utf8'));
function memorySql(): Sql {
  const db = new DatabaseSync(':memory:');
  return { exec(q, ...p) { const st = db.prepare(q); return (/^\s*SELECT/i.test(q) ? st.all(...p) : (st.run(...p), [])) as any[]; } };
}

describe('contributor impact', () => {
  it('settlements carry the contributor, capped busy time and the first visit', async () => {
    const q = new Queue(memorySql(), () => 1e9, () => 0.5, 0);
    await q.createJob({ spec: example('embed-minilm'), inputs: [{ ref: 'r', input: 'A passage of public text about lighthouses.' }] });
    const l = q.lease({ site: 's', contributor: 'k'.repeat(24), device: { backends: ['webgpu'], cap: 30, memoryGB: 8, shaderF16: true } });
    if (l.lease === null) throw new Error('no lease');
    const out = q.submit({ site: 's', lease: l.lease, contributor: 'k'.repeat(24), busySeconds: 1e6, visit: true, results: [{ id: l.tasks[0]!.id, output: [1, 0] }] });
    expect(out.settlement).toMatchObject({ mode: 'own', contributor: 'k'.repeat(24), tasks: 1, visit: true });
    expect(out.settlement!.busySeconds).toBe(LEASE_TTL_SECONDS); // never more than the lease lasted
  });

  it('sums the keys of one browser across sites, privately, with an opt-in public page', async () => {
    const db = memoryDb();
    await db.run(`INSERT INTO owners (id, email, created) VALUES ('o', 'o@example.org', 0)`);
    await db.run(`INSERT INTO sites (id, owner, domain, verify_token, verified, created) VALUES ('tales-x', 'o', 'tales.example', 't', 1, 0)`);
    const c = new Contributors(db);
    const [a, b] = ['keyOnSiteA_000000001', 'keyOnSiteB_000000002'];
    const [wa, wb] = await Promise.all([whoOf(a), whoOf(b)]);
    expect(wa).not.toContain(a); // only a hash is stored
    await c.add({ who: wa, site: 'tales-x', mode: 'own', tasks: 10, milli: 120, busyMs: 4000, visits: 1 });
    await c.add({ who: wa, site: 'tales-x', mode: 'own', tasks: 5, milli: 60, busyMs: 2000, visits: 1 });
    await c.add({ who: wb, site: 'cause-open-books', mode: 'cause', tasks: 7, milli: 90, busyMs: 3000, visits: 0 });
    await c.add({ who: wb, site: 'platform', mode: 'platform', tasks: 1, milli: 10, busyMs: 500, visits: 0 });
    await c.add({ who: wb, site: 'platform', mode: 'own', tasks: 2, milli: 20, busyMs: 800, visits: 0 }); // the overnight app works as the platform site
    await c.add({ who: await whoOf('someoneElse_00000003'), site: 'tales-x', mode: 'own', tasks: 99, milli: 999, busyMs: 1, visits: 1 });

    const t = await c.impact([wa, wb]);
    expect(t).toMatchObject({ tasks: 25, credits: 300, busySeconds: 10, visits: 2, days: 1 });
    expect(t.sites).toEqual([{ site: 'tales-x', domain: 'tales.example', tasks: 15 }]);
    expect(t.causes).toEqual([expect.objectContaining({ name: 'Open books index', tasks: 7 })]);
    expect(t.byMode.platform).toEqual({ tasks: 1, credits: 10 });

    expect(await c.profileOf([wa])).toBeNull();
    const id = await c.share([wa, wb]);
    expect((await c.impact(await c.publicWhos(id))).tasks).toBe(25);
    expect(await c.share([wb])).toBe(id); // same page, not a new one
    await c.unshare([wb]);
    expect(await c.publicWhos(id)).toEqual([]);
  });

  it('accepts only well-formed keys', () => {
    expect(validKeys(['short'])).toBeNull();
    expect(validKeys('x')).toBeNull();
    expect(validKeys(Array(21).fill('a'.repeat(20)))).toBeNull();
    expect(validKeys(['a'.repeat(20), 'a'.repeat(20)])).toEqual(['a'.repeat(20)]);
  });
});

describe('forgetting a contributor key', () => {
  it('removes the stats and public page of that key only', async () => {
    const db = memoryDb();
    const c = new Contributors(db);
    const [wa, wb] = await Promise.all([whoOf('forgetMeKey_0000001'), whoOf('keepMeKey_000000002')]);
    await c.add({ who: wa, site: 'platform', mode: 'own', tasks: 3, milli: 30, busyMs: 900, visits: 0 });
    await c.add({ who: wb, site: 'platform', mode: 'own', tasks: 4, milli: 40, busyMs: 900, visits: 0 });
    await c.share([wa]);
    await c.forget([wa]);
    expect((await c.impact([wa])).tasks).toBe(0);
    expect(await c.profileOf([wa])).toBeNull();
    expect((await c.impact([wb])).tasks).toBe(4);
  });
});
