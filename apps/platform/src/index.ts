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
//   POST /v1/sites/:site/jobs/transcribe            transcribe audio files {language: en|fr, files: [{audio, page?, title?}]}
//   GET  /v1/sites/:site/jobs/:id/transcript        a transcription job's text, file by file (public)
//   POST /v1/sites/:site/jobs/:id/(pause|resume|cancel)
// Accounts (through the dashboard): /v1/auth/… (auth.ts), /v1/me/… (below).

import {
  fitsDevice, hasReferenceSpeed, isPublicUrl, MILLI, PLATFORM_SHARE, PLATFORM_SITE, taskInfo, WELCOME_CREDITS,
  type CreateJobRequest, type IdleChoice, type JobSpec, type LeaseRequest, type LeaseResponse, type SubmitRequest
} from '@pagewatt/spec';
import embedJob from '../../../packages/spec/examples/embed-minilm.job.json';
import transcribeEn from '../../../packages/spec/examples/transcribe-moonshine-tiny.job.json';
import transcribeFr from '../../../packages/spec/examples/transcribe-whisper-small-fr.job.json';

/** Transcription presets by language, chosen by word error rate on LibriVox test sets (bench/RESULTS.md). */
const TRANSCRIBE: Record<string, unknown> = { en: transcribeEn, fr: transcribeFr };
import { handleAuth, providers } from './auth.ts';
import { d1 } from './db.ts';
import { checkDomain, verifyFilePath, verifyRecordName, verifyRecordValue } from './domain.ts';
import type { DirectoryEntry } from './directory.ts';
import { onDomain } from './extract.ts';
import { escrowAccount, ISSUANCE, Ledger, siteAccount } from './ledger.ts';
import { Contributors, validKeys, whoOf } from './impact.ts';
import { body, cookie, CORS, fail, json, sameSecret, SESSION_COOKIE, SITE_ID, type Env } from './http.ts';
import { Owners, type Site } from './owners.ts';
import { validWebhookUrl } from './webhook.ts';
export { SiteQueue } from './site.ts';
export { Directory } from './directory.ts';

const KEY = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_INPUTS = 20_000;

const queue = (env: Env, id: string) => env.SITES.get(env.SITES.idFromName(id));
const directory = (env: Env) => env.DIRECTORY.get(env.DIRECTORY.idFromName('global'));

// ---- Idle capacity (SPEC §3.3) ----

const idleCache = new Map<string, { choice: IdleChoice; until: number }>();
/**
 * What a site's visitors do when the site has no work: its owner's choice. Sites run by the platform
 * without an account (the demo) donate to causes; cause sites never send their visitors elsewhere.
 */
async function idleChoice(owners: Owners | null, site: string): Promise<IdleChoice> {
  if (site.startsWith('cause-')) return 'off';
  const hit = idleCache.get(site);
  if (hit && hit.until > Date.now()) return hit.choice;
  const row = owners ? await owners.verifiedSite(site) : null;
  const choice = (row?.idle) ?? 'donate';
  idleCache.set(site, { choice, until: Date.now() + 60_000 });
  return choice;
}
const kindsFor = (choice: IdleChoice): Array<'exchange' | 'cause'> => (choice === 'bank' ? ['exchange', 'cause'] : choice === 'donate' ? ['cause'] : []);

/** Open work elsewhere that this device can run, for the kinds the site allows and the visitor accepted. */
async function elsewhere(env: Env, owners: Owners | null, site: string, accept: Array<'exchange' | 'cause'>, device?: LeaseRequest['device']): Promise<DirectoryEntry[]> {
  const kinds = kindsFor(await idleChoice(owners, site)).filter(k => accept.includes(k));
  if (!kinds.length) return [];
  const list = await directory(env).candidates(kinds, site);
  if (!device) return list;
  return list.filter(c => device.backends.some(b => fitsDevice({ model: { dtype: c.model.dtype, bytes: c.model.bytes } } as JobSpec, b, device).ok));
}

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
    // Welcome credits, once per site, so a new site can try the exchange before earning.
    if (env.DB) {
      const ledger = new Ledger(d1(env.DB));
      if (!(await ledger.entries(siteAccount(site.id), 500)).some(e => e.kind === 'welcome'))
        await ledger.transfer(ISSUANCE, siteAccount(site.id), WELCOME_CREDITS * MILLI, 'welcome', 'welcome credits', false);
    }
    return json({ verified: true, detail: check.detail });
  }

  if (!site.verified) return fail(403, 'Verify the domain first.');

  if (what === 'capacity' && req.method === 'GET') {
    if (!env.DB) return fail(501, 'no ledger');
    const ledger = new Ledger(d1(env.DB));
    return json({
      idle: site.idle ?? 'bank',
      balance: await ledger.balance(siteAccount(site.id)),
      days: await ledger.capacity(site.id, 14),
      entries: await ledger.entries(siteAccount(site.id), 30)
    });
  }
  if (what === 'idle' && req.method === 'PUT') {
    const choice = (await body<{ choice?: string }>(req))?.choice;
    if (choice !== 'bank' && choice !== 'donate' && choice !== 'off') return fail(400, 'choice: bank, donate or off');
    await owners.setIdle(site.id, choice);
    idleCache.delete(site.id);
    return json({ ok: true, idle: choice });
  }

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
      const agreed = Array.isArray(r.accept) ? r.accept : [];
      // Platform share (§3.4): 1 task in 20 for PageWatt's own public-data jobs, when the visitor was told.
      if (agreed.includes('platform') && r.site !== PLATFORM_SITE && Math.random() < PLATFORM_SHARE) {
        const p: LeaseResponse = await queue(env, PLATFORM_SITE).lease(r, { via: r.site, mode: 'platform' });
        if (p.lease !== null) return json(p);
      }
      const own = await queue(env, r.site).lease(r);
      if (own.lease !== null || !agreed.length) return json(own);
      // The site has nothing to do: its visitor helps elsewhere, as its owner chose and the visitor agreed.
      const accept = agreed.filter((k): k is 'exchange' | 'cause' => k === 'exchange' || k === 'cause');
      for (const c of (await elsewhere(env, owners, r.site, accept, r.device)).slice(0, 4)) {
        const got: LeaseResponse = await queue(env, c.site).lease(r, { via: r.site, mode: c.kind });
        if (got.lease !== null) return json(got);
      }
      return json(own);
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
    if (parts[1] === 'impact') return impactRoutes(req, env, parts);
    if (parts[1] === 'admin' && parts[2] === 'ledger' && req.method === 'GET') {
      if (!env.ADMIN_TOKEN || !(await sameSecret((req.headers.get('authorization') ?? '').replace(/^Bearer /, ''), env.ADMIN_TOKEN))) return fail(401, 'admin token required');
      if (!env.DB) return fail(501, 'no ledger');
      const ledger = new Ledger(d1(env.DB));
      const site = url.searchParams.get('site');
      return json({ audit: await ledger.audit(), ...(site ? { balance: await ledger.balance(siteAccount(site)), entries: await ledger.entries(siteAccount(site), 100) } : {}) });
    }

    // ---- Sites ----
    if (parts[1] !== 'sites' || !parts[2] || !SITE_ID.test(parts[2])) return fail(404, 'not found');
    const siteId = parts[2], s = queue(env, siteId);

    if (req.method === 'GET' && parts.length === 4 && parts[3] === 'info') {
      // What a visitor's consent covers: this site's jobs, and what its idle capacity may go to.
      const seen = new Set<string>();
      const other = (await elsewhere(env, owners, siteId, ['exchange', 'cause'])).filter(c => {
        const k = `${c.kind}|${c.model.sha256}`; if (seen.has(k)) return false; seen.add(k); return true;
      }).map(c => ({ kind: c.kind, task: c.task, preset: c.preset, model: c.model.id, dtype: c.model.dtype, bytes: c.model.bytes }));
      return json({ jobs: await s.info(), elsewhere: other });
    }
    if (parts[3] !== 'jobs') return fail(404, 'not found');
    let id = parts[4];

    // Public reads. Job "latest": the site's current search index, for widgets that don't pin a job.
    if (req.method === 'GET' && id === 'latest') {
      const found = await s.latestSearch();
      if (!found) return fail(404, 'no search index yet');
      id = found;
    }
    if (req.method === 'GET' && id) {
      if (parts.length === 5) { const st = await s.status(id); return st ? json(st) : fail(404, 'job not found'); }
      if (parts.length === 6 && parts[5] === 'spec') { const sp = await s.spec(id); return sp ? json(sp) : fail(404, 'job not found'); }
      if (parts.length === 6 && parts[5] === 'catalog') return json(await s.catalog(id), 200, { 'cache-control': 'public, max-age=60' });
      if (parts.length === 6 && parts[5] === 'results') {
        const after = Number(url.searchParams.get('after') ?? -1), limit = Number(url.searchParams.get('limit') ?? 500);
        if (!Number.isInteger(after) || !Number.isInteger(limit) || limit < 1) return fail(400, 'after/limit: integers');
        return json({ results: await s.results(id, after, limit) });
      }
      if (parts.length === 6 && parts[5] === 'transcript') {
        // Windows in order, joined per audio file.
        const files = new Map<string, string[]>();
        for (let after = -1; ;) {
          const page = (await s.results(id, after, 1000)) as Array<{ seq: number; ref: string; output: unknown }>;
          for (const r of page) {
            if (typeof r.output !== 'string') continue;
            const file = r.ref.split('#')[0]!;
            files.set(file, [...(files.get(file) ?? []), r.output.trim()]);
          }
          if (page.length < 1000) break;
          after = page[page.length - 1]!.seq;
        }
        const text = [...files].map(([file, parts]) => `${file}\n\n${parts.filter(Boolean).join(' ')}\n`).join('\n');
        return new Response(text || 'No transcript yet.\n', { headers: { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': '*' } });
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

    if (req.method === 'POST' && parts.length === 5 && id === 'transcribe') {
      const r = (await body<{ language?: string; name?: string; files?: Array<{ audio?: string; page?: string; title?: string }> }>(req)) ?? {};
      const preset = TRANSCRIBE[r.language ?? ''];
      if (!preset) return fail(400, 'language: en or fr');
      if (!Array.isArray(r.files) || r.files.length === 0) return fail(400, 'files: [{audio, page?, title?}]');
      const spec = structuredClone(preset) as unknown as JobSpec;
      spec.name = typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 60) : `transcripts-${r.language}`;
      spec.source = { type: 'urls', urls: r.files.map(f => String(f.audio ?? '')), extract: 'audio' };
      spec.modes = ['own'];
      const job: CreateJobRequest = { spec, inputs: r.files.map(f => ({ ref: String(f.page || f.audio || ''), input: String(f.audio ?? ''), title: f.title, url: f.page })) };
      if (who.kind === 'owner') {
        const problems = ownerJobProblems(job, who.site.domain);
        if (problems.length) return json({ errors: problems }, 422);
      }
      const out = await s.createJob(siteId, job);
      return 'errors' in out ? json(out, 422) : json(out, 201);
    }

    if (req.method === 'POST' && parts.length === 6 && id && parts[5] === 'exchange') {
      if (who.kind !== 'owner' || !owners || !env.DB) return fail(403, 'Exchange credits belong to a verified site: use its owner account or API key.');
      const credits = Number((await body<{ credits?: number }>(req))?.credits);
      const milli = Math.round(credits * MILLI);
      if (!Number.isFinite(credits) || milli < 1) return fail(400, 'credits: a positive number');
      const spec = await s.spec(id);
      if (!spec) return fail(404, 'job not found');
      if (!hasReferenceSpeed(spec)) return fail(422, "This job's model has no measured reference speed yet, so it can't buy outside capacity.");
      const ledger = new Ledger(d1(env.DB));
      if (!(await ledger.transfer(siteAccount(siteId), escrowAccount(siteId, id), milli, 'set-aside', `for job ${id.slice(0, 8)}`)))
        return fail(402, 'Not enough credits.');
      if (!(await s.addBudget(id, milli))) {
        await ledger.transfer(escrowAccount(siteId, id), siteAccount(siteId), milli, 'refund', 'job not open', false);
        return fail(409, 'The job is finished or cancelled.');
      }
      return json({ ok: true, balance: await ledger.balance(siteAccount(siteId)) });
    }

    if (req.method === 'POST' && parts.length === 6 && id) {
      const state = ({ pause: 'paused', resume: 'active', cancel: 'cancelled' } as const)[parts[5] as 'pause'];
      if (!state) return fail(404, 'action: pause, resume or cancel');
      return (await s.setJobState(id, state)) ? json({ ok: true }) : fail(409, 'job not found, still preparing, or already finished');
    }
    return fail(404, 'not found');
  }
} satisfies ExportedHandler<Env>;

// ---- Contributor impact (SPEC §3.1) ----
//   POST   /v1/impact          {keys}  private totals for the keys a browser made on each site
//   POST   /v1/impact/share    {keys}  makes a public page, returns its id
//   DELETE /v1/impact/share    {keys}  removes it
//   GET    /v1/impact/public/:id       totals of a public page
async function impactRoutes(req: Request, env: Env, parts: string[]): Promise<Response> {
  if (!env.DB) return fail(501, 'no database');
  const c = new Contributors(d1(env.DB));
  if (req.method === 'GET' && parts[2] === 'public' && parts[3]) {
    const whos = await c.publicWhos(parts[3]);
    if (!whos.length) return fail(404, 'No public impact page here.');
    return json({ ...(await c.impact(whos)), public: parts[3] });
  }
  if (req.method !== 'POST' && req.method !== 'DELETE') return fail(405, 'method not allowed');
  const keys = validKeys((await body<{ keys?: unknown }>(req))?.keys);
  if (!keys) return fail(400, 'keys: 1 to 20 contributor keys');
  const whos = await Promise.all(keys.map(whoOf));
  if (parts.length === 2 && req.method === 'POST') return json({ ...(await c.impact(whos)), public: await c.profileOf(whos) });
  if (parts[2] === 'share' && req.method === 'POST') return json({ public: await c.share(whos) });
  if (parts[2] === 'share' && req.method === 'DELETE') { await c.unshare(whos); return json({ ok: true }); }
  return fail(404, 'not found');
}
