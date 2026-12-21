import { describe, expect, it } from 'vitest';
import { projectStats } from '../src/project-stats.ts';
import { memoryDb } from './helpers.ts';

const HOUR = 3600_000, T = Date.UTC(2027, 0, 4);
const answers = (stars: number): Array<[string, unknown]> => [
  ['api.npmjs.org', { downloads: 858 }], ['registry.npmjs.org', { version: '0.1.4' }],
  ['pypistats.org', { data: { last_month: 364 } }], ['pypi.org', { info: { version: '0.2.2' } }],
  ['/releases', [{ assets: [{ name: 'pagewatt-worker.exe', download_count: 2 }, { name: 'pagewatt-worker', download_count: 1 }, { name: 'SHA256SUMS.txt', download_count: 9 }] }]],
  ['api.github.com', { stargazers_count: stars, forks_count: 1 }], ['microsoftedge', { activeInstallCount: 4 }]
];

describe('project numbers', () => {
  it('asks each source once an hour and keeps the last numbers of one that fails', async () => {
    const db = memoryDb(); let calls = 0, stars = 5, down = '';
    const fetcher = (async (u: string) => {
      calls++;
      if (down && u.includes(down)) return new Response('busy', { status: 403 });
      return Response.json(answers(stars).find(([k]) => u.includes(k))![1]);
    }) as unknown as typeof fetch;
    const first = await projectStats(db, T, fetcher);
    expect(first).toEqual({ at: T, npm: { version: '0.1.4', downloads30Days: 858 }, pypi: { version: '0.2.2', downloads30Days: 364 }, github: { stars: 5, forks: 1, workerDownloads: 3 }, edge: { users: 4 } });
    const n = calls;
    expect(await projectStats(db, T + HOUR - 1, fetcher)).toEqual(first);
    expect(calls).toBe(n);
    stars = 9; down = 'pypistats';
    expect(await projectStats(db, T + HOUR, fetcher)).toMatchObject({ github: { stars: 9 }, pypi: { downloads30Days: 364 } });
  });
});
