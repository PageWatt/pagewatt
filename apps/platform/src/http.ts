// Shared HTTP helpers and the Worker's environment.

import type { Directory } from './directory.ts';
import type { MarketDO } from './market-do.ts';
import type { SiteQueue } from './site.ts';

export interface Env {
  SITES: DurableObjectNamespace<SiteQueue>;
  /** Jobs open to outside capacity (the exchange). */
  DIRECTORY: DurableObjectNamespace<Directory>;
  /** The live market (one object): order book, auctions, receipts. */
  MARKET: DurableObjectNamespace<MarketDO>;
  /** Ed25519 private key (JWK, JSON) that signs market receipts. Its public half is served at /v1/market/key. */
  RECEIPT_KEY?: string;
  /** Owner accounts (D1). Absent in a single-site self-hosted setup: only the admin token works then. */
  DB?: D1Database;
  ADMIN_TOKEN?: string;
  /** Requests per address (tooMany). Absent when self-hosted without it. */
  RATE?: RateLimit;
  /** Where the dashboard lives, e.g. https://dashboard.pagewatt.com. Login cookies belong to it. */
  DASHBOARD_ORIGIN?: string;
  /** "1" in local development: login links are returned instead of emailed when no email service is set. */
  DEV_MODE?: string;
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** "direct": buyers pay the winning sites themselves and PageWatt only keeps the tabs (direct.ts). Otherwise Stripe (money.ts). */
  SETTLEMENT?: string;
  /** "on" offers "Donate to math research" (GIMPS trial factoring, spec math.ts). Off until GIMPS accepts PageWatt's program. */
  MATH_DONATION?: string;
  /** Stripe secret key (sk_test_… until the legal check). */
  STRIPE_SECRET_KEY?: string;
  /** "1" allows a live Stripe key. Never set before the legal check (CLAUDE.md principle 6). */
  STRIPE_LIVE?: string;
  /** HMAC secret for private fleet tokens (fleet.ts). Without it the private fleet is off. */
  FLEET_SECRET?: string;
  /** Encrypts two-factor (TOTP) secrets at rest (AES-GCM). Any long random string: wrangler secret put TOTP_KEY. */
  TOTP_KEY?: string;
  /** Comma-separated account ids that can't be deleted, lose ownership or have 2FA reset by others (the platform owner's). */
  PROTECTED_ACCOUNTS?: string;
  /** Comma-separated account ids shown the dashboard's "Admin console" link (a var, not a secret). Falls back to PROTECTED_ACCOUNTS. */
  PLATFORM_ADMINS?: string;
  /** Budget guard (budget.ts): account id and an API token with "Account Analytics: Read" only (secrets). */
  CF_ACCOUNT_ID?: string;
  CF_ANALYTICS_TOKEN?: string;
  /** USD of usage past the Workers Paid plan per month before work is held (default 5). The admin console can change it. */
  BUDGET_USD?: string;
}

export const MAX_BODY = 8_000_000;
export const SITE_ID = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;

export const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization',
  'access-control-max-age': '86400'
};

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS, ...headers } });
export const fail = (status: number, error: string) => json({ error }, status);

export async function body<T>(req: Request): Promise<T | null> {
  if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY) return null;
  const text = await req.text();
  if (text.length > MAX_BODY) return null;
  if (tooDeep(text)) return null;
  try { return JSON.parse(text) as T; } catch { return null; }
}

/** JSON nested beyond `max` levels: no request needs it, and passing it on to a Durable Object would fail. */
export function tooDeep(text: string, max = 64): boolean {
  let depth = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (quoted) { if (c === 92) i++; else if (c === 34) quoted = false; } // \ and "
    else if (c === 34) quoted = true;
    else if (c === 91 || c === 123) { if (++depth > max) return true; } // [ {
    else if (c === 93 || c === 125) depth--; // ] }
  }
  return false;
}

/**
 * At most RATE_LIMIT requests a minute from one address (wrangler.jsonc), counted by Cloudflare at each location and not
 * stored by PageWatt. A lending browser sends about 25 a minute, so a school or office behind one address has room.
 */
export async function tooMany(req: Request, env: Env): Promise<Response | null> {
  if (!env.RATE) return null; // self-hosted without the binding
  const { success } = await env.RATE.limit({ key: req.headers.get('cf-connecting-ip') ?? 'local' });
  return success ? null : new Response(JSON.stringify({ error: 'Too many requests from this address. Try again in a minute.' }),
    { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '60', ...CORS } });
}

export function cookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get('cookie') ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

export const SESSION_COOKIE = '__Host-pw_session';
export const sessionCookie = (token: string, maxAge: number) =>
  `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

export const redirect = (to: string, headers: Record<string, string> = {}) =>
  new Response(null, { status: 302, headers: { location: to, 'cache-control': 'no-store', ...headers } });

/** Constant-time string comparison through hashing. */
export async function sameSecret(a: string, b: string): Promise<boolean> {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  return crypto.subtle.timingSafeEqual(x, y);
}
