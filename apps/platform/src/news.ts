// Tells the operator by email, once an hour at most, that someone new uses PageWatt: accounts created, websites added,
// and the first order of a buyer. The operator's own accounts and sites are left out. Email addresses are not
// written in the message: the admin console has them.

import type { Db } from './db.ts';

const KEY = 'news_since';
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export interface News { accounts: number; sites: string[]; orders: string[] }

export async function newsBetween(db: Db, from: number, to: number, ownUsers: Iterable<string>, ownOrgs: Iterable<string>): Promise<News> {
  const users = new Set(ownUsers), orgs = new Set(ownOrgs);
  const accounts = await db.all<{ id: string }>('SELECT id FROM owners WHERE created > ? AND created <= ?', from, to);
  const sites = await db.all<{ domain: string; owner: string; org: string | null }>('SELECT domain, owner, org FROM sites WHERE created > ? AND created <= ? ORDER BY created', from, to);
  const orders = await db.all<{ owner: string; name: string; at: number }>(
    'SELECT owner, name, MIN(created) AS at FROM orders GROUP BY owner HAVING MIN(created) > ? AND MIN(created) <= ? ORDER BY at', from, to);
  return {
    accounts: accounts.filter(a => !users.has(a.id)).length,
    sites: sites.filter(s => !users.has(s.owner) && !(s.org && orgs.has(s.org))).map(s => s.domain),
    orders: orders.filter(o => !orgs.has(o.owner)).map(o => o.name)
  };
}

export function newsEmail(n: News): { subject: string; text: string } | null {
  const parts = [
    n.accounts && count(n.accounts, 'new account', 'new accounts'),
    n.sites.length && count(n.sites.length, 'new website', 'new websites'),
    n.orders.length && count(n.orders.length, 'first order', 'first orders')
  ].filter(Boolean);
  if (!parts.length) return null;
  const list = (title: string, rows: string[]) => (rows.length ? [`${title}:`, ...rows.slice(0, 20).map(r => `- ${r}`), ...(rows.length > 20 ? [`- and ${rows.length - 20} more`] : []), ''] : []);
  return {
    subject: `PageWatt: ${parts.join(', ')}`,
    text: [
      ...(n.accounts ? [`${count(n.accounts, 'account was', 'accounts were')} created.`, ''] : []),
      ...list('Websites added', n.sites), ...list('First order of a buyer', n.orders),
      'Details are in the admin console, under Users, Websites and Buyers: https://admin.pagewatt.com'
    ].join('\n')
  };
}

/** Hourly. The first run only notes the time. If the email cannot be sent, the same news is tried again an hour later. */
export async function sendNews(db: Db, now: number, own: { users: Iterable<string>; orgs: Iterable<string> }, send: (subject: string, text: string) => Promise<boolean>) {
  const since = Number((await db.first<{ value: string }>('SELECT value FROM admin_settings WHERE key = ?', KEY))?.value ?? NaN);
  const mail = Number.isFinite(since) ? newsEmail(await newsBetween(db, since, now, own.users, own.orgs)) : null;
  if (mail && !(await send(mail.subject, mail.text))) return { sent: false, failed: true };
  await db.run('INSERT INTO admin_settings (key, value, updated) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated = excluded.updated', KEY, String(now), now);
  return { sent: !!mail, failed: false };
}
