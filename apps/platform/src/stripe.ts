// A small Stripe API client (form-encoded REST, no SDK). PageWatt never holds money itself: buyers
// are charged by Stripe, sites are paid by Stripe Connect transfers (SPEC §8, CLAUDE.md principle 6).
// Live keys are refused unless STRIPE_LIVE is "1", which is only set after the legal check.

export interface StripeEnv { STRIPE_SECRET_KEY?: string; STRIPE_LIVE?: string }

export class StripeError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}

/** Nested params → Stripe's form encoding: {a: {b: 1}, c: ['x']} → a[b]=1&c[0]=x. */
export function form(params: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((x, i) => typeof x === 'object' ? out.push(...form(x as Record<string, unknown>, `${key}[${i}]`)) : out.push(`${encodeURIComponent(`${key}[${i}]`)}=${encodeURIComponent(String(x))}`));
    else if (typeof v === 'object') out.push(...form(v as Record<string, unknown>, key));
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out;
}

export type StripeCall = (method: 'GET' | 'POST' | 'DELETE', path: string, params?: Record<string, unknown>, idempotencyKey?: string) => Promise<any>;

/** A Stripe caller for this environment, or null when payments are not set up (or a live key without STRIPE_LIVE). */
export function stripeFor(env: StripeEnv): StripeCall | null {
  const key = env.STRIPE_SECRET_KEY;
  if (!key) return null;
  if (!key.startsWith('sk_test_') && env.STRIPE_LIVE !== '1') return null;
  return async (method, path, params = {}, idempotencyKey) => {
    const body = form(params).join('&');
    const url = `https://api.stripe.com/v1${path}${method === 'GET' && body ? `?${body}` : ''}`;
    const r = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        'stripe-version': '2025-03-31.basil',
        ...(method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {})
      },
      body: method === 'POST' ? body : undefined
    });
    const data = await r.json() as any;
    if (!r.ok) throw new StripeError(r.status, data?.error?.message ?? `Stripe error ${r.status}`, data?.error?.code ?? data?.error?.decline_code);
    return data;
  };
}

/** Stripe's v2 API (JSON): connected accounts are created with Accounts v2 (/v2/core/accounts). */
export type StripeV2Call = (method: 'GET' | 'POST', path: string, body?: Record<string, unknown>, idempotencyKey?: string) => Promise<any>;
export function stripeV2For(env: StripeEnv): StripeV2Call | null {
  if (!stripeFor(env)) return null;
  return async (method, path, payload, idempotencyKey) => {
    const r = await fetch(`https://api.stripe.com${path}`, {
      method,
      headers: {
        authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'stripe-version': '2026-12-16.endive',
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {})
      },
      body: method === 'POST' ? JSON.stringify(payload ?? {}) : undefined
    });
    const data = await r.json() as any;
    if (!r.ok) throw new StripeError(r.status, data?.error?.message ?? `Stripe error ${r.status}`, data?.error?.code);
    return data;
  };
}

/** True when this platform uses Stripe test mode (no real money). */
export const testMode = (env: StripeEnv) => !!env.STRIPE_SECRET_KEY?.startsWith('sk_test_');
