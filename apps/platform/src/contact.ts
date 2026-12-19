// Private requests (privacy, legal, abuse reports) from pagewatt.com/contact/. General support is the public
// forum (GitHub Discussions). Messages are read and answered in the admin console: nobody's address is
// shown, and nothing is emailed when one arrives, so the form can't be used to send mail.
//   POST /v1/contact                     {topic, email, message, website}   website: a hidden field people leave empty
//   GET  /v1/admin/contact               messages, open ones first
//   POST /v1/admin/contact/:id/reply     {text}   emails the answer (Resend) and closes the message
//   POST /v1/admin/contact/:id/close     closes it without an answer (spam)

import { sendEmail } from './auth.ts';
import type { Db } from './db.ts';
import { body, fail, json, type Env } from './http.ts';
import { normalizeEmail } from './owners.ts';

export const TOPICS = ['privacy', 'legal', 'abuse'] as const;
const DAY = 864e5;
/** Messages accepted per day: in all, and from one address. Past that the form says to try later. */
export const DAILY_MAX = 40, DAILY_PER_EMAIL = 3;
/** Closed messages are erased after this long (the privacy policy says so). */
export const KEEP_DAYS = 365;

export interface Message { id: string; topic: string; email: string; message: string; state: string; reply: string | null; created: number; closed: number | null }

export async function contactRoute(req: Request, db: Db, now = Date.now()): Promise<Response> {
  if (req.method !== 'POST') return fail(405, 'POST only');
  const r = await body<{ topic?: string; email?: string; message?: string; website?: string }>(req);
  if (r?.website) return json({ ok: true }, 201); // a robot filled the hidden field: nothing is stored
  const email = normalizeEmail(r?.email), message = typeof r?.message === 'string' ? r.message.trim() : '';
  if (!TOPICS.includes(r?.topic as never)) return fail(400, 'Choose a subject.');
  if (!email) return fail(400, 'Give a valid email address, to which the answer can be sent.');
  if (message.length < 20 || message.length > 4000) return fail(400, 'The message must have between 20 and 4,000 characters.');
  if ((message.match(/https?:\/\//gi) ?? []).length > 5) return fail(400, 'The message contains too many links (5 at most).');
  const n = await db.first<{ n: number; mine: number }>('SELECT COUNT(*) AS n, COALESCE(SUM(email = ?), 0) AS mine FROM contact WHERE created > ?', email, now - DAY);
  if (n && (n.n >= DAILY_MAX || n.mine >= DAILY_PER_EMAIL)) return fail(429, 'Too many messages were sent today. Please try again tomorrow.');
  const id = crypto.randomUUID();
  await db.run('INSERT INTO contact (id, topic, email, message, state, created) VALUES (?, ?, ?, ?, ?, ?)', id, r!.topic!, email, message, 'open', now);
  return json({ ok: true, reference: id.slice(0, 8) }, 201);
}

export const openMessages = async (db: Db) => (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM contact WHERE state = 'open'`))?.n ?? 0;
export const purgeMessages = (db: Db, now: number) => db.run('DELETE FROM contact WHERE closed IS NOT NULL AND closed < ?', now - KEEP_DAYS * DAY);

/** Admin token already checked (admin.ts). */
export async function contactAdmin(req: Request, env: Env, db: Db, parts: string[], input: Record<string, unknown>, log: (action: string, target: string) => Promise<void>, send = sendEmail): Promise<Response> {
  const [, , , id, act] = parts; // v1 admin contact :id act
  if (req.method === 'GET' && !id) return json({ messages: await db.all<Message>(`SELECT * FROM contact ORDER BY state = 'open' DESC, created DESC LIMIT 200`) });
  if (req.method !== 'POST' || !id || (act !== 'reply' && act !== 'close')) return fail(404, 'not found');
  const m = await db.first<Message>('SELECT * FROM contact WHERE id = ?', id);
  if (!m || m.state !== 'open') return fail(404, 'No open message with this id.');
  let text: string | null = null;
  if (act === 'reply') {
    text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text || text.length > 10_000) return fail(400, 'text: 1 to 10,000 characters');
    const full = `${text}\n\nReference: ${m.id.slice(0, 8)}. This address does not receive email. To continue, use https://pagewatt.com/contact/ and give the reference.\n\nYour message:\n${m.message}`;
    const html = `<div style="white-space:pre-wrap">${full.replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]!)}</div>`;
    if (!(await send(env, m.email, `PageWatt: your request ${m.id.slice(0, 8)}`, full, html))) return fail(502, 'The email could not be sent. The message stays open.');
  }
  await db.run('UPDATE contact SET state = ?, reply = ?, closed = ? WHERE id = ?', act === 'reply' ? 'answered' : 'closed', text, Date.now(), id);
  await log(`contact.${act}`, id);
  return json({ ok: true });
}
