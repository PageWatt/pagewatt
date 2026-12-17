// PageWatt platform API (SPEC.md §4.4). Routes requests to the site's queue.
//
//   POST /v1/lease                                  runner asks for work        (public)
//   POST /v1/submit                                 runner returns results      (public, lease-bound)
//   GET  /v1/sites/:site/info                       what runs here now          (public, for the consent banner)
//   POST /v1/sites/:site/jobs                       create a job                (owner token)
//   POST /v1/sites/:site/jobs/:id/(pause|resume|cancel)                         (owner token)
//   GET  /v1/sites/:site/jobs/:id                   progress                    (public)
//   GET  /v1/sites/:site/jobs/:id/spec              the job spec                (public: every contributor gets it)
//   GET  /v1/sites/:site/jobs/:id/results?after=&limit=   results in order      (public: derived from public content)
//
// M2: one admin token for job management. Site-owner accounts and keys come with the dashboard (M3).

import type { CreateJobRequest, LeaseRequest, SubmitRequest } from '@pagewatt/spec';
import type { SiteQueue } from './site.ts';
export { SiteQueue } from './site.ts';

interface Env { SITES: DurableObjectNamespace<SiteQueue>; ADMIN_TOKEN?: string }

const MAX_BODY = 8_000_000;
const SITE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const KEY = /^[A-Za-z0-9_-]{16,64}$/;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization',
  'access-control-max-age': '86400'
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS } });
const fail = (status: number, error: string) => json({ error }, status);

async function body<T>(req: Request): Promise<T | null> {
  if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY) return null;
  const text = await req.text();
  if (text.length > MAX_BODY) return null;
  try { return JSON.parse(text) as T; } catch { return null; }
}

/** Constant-time comparison of the bearer token. */
async function authorized(req: Request, env: Env): Promise<boolean> {
  const given = (req.headers.get('authorization') ?? '').replace(/^Bearer /, '');
  if (!env.ADMIN_TOKEN || !given) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(given)), crypto.subtle.digest('SHA-256', enc.encode(env.ADMIN_TOKEN))]);
  return crypto.subtle.timingSafeEqual(a, b);
}

const site = (env: Env, id: string) => env.SITES.get(env.SITES.idFromName(id));

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(req.url);
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] !== 'v1') return url.pathname === '/' ? json({ service: 'pagewatt-platform', api: 'v1' }) : fail(404, 'not found');

    // ---- Runner ----
    if (req.method === 'POST' && parts.length === 2 && parts[1] === 'lease') {
      const r = await body<LeaseRequest>(req);
      if (!r || typeof r.site !== 'string' || !SITE.test(r.site)) return fail(400, 'site: invalid');
      if (typeof r.contributor !== 'string' || !KEY.test(r.contributor)) return fail(400, 'contributor: random key of 16–64 letters, digits, - or _');
      if (!r.device || !Array.isArray(r.device.backends) || r.device.backends.some(b => b !== 'webgpu' && b !== 'wasm')) return fail(400, 'device.backends: webgpu and/or wasm');
      return json(await site(env, r.site).lease(r));
    }
    if (req.method === 'POST' && parts.length === 2 && parts[1] === 'submit') {
      const r = await body<SubmitRequest>(req);
      if (!r || typeof r.site !== 'string' || !SITE.test(r.site) || typeof r.lease !== 'string' || !Array.isArray(r.results)) return fail(400, 'site, lease and results are required');
      if (typeof r.contributor !== 'string' || !KEY.test(r.contributor)) return fail(400, 'contributor: invalid');
      return json(await site(env, r.site).submit(r));
    }

    if (req.method === 'GET' && parts[1] === 'sites' && parts.length === 4 && parts[3] === 'info' && parts[2] && SITE.test(parts[2]))
      return json({ jobs: await site(env, parts[2]).info() });

    // ---- Jobs: /v1/sites/:site/jobs[/:id[/:action]] ----
    if (parts[1] === 'sites' && parts[3] === 'jobs' && parts[2] && SITE.test(parts[2])) {
      const s = site(env, parts[2]);
      const id = parts[4];
      if (req.method === 'POST' && parts.length === 4) {
        if (!(await authorized(req, env))) return fail(401, 'owner token required');
        const r = await body<CreateJobRequest>(req);
        if (!r) return fail(400, 'body: JSON job request, at most 8 MB');
        const out = await s.createJob(r);
        return 'errors' in out ? json(out, 422) : json(out, 201);
      }
      if (req.method === 'POST' && parts.length === 6 && id) {
        if (!(await authorized(req, env))) return fail(401, 'owner token required');
        const state = ({ pause: 'paused', resume: 'active', cancel: 'cancelled' } as const)[parts[5] as 'pause'];
        if (!state) return fail(404, 'action: pause, resume or cancel');
        return (await s.setJobState(id, state)) ? json({ ok: true }) : fail(409, 'job not found or already finished');
      }
      if (req.method === 'GET' && parts.length === 5 && id) {
        const st = await s.status(id);
        return st ? json(st) : fail(404, 'job not found');
      }
      if (req.method === 'GET' && parts.length === 6 && id && parts[5] === 'spec') {
        const sp = await s.spec(id);
        return sp ? json(sp) : fail(404, 'job not found');
      }
      if (req.method === 'GET' && parts.length === 6 && id && parts[5] === 'results') {
        const after = Number(url.searchParams.get('after') ?? -1), limit = Number(url.searchParams.get('limit') ?? 500);
        if (!Number.isInteger(after) || !Number.isInteger(limit) || limit < 1) return fail(400, 'after/limit: integers');
        return json({ results: await s.results(id, after, limit) });
      }
    }
    return fail(404, 'not found');
  }
} satisfies ExportedHandler<Env>;
