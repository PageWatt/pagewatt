import { describe, expect, it } from 'vitest';
import { sendNews } from '../src/news.ts';
import { memoryDb } from './helpers.ts';

const HOUR = 3600_000, T = Date.UTC(2027, 0, 4);
function world() {
  const db = memoryDb(), mails: Array<{ subject: string; text: string }> = [];
  let up = true;
  return {
    mails, down: (d: boolean) => { up = !d; },
    run: (at: number) => sendNews(db, at, { users: ['me'], orgs: ['my-org'] }, async (subject, text) => { if (up) mails.push({ subject, text }); return up; }),
    user: (id: string, at: number) => db.run('INSERT INTO owners (id, email, created) VALUES (?, ?, ?)', id, `${id}@example.org`, at),
    site: (domain: string, org: string, at: number) => db.run('INSERT INTO sites (id, owner, org, domain, verify_token, created) VALUES (?, ?, ?, ?, ?, ?)', domain, org, org, domain, 't', at),
    order: (owner: string, name: string, at: number) => db.run(
      `INSERT INTO orders (id, owner, kid, sha256, signature, job, market, name, price, budget, inputs, state, checks, sample, created) VALUES (?, ?, 'k', ?, 's', 'j', 'm', ?, 1, 1, 1, 'open', '[]', '[]', ?)`,
      crypto.randomUUID(), owner, crypto.randomUUID(), name, at)
  };
}

describe('news for the operator', () => {
  it('reports new accounts, websites and first orders once, without the operator\'s own or any email address', async () => {
    const w = world();
    await w.user('early', T - HOUR);
    expect(await w.run(T)).toEqual({ sent: false, failed: false }); // the first run reports nothing older
    await w.user('ada', T + 1); await w.user('me', T + 1);
    await w.site('ada.example', 'ada', T + 2); await w.site('mine.example', 'my-org', T + 2);
    await w.order('ada', 'Poem search', T + 3); await w.order('ada', 'Second', T + 4); await w.order('my-org', 'Own', T + 3);
    expect(await w.run(T + HOUR)).toMatchObject({ sent: true });
    expect(w.mails[0]!.subject).toBe('PageWatt: 1 new account, 1 new website, 1 first order');
    expect(w.mails[0]!.text).toContain('- ada.example'); expect(w.mails[0]!.text).toContain('- Poem search');
    expect(w.mails[0]!.text).not.toMatch(/mine|Second|Own|@/);
    await w.order('ada', 'Third', T + HOUR + 1);
    expect(await w.run(T + 2 * HOUR)).toMatchObject({ sent: false });
    expect(w.mails).toHaveLength(1);
  });

  it('tries again when the email could not be sent', async () => {
    const w = world(); await w.run(T); await w.user('ada', T + 1);
    w.down(true); expect(await w.run(T + HOUR)).toMatchObject({ failed: true });
    w.down(false); expect(await w.run(T + 2 * HOUR)).toMatchObject({ sent: true });
    expect(w.mails[0]!.subject).toBe('PageWatt: 1 new account');
  });
});
