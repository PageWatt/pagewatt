import { describe, expect, it } from 'vitest';
import { networkImpact } from '../src/network.ts';
import { memoryD1, sqlite } from './helpers.ts';

describe('network impact', () => {
  it('counts each piece of work once, by purpose, and lists only counts', async () => {
    const raw = sqlite();
    const day = '2026-12-18';
    const ins = raw.prepare('INSERT INTO capacity (site, day, kind, milli, tasks) VALUES (?, ?, ?, ?, ?)');
    ins.run('a', day, 'own', 3_600_000, 10);
    ins.run('b', day, 'earned', 7_200_000, 5); ins.run('c', day, 'bought', 7_200_000, 5); // one exchange, two sides
    ins.run('a', day, 'donated', 3_600_000, 7);
    raw.prepare('INSERT INTO contributions (who, day, site, mode, tasks) VALUES (?, ?, ?, ?, ?)').run('k1', day, 'a', 'own', 3);
    const env = { DB: memoryD1(raw), SITES: { idFromName: (n: string) => n, get: () => ({ jobs: async () => [{ id: 'j', name: 'Books', state: 'active', tasks: 100, done: 40, verified: 4 }] }) } } as any;
    const n = await networkImpact(env, Date.parse('2026-12-18T12:00:00Z'));
    expect(n.total.tasks).toBe(22);
    expect(n.total.referenceHours).toBe(4);
    expect(n.total.byPurpose.cause).toEqual({ tasks: 7, referenceHours: 1 });
    expect(n.days.at(-1)).toMatchObject({ day, own: 10, exchange: 5, cause: 7 });
    expect(n.contributors.last30Days).toBe(1);
    expect(n.causes[0]).toMatchObject({ site: 'cause-open-books', tasks: 100, done: 40, license: 'CC0' });
    expect(JSON.stringify(n)).not.toMatch(/"site":"[abc]"|k1/);
  });
});
