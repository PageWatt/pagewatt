// Webhooks to site owners: a signed POST when something happens (first event: a job finished).
// Signature: header PageWatt-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>.

import { isPublicUrl } from '@pagewatt/spec';

const enc = new TextEncoder();

export async function sign(secret: string, timestamp: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`${timestamp}.${body}`));
  return [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export const validWebhookUrl = (url: unknown): url is string =>
  typeof url === 'string' && url.length <= 500 && url.startsWith('https://') && isPublicUrl(url);

export async function sendWebhook(url: string, secret: string, event: Record<string, unknown>): Promise<number> {
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const r = await fetch(url, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/json', 'user-agent': 'PageWatt-Webhook/0.1', 'pagewatt-signature': `t=${t},v1=${await sign(secret, t, body)}` },
    body
  });
  return r.status;
}
