import { describe, expect, it } from 'vitest';
import { networkImpact } from '../src/network.ts';
import { memoryD1, sqlite } from './helpers.ts';

describe('network impact', () => {
  it('counts each piece of work once, by purpose, and lists only counts', async () => {
    const raw = sqlite();
    const day = '2026-12-28';
    const ins = raw.prepare('INSERT INTO capacity (site, day, kind, milli, tasks) VALUES (?, ?, ?, ?, ?)');
    ins.run('a', day, 'own', 3_600_000, 10);
    ins.run('b', day, 'earned', 7_200_000, 5); ins.run('c', day, 'bought', 7_200_000, 5); // one exchange, two sides
    ins.run('a', day, 'donated', 3_600_000, 7);
    raw.prepare('INSERT INTO contributions (who, day, site, mode, tasks) VALUES (?, ?, ?, ?, ?)').run('k1', day, 'a', 'own', 3);
    const env = { DB: memoryD1(raw), SITES: { idFromName: (n: string) => n, get: () => ({ jobs: async () => [{ id: 'j', name: 'Books', state: 'active', tasks: 100, done: 40, verified: 4 }], documents: async () => [{ url: 'https://www.gutenberg.org/ebooks/11', title: 'Alice', total: 100, done: 40 }], samples: async () => [] }) } } as any;
    const n = await networkImpact(env, Date.parse('2026-12-28T12:00:00Z'));
    expect(n.total.tasks).toBe(15); // donated (cause) work is left out
    expect(n.total.referenceHours).toBe(3);
    expect(n.total.byPurpose.cause).toBeUndefined();
    expect(n.days.at(-1)).toMatchObject({ day, own: 10, exchange: 5 });
    expect(n.contributors.last30Days).toBe(1);
    expect(JSON.stringify(n)).not.toMatch(/"site":"[abc]"|k1/);
    expect(n.devices).toBeNull(); // nothing counted by device yet
    raw.prepare('INSERT INTO device_work (day, class, tasks, milli, busy_ms) VALUES (?, ?, ?, ?, ?)').run(day, 'computer', 12, 120_000, 100_000);
    raw.prepare('INSERT INTO device_work (day, class, tasks, milli, busy_ms) VALUES (?, ?, ?, ?, ?)').run(day, 'mobile', 3, 1_000, 5_000);
    expect((await networkImpact(env, Date.parse('2026-12-28T12:00:00Z'))).devices).toEqual({ since: day, computers: 12, mobile: 3, speed: { computers: 1.2, mobile: null } });
  });
});
