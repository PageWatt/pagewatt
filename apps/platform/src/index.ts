// PageWatt platform API (SPEC.md §4.4). Routes requests to the site's queue and the owner database.
//
// Runner (public):
//   POST /v1/lease, POST /v1/submit
// Public reads (derived from public content):
//   GET  /v1/sites/:site/info                       what runs here now (consent banner)
//   GET  /v1/sites/:site/jobs/:id[/spec|/results|/catalog]
// Site owners (session via the dashboard, a site API key "Bearer pw_…", or the admin token):
//   GET  /v1/sites/:site/jobs                       list
//   POST /v1/sites/:site/jobs                       create from inputs {spec, inputs, knownAnswers?}
//   POST /v1/sites/:site/jobs/from-sitemap          create a search index from the site's sitemap {sitemap?}
//   POST /v1/sites/:site/jobs/:id/(pause|resume|cancel)
// Accounts (through the dashboard): /v1/auth/… (auth.ts), /v1/me/… (below).

import { isPublicUrl, taskInfo, type CreateJobRequest, type JobSpec, type LeaseRequest, type SubmitRequest } from '@pagewatt/spec';
import embedJob from '../../../packages/spec/examples/embed-minilm.job.json';
import { handleAuth, providers } from './auth.ts';
import { d1 } from './db.ts';
import { checkDomain, verifyFilePath, verifyRecordName, verifyRecordValue } from './domain.ts';
import { onDomain } from './extract.ts';
import { body, cookie, CORS, fail, json, sameSecret, SESSION_COOKIE, SITE_ID, type Env } from './http.ts';
import { Owners, type Site } from './owners.ts';
import { validWebhookUrl } from './webhook.ts';
export { SiteQueue } from './site.ts';

const KEY = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_INPUTS = 20_000;

const queue = (env: Env, id: string) => env.SITES.get(env.SITES.idFromName(id));

// ---- Who is calling ----

type Access = { kind: 'admin' } | { kind: 'owner'; site: Site };

/** Admin token, a site API key, or the session of the site's owner (verified sites only). */
async function access(req: Request, env: Env, owners: Owners | null, siteId: string): Promise<Access | null> {
  const bearer = (req.headers.get('authorization') ?? '').replace(/^Bearer /, '');
  if (bearer && env.ADMIN_TOKEN && (await sameSecret(bearer, env.ADMIN_TOKEN))) return { kind: 'admin' };
  if (!owners) return null;
  if (bearer.startsWith('pw_')) {
    if ((await owners.apiKeySite(bearer)) !== siteId) return null;
    const site = await owners.verifiedSite(siteId);
    return site ? { kind: 'owner', site } : null;
  }
  const owner = await sessionOwner(req, env, owners);
  if (!owner) return null;
  const site = await owners.verifiedSite(siteId);
  return site && site.owner === owner.id ? { kind: 'owner', site } : null;
}

/**
 * The logged-in owner. Changes must carry the header "x-pagewatt: dashboard": another site can't send
 * a custom header with the owner's cookie (CORS never allows it here), and the cookie is SameSite=Lax.
 */
async function sessionOwner(req: Request, _env: Env, owners: Owners) {
  if (req.method !== 'GET' && req.headers.get('x-pagewatt') !== 'dashboard') return null;
  return owners.sessionOwner(cookie(req, SESSION_COOKIE));
}

// Registered sites only accept work from pages on their own domain (stops borrowing a site id elsewhere).
const domains = new Map<string, { domain: string | null; until: number }>();
async function originAllowed(req: Request, owners: Owners | null, siteId: string): Promise<boolean> {
  const origin = req.headers.get('origin');
  if (!origin || !owners) return true;
  let entry = domains.get(siteId);
  if (!entry || entry.until < Date.now()) {
    entry = { domain: (await owners.verifiedSite(siteId))?.domain ?? null, until: Date.now() + 60_000 };
    domains.set(siteId, entry);
  }
  if (!entry.domain) return true; // a site run by the platform itself (demo) or self-hosted
  try {
    const host = new URL(origin).hostname;
    return host === entry.domain || host.endsWith('.' + entry.domain);
  } catch { return false; }
}

/** Owners may only send their own public pages: refs and media inputs on the verified domain. */
function ownerJobProblems(req: CreateJobRequest, domain: string): string[] {
  const problems: string[] = [];
  const src = req.spec?.source as JobSpec['source'] | undefined;
  if (src?.type === 'sitemap' && !onDomain(src.url, domain)) problems.push(`source.url must be on ${domain}`);
  if (src?.type === 'urls' && src.urls.some(u => !onDomain(u, domain))) problems.push(`source.urls must be on ${domain}`);
  if (src?.type === 'upload') problems.push('upload sources are not open to site owners yet');
  if (!Array.isArray(req.inputs)) return problems;
  if (req.inputs.length > MAX_INPUTS) problems.push(`at most ${MAX_INPUTS} inputs per job`);
  let media = false;
  try { media = taskInfo(req.spec).input !== 'text'; } catch { /* validated later */ }
  req.inputs.slice(0, MAX_INPUTS).forEach((x, i) => {
    if (typeof x?.ref !== 'string' || !onDomain(x.ref.split('#')[0]!, domain)) problems.push(`inputs[${i}].ref: the https URL of the public page it comes from, on ${domain}`);
    else if (media && (typeof x.input !== 'string' || !onDomain(x.input, domain))) problems.push(`inputs[${i}].input: a public https URL on ${domain}`);
  });
  return problems.slice(0, 20);
}

// ---- Owner account routes: /v1/me/… ----

function siteView(s: Site) {
  return {
    id: s.id, domain: s.domain, verified: !!s.verified, verifiedAt: s.verified_at,
    verify: { dns: { name: verifyRecordName(s.domain), type: 'TXT', value: verifyRecordValue(s.verify_token) }, file: { url: `https://${s.domain}${verifyFilePath}`, content: verifyRecordValue(s.verify_token) } },
    snippet: `<script src="https://cdn.pagewatt.com/runner.js" data-site="${s.id}" defer></script>`
  };
}

async function handleMe(req: Request, env: Env, owners: Owners, parts: string[]): Promise<Response> {
  const owner = await sessionOwner(req, env, owners);
  if (!owner) return fail(401, 'Log in first.');
  const [, , sub, siteId, what, extra] = parts; // v1 me sites :id what extra

  if (!sub && req.method === 'GET')
    return json({ email: owner.email, sites: (await owners.sites(owner.id)).map(siteView) });
  if (sub !== 'sites') return fail(404, 'not found');

  if (!siteId && req.method === 'POST') {
    const out = await owners.addSite(owner.id, (await body<{ domain?: string }>(req))?.domain);
    return 'error' in out ? fail(400, out.error) : json(siteView(out), 201);
  }
  const site = siteId ? await owners.site(siteId) : null;
  if (!site || site.owner !== owner.id) return fail(404, 'site not found');

  if (!what && req.method === 'GET') {
    const [keys, hook] = await Promise.all([owners.apiKeys(site.id), site.verified ? queue(env, site.id).webhook() : Promise.resolve({ url: null })]);
    return json({ ...siteView(site), apiKeys: keys, webhook: hook });
  }
  if (!what && req.method === 'DELETE') { await owners.removeSite(site); return json({ ok: true }); }

  if (what === 'verify' && req.method === 'POST') {
    if (site.verified) return json({ verified: true });
    const check = await checkDomain(site.domain, site.verify_token);
    if (!check.ok) return json({ verified: false, detail: check.detail });
    const marked = await owners.markVerified(site);
    if ('error' in marked) return fail(409, marked.error);
    domains.delete(site.id);
    return json({ verified: true, detail: check.detail });
  }

  if (!site.verified) return fail(403, 'Verify the domain first.');

  if (what === 'api-keys' && req.method === 'POST' && !extra) {
    const label = String((await body<{ label?: string }>(req))?.label ?? 'API key');
    return json(await owners.createApiKey(site.id, label), 201);
  }
  if (what === 'api-keys' && req.method === 'DELETE' && extra) { await owners.revokeApiKey(site.id, extra); return json({ ok: true }); }

  if (what === 'webhook' && req.method === 'PUT') {
    const url = (await body<{ url?: string }>(req))?.url;
    if (!validWebhookUrl(url)) return fail(400, 'Give a public https URL.');
    return json(await queue(env, site.id).setWebhook(site.id, url));
  }
  if (what === 'webhook' && req.method === 'DELETE') { await queue(env, site.id).setWebhook(site.id, null); return json({ ok: true }); }
  if (what === 'webhook' && extra === 'test' && req.method === 'POST') return json(await queue(env, site.id).testWebhook());

  return fail(404, 'not found');
}

// ---- Router ----

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(req.url);
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] !== 'v1') return url.pathname === '/' ? json({ service: 'pagewatt-platform', api: 'v1' }) : fail(404, 'not found');
    const owners = env.DB ? new Owners(d1(env.DB)) : null;

    // ---- Runner ----
    if (req.method === 'POST' && parts.length === 2 && parts[1] === 'lease') {
      const r = await body<LeaseRequest>(req);
      if (!r || typeof r.site !== 'string' || !SITE_ID.test(r.site)) return fail(400, 'site: invalid');
      if (typeof r.contributor !== 'string' || !KEY.test(r.contributor)) return fail(400, 'contributor: random key of 16–64 letters, digits, - or _');
      if (!r.device || !Array.isArray(r.device.backends) || r.device.backends.some(b => b !== 'webgpu' && b !== 'wasm')) return fail(400, 'device.backends: webgpu and/or wasm');
      if (!(await originAllowed(req, owners, r.site))) return fail(403, 'This site id only works on its own domain.');
      return json(await queue(env, r.site).lease(r));
    }
    if (req.method === 'POST' && parts.length === 2 && parts[1] === 'submit') {
      const r = await body<SubmitRequest>(req);
      if (!r || typeof r.site !== 'string' || !SITE_ID.test(r.site) || typeof r.lease !== 'string' || !Array.isArray(r.results)) return fail(400, 'site, lease and results are required');
      if (typeof r.contributor !== 'string' || !KEY.test(r.contributor)) return fail(400, 'contributor: invalid');
      return json(await queue(env, r.site).submit(r));
    }

    // ---- Accounts ----
    if (parts[1] === 'auth') {
      if (!owners) return parts[2] === 'providers' ? json({ email: false, github: false, google: false }) : fail(501, 'Accounts are not enabled on this platform.');
      return handleAuth(req, env, owners, parts);
    }
    if (parts[1] === 'me') return owners ? handleMe(req, env, owners, parts) : fail(501, 'Accounts are not enabled on this platform.');
    if (parts[1] === 'providers') return json(providers(env));

    // ---- Sites ----
    if (parts[1] !== 'sites' || !parts[2] || !SITE_ID.test(parts[2])) return fail(404, 'not found');
    const siteId = parts[2], s = queue(env, siteId);

    if (req.method === 'GET' && parts.length === 4 && parts[3] === 'info') return json({ jobs: await s.info() });
    if (parts[3] !== 'jobs') return fail(404, 'not found');
    const id = parts[4];

    // Public reads
    if (req.method === 'GET' && id) {
      if (parts.length === 5) { const st = await s.status(id); return st ? json(st) : fail(404, 'job not found'); }
      if (parts.length === 6 && parts[5] === 'spec') { const sp = await s.spec(id); return sp ? json(sp) : fail(404, 'job not found'); }
      if (parts.length === 6 && parts[5] === 'catalog') return json(await s.catalog(id), 200, { 'cache-control': 'public, max-age=60' });
      if (parts.length === 6 && parts[5] === 'results') {
        const after = Number(url.searchParams.get('after') ?? -1), limit = Number(url.searchParams.get('limit') ?? 500);
        if (!Number.isInteger(after) || !Number.isInteger(limit) || limit < 1) return fail(400, 'after/limit: integers');
        return json({ results: await s.results(id, after, limit) });
      }
      return fail(404, 'not found');
    }

    // Owner actions
    const who = await access(req, env, owners, siteId);
    if (!who) return fail(401, 'Use an API key for this site, log in as its owner, or verify the domain first.');

    if (req.method === 'GET' && parts.length === 4) return json({ jobs: await s.jobs() });

    if (req.method === 'POST' && parts.length === 4) {
      const r = await body<CreateJobRequest>(req);
      if (!r || typeof r !== 'object') return fail(400, 'body: JSON job request, at most 8 MB');
      if (who.kind === 'owner') {
        const problems = ownerJobProblems(r, who.site.domain);
        if (problems.length) return json({ errors: problems }, 422);
        r.knownAnswers = undefined; // owners can't plant answers; they grow from agreeing results
      }
      const out = await s.createJob(siteId, r);
      return 'errors' in out ? json(out, 422) : json(out, 201);
    }

    if (req.method === 'POST' && parts.length === 5 && id === 'from-sitemap') {
      const r = (await body<{ sitemap?: string; name?: string }>(req)) ?? {};
      const domain = who.kind === 'owner' ? who.site.domain : (r.sitemap ? new URL(r.sitemap).hostname : '');
      const sitemap = r.sitemap ?? `https://${domain}/sitemap.xml`;
      if (!domain || !isPublicUrl(sitemap)) return fail(400, 'sitemap: a public https URL');
      const spec = structuredClone(embedJob) as unknown as JobSpec;
      spec.name = typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 60) : 'search-index';
      spec.source = { type: 'sitemap', url: sitemap, extract: 'main-text' };
      spec.modes = ['own'];
      const out = await s.createSitemapJob(siteId, spec, sitemap, domain);
      return 'errors' in out ? json(out, 422) : json(out, 201);
    }

    if (req.method === 'POST' && parts.length === 6 && id) {
      const state = ({ pause: 'paused', resume: 'active', cancel: 'cancelled' } as const)[parts[5] as 'pause'];
      if (!state) return fail(404, 'action: pause, resume or cancel');
      return (await s.setJobState(id, state)) ? json({ ok: true }) : fail(409, 'job not found, still preparing, or already finished');
    }
    return fail(404, 'not found');
  }
} satisfies ExportedHandler<Env>;
