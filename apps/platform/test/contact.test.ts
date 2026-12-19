import { describe, expect, it } from 'vitest';
import { contactAdmin, contactRoute, DAILY_PER_EMAIL, KEEP_DAYS, openMessages, purgeMessages } from '../src/contact.ts';
import { memoryDb, sqlite } from './helpers.ts';

const good = { topic: 'privacy', email: 'Reader@Example.org', message: 'Please tell me which data is stored under my key.' };
const send = (db: any, b: object, now = Date.now()) => contactRoute(new Request('https://x.test/', { method: 'POST', body: JSON.stringify(b) }), db, now);
const post = new Request('https://x.test/', { method: 'POST' });

describe('private requests', () => {
  it('stores a valid message, ignores robots and limits each address', async () => {
    const db = memoryDb(sqlite());
    expect((await send(db, { ...good, website: 'http://spam.example' })).status).toBe(201);
    expect(await openMessages(db)).toBe(0); // the hidden field was filled
    for (const bad of [{ ...good, topic: 'sales' }, { ...good, email: 'nobody' }, { ...good, message: 'short' }, { ...good, message: 'see '.repeat(5) + 'https://a.example '.repeat(6) }])
      expect((await send(db, bad)).status).toBe(400);
    for (let i = 0; i < DAILY_PER_EMAIL; i++) expect((await send(db, good)).status).toBe(201);
    expect((await send(db, good)).status).toBe(429);
    expect((await send(db, { ...good, email: 'other@example.org' })).status).toBe(201);
    expect((await send(db, good, Date.now() + 2 * 864e5)).status).toBe(201); // another day
  });

  it('is answered by email from the admin console, and erased a year later', async () => {
    const db = memoryDb(sqlite()), logged: string[] = [], mails: string[][] = [];
    const log = async (a: string) => { logged.push(a); };
    await send(db, { ...good, message: good.message + ' <b>x</b>' });
    const { messages } = await (await contactAdmin(new Request('https://x.test/'), {} as any, db, ['v1', 'admin', 'contact'], {}, log)).json() as any;
    expect(messages).toMatchObject([{ email: 'reader@example.org', state: 'open' }]);
    const path = ['v1', 'admin', 'contact', messages[0].id, 'reply'];
    // A failed email leaves the message open.
    expect((await contactAdmin(post, {} as any, db, path, { text: 'Hello' }, log, async () => false)).status).toBe(502);
    expect(await openMessages(db)).toBe(1);
    expect((await contactAdmin(post, {} as any, db, path, { text: 'Hello' }, log, async (_e, ...m) => { mails.push(m); return true; })).status).toBe(200);
    expect(mails[0]![0]).toBe('reader@example.org');
    expect(mails[0]![3]).toContain('&lt;b&gt;');
    expect(logged).toEqual(['contact.reply']);
    expect(await openMessages(db)).toBe(0);
    await purgeMessages(db, Date.now() + (KEEP_DAYS - 1) * 864e5);
    expect(await db.all('SELECT id FROM contact')).toHaveLength(1);
    await purgeMessages(db, Date.now() + (KEEP_DAYS + 1) * 864e5);
    expect(await db.all('SELECT id FROM contact')).toHaveLength(0);
  });
});
