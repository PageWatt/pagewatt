// PageWatt platform API (SPEC.md §4.4). Routes requests to the site's queue and the owner database.
//
// Runner (public):
//   POST /v1/lease, POST /v1/submit
// Public reads (derived from public content):
//   GET  /v1/sites/:site/info                       what runs here now (consent banner)
//   GET  /v1/sites/:site/jobs/:id[/spec|/results[?format=jsonl]|/results.jsonl|/catalog]
// Site owners (session via the dashboard, a site API key "Bearer pw_…", or the admin token):
//   GET  /v1/sites/:site/jobs                       list
//   POST /v1/sites/:site/jobs                       create from inputs {spec, inputs, knownAnswers?}
//   POST /v1/sites/:site/jobs/from-sitemap          create a search index from the site's sitemap {sitemap?, watchHours?}
//   POST /v1/sites/:site/jobs/prompt                a prompt job over the site's pages {draft | template | recipe, sitemap?, watchHours?}
//                                                    (watchHours: perpetual job, the sitemap is checked again every N hours)
// Prompt templates and recipes (prompts.ts): GET /v1/prompts, POST /v1/prompts/propose, /v1/me/recipes…
//   POST /v1/sites/:site/jobs/transcribe            transcribe audio files {language: any Whisper code (en, zh, hi, es, fr…), quality?: draft|crowd, files: [{audio, page?, title?}]}
//                                                   or {language, feed, max?}: episodes of the site's own RSS/Atom feed
//   GET  /v1/transcribe/languages                    (public) measured languages with their error rates, then every other Whisper code
//   GET  /v1/sites/:site/jobs/:id/transcript        a transcription job's text, file by file (public); ?format=text|marked|json|srt|vtt, ?file=
//   POST /v1/sites/:site/jobs/images                alt text, OCR or image embeddings {preset, sitemap? | images?, onlyMissingAlt?}
//   GET  /v1/sites/:site/jobs/:id/alt-text          image URL → alt text (or OCR text) as JSON (public)
//   POST /v1/sites/:site/jobs/:id/(pause|resume|cancel)
//   DELETE /v1/sites/:site/jobs/:id                 erases a finished or cancelled job and its results
//   PUT  /v1/sites/:site/fhe-keys                   upload an encrypted job's evaluation key {key: base64} → {sha256, bytes}
//   GET  /v1/sites/:site/fhe-keys/:sha256           the evaluation key, for contributors (public: it cannot decrypt)
// Market (SPEC §7, market.ts): GET /v1/market (public book), GET /v1/market/key (receipt public key),
//   GET /v1/market/bids/:id (a bid and its receipts; the id is the capability),
//   POST /v1/market/bids, DELETE /v1/market/bids/:id, PUT /v1/market/sellers/:site (admin: tests, platform sites).
// Buyers (buy.ts): /v1/buy/… signed orders, /v1/me/buyer/… buyer account, /v1/admin/(review|buyers|orders) review.
// Public network impact (network.ts): GET /v1/network (pagewatt.com/impact/), cached 10 minutes.
// Dashboard overview (overview.ts): GET /v1/me/overview, the current organization's numbers only (cached 60 s).
// Accounts (through the dashboard): /v1/auth/… (auth.ts), /v1/me/… (below; organizations, members, invitations,
//   sessions and site sharing in org-routes.ts). Every /v1/me route acts on the session's current organization
//   and checks the member's role with can() (iam.ts). Site API keys have a role too: read or jobs.
// Site side of the market (sell.ts): GET /v1/me/sites/:id/market (reserve, earnings, receipts, speedrun bids),
//   POST|DELETE /v1/me/sites/:id/jobs/:job/speedrun {usdPerHour|usdPerUnit, budgetUsd, deadline?}.
// Admin console (admin.ts): other /v1/admin/… views and controls; global pause and stopped sites on /v1/lease.

import { computerRoutes, memberPairRoutes } from './desktop.ts';
import { checkBudget } from './budget.ts';
import { networkRoute } from './network.ts';
import { feedEpisodes } from './feed.ts';
import {
  fitsDevice, validateJob, hasReferenceSpeed, isFheJob, hourFromPerUnit, isPublicUrl, marketId, MILLI, perUnitFromHour, PLATFORM_SHARE, PLATFORM_SITE, taskInfo, unitSeconds, workUnit, WELCOME_CREDITS,
  type CreateJobRequest, type IdleChoice, type JobSpec, type LeaseRequest, type LeaseResponse, type SubmitRequest
} from '@pagewatt/spec';
import embedJob from '../../../packages/spec/examples/embed-minilm.job.json';
import { transcribeLanguages, transcribePreset } from './transcribe-presets.ts';
import { handleAuth, providers, sendEmail } from './auth.ts';
import { d1, sha256 } from './db.ts';
import { checkDomain, verifyFilePath, verifyRecordName, verifyRecordValue } from './domain.ts';
import type { DirectoryEntry } from './directory.ts';
import { onDomain } from './extract.ts';
import { renderTranscript, TRANSCRIPT_FORMATS, type TranscriptFormat, type WindowResult } from './transcript.ts';
import { escrowAccount, ISSUANCE, Ledger, siteAccount } from './ledger.ts';
import { Contributors, validKeys, whoOf } from './impact.ts';
import { body, CORS, fail, json, sameSecret, SITE_ID, type Env, tooMany } from './http.ts';
import { HELPS, OWN_PAGES } from './own-pages.ts';
import { RANGES, type Range } from './market.ts';
import { Owners, type Site } from './owners.ts';
import { actionsOf, allowedWhileRestricted, can, currentMember, denied, ENROLL_FIRST, KEY_ROLES, type Action, type Principal } from './iam.ts';
import { securityRoutes } from './security.ts';
import { deletionRoutes, purgeDeleted } from './deletion.ts';
import { audit, orgRoutes, orgsFor, shareRoutes } from './org-routes.ts';
import { promptRoutes, promptSpecAsync, readDraft, recipeRoutes } from './prompts.ts';
import { modelProblems, modelRoutes, refreshSpeeds } from './models.ts';
import { MATH_SITE, PROMPT_TEMPLATES, factorSpec } from '@pagewatt/spec';
import { buyRoutes } from './buy.ts';
import { payRoutes, runBilling, sellProblem } from './pay.ts';
import { syncSeller } from './direct-routes.ts';
import { sellRoutes } from './sell.ts';
import { adminRoutes, leaseHold, scheduledRollup } from './admin.ts';
import { isBuyerSite } from './buyers.ts';
import { validWebhookUrl } from './webhook.ts';
import { fleetDeviceRoutes, fleetMemberRoutes } from './fleet.ts';
import { liveSources, overview } from './overview.ts';
import { contactRoute } from './contact.ts';
import { speedRoute } from './speed.ts';
import { sendNews } from './news.ts';
import { retentionRun } from './retention.ts';
import { projectStats } from './project-stats.ts';
import { ownOrgs } from './direct-routes.ts';
import { isPlatformAdmin } from './protected.ts';
import { altTextExport, planImageJob, type ImageJobRequest } from './images.ts';
export { SiteQueue } from './site.ts';
export { Directory } from './directory.ts';
export { MarketDO } from './market-do.ts';

const KEY = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_INPUTS = 20_000;

const queue = (env: Env, id: string) => env.SITES.get(env.SITES.idFromName(id));
const directory = (env: Env) => env.DIRECTORY.get(env.DIRECTORY.idFromName('global'));
const marketDO = (env: Env) => env.MARKET.get(env.MARKET.idFromName('global'));

// ---- Market (SPEC §7) ----

/** Sites selling idle capacity: reserve in µUSD per reference hour, cached a minute. */
const sellCache = new Map<string, { reserve: number | null; until: number }>();
async function sellReserve(env: Env, site: string): Promise<number | null> {
  const hit = sellCache.get(site);
  if (hit && hit.until > Date.now()) return hit.reserve;
  const reserve = (await marketDO(env).seller(site))?.reserve ?? null;
  sellCache.set(site, { reserve, until: Date.now() + 60_000 });
  return reserve;
}

/** A selling site's idle visitor: work from a bid this site won in the current auction, if any. */
async function marketLease(env: Env, r: LeaseRequest, openOnly = false): Promise<LeaseResponse | null> {
  if ((await sellReserve(env, r.site)) === null) return null;
  const m = marketDO(env), skip: string[] = [];
  for (let i = 0; i < 3; i++) {
    const c = await m.claim(r.site, skip);
    if (!c) return null;
    const { cost, ...got } = await queue(env, c.site).lease(r, { via: r.site, mode: 'market', job: c.job, limit: c.limit, openOnly, device: openOnly /* only fleet devices ask this way */ });
    if (got.lease !== null) { await m.confirm(c.id, got.lease, cost ?? 0); return got; }
    await m.confirm(c.id, null, 0); // no task of that job fits this device: try another bid
    skip.push(c.bid);
  }
  return null;
}

/** USD per reference hour → each market's own unit, for people. */
function marketPrices(job: Pick<JobSpec, 'runtime' | 'task' | 'preset' | 'model'>, microPerHour: number | null) {
  const s = unitSeconds(job);
  return { unit: workUnit(job).marketUnitLabel, usdPerUnit: s === null || microPerHour === null ? null : perUnitFromHour(microPerHour, s) };
}

// ---- Idle capacity (SPEC §3.3) ----

const idleCache = new Map<string, { choice: IdleChoice; until: number }>();
/**
 * What a site's visitors do when the site has no work: its owner's choice. Off unless the owner chose to bank
 * (lend to other sites for credits). Sites without an account (the demo) stay off. A "donate" left in the
 * database from before 18 Dec 2026 counts as off.
 */
async function idleChoice(owners: Owners | null, site: string): Promise<IdleChoice> {
  const hit = idleCache.get(site);
  if (hit && hit.until > Date.now()) return hit.choice;
  const row = owners ? await owners.verifiedSite(site) : null;
  const choice: IdleChoice = row?.idle === 'bank' ? 'bank' : row?.idle === 'math' ? 'math' : 'off';
  idleCache.set(site, { choice, until: Date.now() + 60_000 });
  return choice;
}
const mathOn = (env: Env) => env.MATH_DONATION === 'on';

/** When the site's owner last asked every reader again (ms, 0 never): the runner forgets older answers. */
const resetCache = new Map<string, { at: number; until: number }>();
async function consentReset(owners: Owners | null, site: string): Promise<number> {
  const hit = resetCache.get(site);
  if (hit && hit.until > Date.now()) return hit.at;
  const at = (owners ? (await owners.verifiedSite(site))?.consent_reset : 0) ?? 0;
  resetCache.set(site, { at, until: Date.now() + 60_000 });
  return at;
}
const MATH_LATER = "Donating to math research is not available yet: it starts once the Great Internet Mersenne Prime Search accepts PageWatt's trial-factoring program.";
const kindsFor = (choice: IdleChoice): Array<'exchange'> => (choice === 'bank' ? ['exchange'] : []);

/** Open work elsewhere that this device can run, for the kinds the site allows and the visitor accepted. */
async function elsewhere(env: Env, owners: Owners | null, site: string, accept: Array<'exchange'>, device?: LeaseRequest['device']): Promise<DirectoryEntry[]> {
  const kinds = kindsFor(await idleChoice(owners, site)).filter(k => accept.includes(k));
  if (!kinds.length) return [];
  const list = await directory(env).candidates(kinds, site);
  if (!device) return list;
  return list.filter(c => device.backends.some(b => fitsDevice({ model: { dtype: c.model.dtype, bytes: c.model.bytes } } as JobSpec, b, device).ok));
}

// ---- Who is calling ----

type Access = { kind: 'admin' } | { kind: 'owner'; site: Site } | { kind: 'denied'; error: string };

/**
 * Admin token, a site API key (acting as its role on its own site), or a member of the organization that
 * owns the site or that it is shared with (verified sites only). Reading needs site.view, changes jobs.manage.
 */
async function access(req: Request, env: Env, owners: Owners | null, siteId: string): Promise<Access | null> {
  const bearer = (req.headers.get('authorization') ?? '').replace(/^Bearer /, '');
  if (bearer && env.ADMIN_TOKEN && (await sameSecret(bearer, env.ADMIN_TOKEN))) return { kind: 'admin' };
  if (!owners) return null;
  const action: Action = req.method === 'GET' ? 'site.view' : 'jobs.manage';
  if (bearer.startsWith('pw_')) {
    const key = await owners.apiKey(bearer);
    if (!key || key.site !== siteId) return null;
    const site = await owners.verifiedSite(siteId);
    if (!site) return null;
    const principal: Principal = { org: site.org, role: KEY_ROLES[key.role] };
    return can(principal, action, { org: site.org }) ? { kind: 'owner', site } : { kind: 'denied', error: 'This API key is read-only: create a key with the "jobs" role to change jobs.' };
  }
  const me = await currentMember(req, owners);
  if (!me || me.restricted || !env.DB) return null;
  const site = await orgsFor(env).siteFor(siteId, me.org);
  if (!site || !site.verified) return null;
  return can(me, action, { org: site.org, shareRole: site.share_role }) ? { kind: 'owner', site } : { kind: 'denied', error: denied(action) };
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
/** `feedAudio`: audio URLs listed in the site's own feed, accepted off the domain (the feed proves ownership). */
function ownerJobProblems(req: CreateJobRequest, domain: string, feedAudio: ReadonlySet<string> = new Set()): string[] {
  const problems: string[] = [];
  const src = req.spec?.source as JobSpec['source'] | undefined;
  if (src?.type === 'sitemap' && !onDomain(src.url, domain)) problems.push(`source.url must be on ${domain}`);
  if (src?.type === 'urls' && src.urls.some(u => !onDomain(u, domain) && !feedAudio.has(u))) problems.push(`source.urls must be on ${domain}`);
  if (src?.type === 'upload') problems.push('upload sources are not open to site owners yet');
  if (!Array.isArray(req.inputs)) return problems;
  if (req.inputs.length > MAX_INPUTS) problems.push(`at most ${MAX_INPUTS} inputs per job`);
  let media = false;
  try { media = taskInfo(req.spec).input !== 'text'; } catch { /* validated later */ }
  req.inputs.slice(0, MAX_INPUTS).forEach((x, i) => {
    if (typeof x?.ref !== 'string' || !onDomain(x.ref.split('#')[0]!, domain)) problems.push(`inputs[${i}].ref: the https URL of the public page it comes from, on ${domain}`);
    else if (media && (typeof x.input !== 'string' || !(onDomain(x.input, domain) || feedAudio.has(x.input)))) problems.push(`inputs[${i}].input: a public https URL on ${domain}`);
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
  const me = await currentMember(req, owners);
  if (!me) return fail(401, 'Log in first.');
  const sec = await securityRoutes(req, env, owners, me, parts) ?? await deletionRoutes(req, env, owners, me, parts);
  if (sec) return sec;
  const org = await orgRoutes(req, env, owners, me, parts);
  if (org) return org;
  if (parts[2] === 'fleet' && parts[3] === 'pair' && env.DB && req.method === 'POST') {
    const out = await memberPairRoutes(req, env, d1(env.DB), me, parts[4]);
    if (out) return out;
  }
  if (env.DB) { const out = await computerRoutes(req, env, d1(env.DB), me, parts); if (out) return out; }
  if (parts[2] === 'fleet' && env.DB) return fleetMemberRoutes(req, env, d1(env.DB), me, parts);
  if (parts[2] === 'recipes') return recipeRoutes(req, env, me, parts);
  const [, , sub, siteId, what, extra] = parts; // v1 me sites :id what extra
  const orgs = orgsFor(env);

  if (sub === 'name' && !siteId && req.method === 'PUT') {
    // The display name shown instead of the email in the dashboard. Empty clears it.
    const body = await req.json().catch(() => null) as { name?: unknown } | null;
    const name = typeof body?.name === 'string' ? body.name.replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim() : null;
    if (name === null) return fail(400, 'name: a string (empty to remove it)');
    if (name.length > 40) return fail(400, 'name: 40 characters at most');
    await owners.setDisplayName(me.id, name || null);
    return json({ ok: true, name: name || null });
  }
  if (!sub && req.method === 'GET') {
    const [own, shared, mine] = await Promise.all([owners.sites(me.org), orgs.sharedWith(me.org), orgs.forOwner(me.id)]);
    return json({
      email: me.email, name: me.displayName ?? null, id: me.id, twoFactor: !!me.twoFactor, restricted: me.restricted ?? null, graceUntil: me.graceUntil ?? null,
      org: { id: me.org, name: me.orgName, personal: me.personal, role: me.role }, permissions: actionsOf(me.role),
      orgs: mine.map(o => ({ id: o.id, name: o.name, personal: !!o.personal, role: o.role })),
      // A convenience link to the admin console in the dashboard, not a permission: the console keeps its own Access login.
      platformAdmin: isPlatformAdmin(env, me.id),
      sites: [...own.map(siteView), ...shared.map(s => ({ ...siteView(s), shared: { from: s.from_name, role: s.share_role } }))]
    });
  }
  if (sub === 'overview' && !siteId && req.method === 'GET') {
    if (!env.DB) return fail(501, 'The overview needs the account database.');
    if (!can(me, 'org.view')) return fail(403, denied('org.view'));
    return json(await overview(me, d1(env.DB), owners, liveSources(env)));
  }
  if (sub !== 'sites') return fail(404, 'not found');

  if (!siteId && req.method === 'POST') {
    if (!can(me, 'sites.add')) return fail(403, denied('sites.add'));
    const out = await owners.addSite(me.org, (await body<{ domain?: string }>(req))?.domain, me.id);
    if ('error' in out) return fail(400, out.error);
    await audit(env, req, me, 'site.add', out.domain, out.id);
    return json(siteView(out), 201);
  }
  const site = siteId ? await orgs.siteFor(siteId, me.org) : null;
  if (!site) return fail(404, 'site not found');
  const res = { org: site.org, shareRole: site.share_role };
  const may = (action: Action) => can(me, action, res);
  const need = (action: Action) => (may(action) ? null : fail(403, denied(action)));

  if (!what && req.method === 'GET') {
    const [keys, hook] = await Promise.all([owners.apiKeys(site.id), site.verified ? queue(env, site.id).webhook() : Promise.resolve({ url: null })]);
    const actions = (['site.view', 'site.manage', 'jobs.manage', 'keys.manage', 'market.spend'] as Action[]).filter(may);
    return json({ ...siteView(site), apiKeys: keys, webhook: hook, permissions: actions,
      shared: site.share_role ? { role: site.share_role, from: (await orgs.org(site.org))?.name ?? null } : null });
  }
  const shares = await shareRoutes(req, env, me, site, parts);
  if (shares) return shares;
  if (!what && req.method === 'DELETE') {
    const no = need('site.manage'); if (no) return no;
    await owners.removeSite(site);
    await audit(env, req, me, 'site.remove', site.domain, site.id);
    return json({ ok: true });
  }

  if (what === 'verify' && req.method === 'POST') {
    const no = need('site.manage'); if (no) return no;
    if (site.verified) return json({ verified: true });
    const check = await checkDomain(site.domain, site.verify_token);
    if (!check.ok) return json({ verified: false, detail: check.detail });
    const marked = await owners.markVerified(site);
    if ('error' in marked) return fail(409, marked.error);
    domains.delete(site.id);
    await audit(env, req, me, 'site.verify', site.domain, check.detail ?? null);
    // Welcome credits, once per site, so a new site can try the exchange before earning.
    if (env.DB) {
      const ledger = new Ledger(d1(env.DB));
      if (!(await ledger.entries(siteAccount(site.id), 500)).some(e => e.kind === 'welcome'))
        await ledger.transfer(ISSUANCE, siteAccount(site.id), WELCOME_CREDITS * MILLI, 'welcome', 'welcome credits', false);
    }
    return json({ verified: true, detail: check.detail });
  }

  if (!site.verified) return fail(403, 'Verify the domain first.');
  const market = await sellRoutes(req, env, site, parts, may, (action, detail) => audit(env, req, me, action, site.domain, detail));
  if (market) return market;

  if (what === 'capacity' && req.method === 'GET') {
    const no = need('site.view'); if (no) return no;
    if (!env.DB) return fail(501, 'no ledger');
    const ledger = new Ledger(d1(env.DB));
    return json({
      idle: site.idle ?? 'bank',
      consentReset: site.consent_reset || null,
      mathAvailable: mathOn(env),
      balance: await ledger.balance(siteAccount(site.id)),
      days: await ledger.capacity(site.id, 14),
      entries: await ledger.entries(siteAccount(site.id), 30)
    });
  }
  // Selling idle capacity in the market: a reserve in USD per reference hour (GPU-hour of the reference laptop), or null to stop.
  if (what === 'sell' && req.method === 'PUT') {
    const no = need('site.manage'); if (no) return no;
    const input = await body<{ usdPerHour?: number | null; auto?: boolean; maxUsdPerHour?: number | null }>(req), reserve = input?.usdPerHour;
    if (reserve !== null && (typeof reserve !== 'number' || !(reserve > 0) || reserve > 100)) return fail(400, 'usdPerHour: a price above 0 and at most 100, or null to stop selling');
    if (input?.auto !== undefined && typeof input.auto !== 'boolean') return fail(400, 'auto: true (the price follows the market, usdPerHour is the minimum) or false');
    const max = input?.maxUsdPerHour;
    if (max !== undefined && max !== null && (typeof max !== 'number' || typeof reserve !== 'number' || !(max > reserve) || max > 100)) return fail(400, 'maxUsdPerHour: above usdPerHour and at most 100, or null for no maximum');
    const unpaid = reserve !== null ? await sellProblem(env, site.org) : null;
    if (unpaid) return fail(409, unpaid);
    await marketDO(env).setSeller(site.id, reserve === null ? null : Math.round(reserve * 1e6), input?.auto, max === undefined ? undefined : max === null ? null : Math.round(max * 1e6));
    if (reserve !== null) await syncSeller(env, site.id);
    sellCache.delete(site.id);
    await audit(env, req, me, 'site.sell', site.domain, reserve === null ? 'stopped selling' : input?.auto ? `automatic price, $${reserve}${typeof max === 'number' ? ` to $${max}` : ' or more'} per reference hour` : `reserve $${reserve} per reference hour`);
    return json({ ok: true, usdPerHour: reserve, auto: input?.auto ?? null });
  }
  if (what === 'receipts' && req.method === 'GET') return json({ receipts: await marketDO(env).sellerReceipts(site.id) });

  // "Ask every reader again": answers given before now are forgotten, and every reader sees the banner as on a first visit.
  if (what === 'consent-reset' && req.method === 'POST') {
    const no = need('site.manage'); if (no) return no;
    const at = Date.now();
    await owners.resetConsent(site.id, at);
    resetCache.delete(site.id);
    await audit(env, req, me, 'site.consent-reset', site.domain, 'every reader is asked again');
    return json({ ok: true, consentReset: at });
  }

  if (what === 'idle' && req.method === 'PUT') {
    const no = need('site.manage'); if (no) return no;
    const choice = (await body<{ choice?: string }>(req))?.choice;
    if (choice !== 'bank' && choice !== 'off' && choice !== 'math') return fail(400, 'choice: bank, math or off');
    if (choice === 'math' && !mathOn(env)) return fail(409, MATH_LATER);
    await owners.setIdle(site.id, choice);
    idleCache.delete(site.id);
    await audit(env, req, me, 'site.idle', site.domain, choice);
    return json({ ok: true, idle: choice });
  }

  if (what === 'api-keys' && req.method === 'POST' && !extra) {
    const no = need('keys.manage'); if (no) return no;
    const r = await body<{ label?: string; role?: string }>(req);
    const role = r?.role ?? 'jobs';
    if (role !== 'read' && role !== 'jobs') return fail(400, 'role: read (list jobs only) or jobs (also create and control jobs)');
    const key = await owners.createApiKey(site.id, String(r?.label ?? 'API key'), role, me.id);
    await audit(env, req, me, 'key.create', site.domain, `${key.prefix}… (${role})`);
    return json(key, 201);
  }
  if (what === 'api-keys' && req.method === 'DELETE' && extra) {
    const no = need('keys.manage'); if (no) return no;
    if (await owners.revokeApiKey(site.id, extra)) await audit(env, req, me, 'key.revoke', site.domain, `${extra}…`);
    return json({ ok: true });
  }

  if (what === 'webhook') {
    const no = need('jobs.manage'); if (no) return no;
  }
  if (what === 'webhook' && req.method === 'PUT') {
    const url = (await body<{ url?: string }>(req))?.url;
    if (!validWebhookUrl(url)) return fail(400, 'Give a public https URL.');
    await audit(env, req, me, 'webhook.set', site.domain, url);
    return json(await queue(env, site.id).setWebhook(site.id, url));
  }
  if (what === 'webhook' && req.method === 'DELETE') {
    await queue(env, site.id).setWebhook(site.id, null);
    await audit(env, req, me, 'webhook.remove', site.domain);
    return json({ ok: true });
  }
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
    const busy = await tooMany(req, env); if (busy) return busy;
    const owners = env.DB ? new Owners(d1(env.DB)) : null;
    await refreshSpeeds(env.DB);

    // ---- Runner ----
    if (req.method === 'POST' && parts.length === 2 && parts[1] === 'lease') {
      const r = await body<LeaseRequest>(req);
      if (!r || typeof r.site !== 'string' || !SITE_ID.test(r.site)) return fail(400, 'site: invalid');
      if (typeof r.contributor !== 'string' || !KEY.test(r.contributor)) return fail(400, 'contributor: random key of 16–64 letters, digits, - or _');
      if (!r.device || !Array.isArray(r.device.backends) || r.device.backends.some(b => b !== 'webgpu' && b !== 'wasm')) return fail(400, 'device.backends: webgpu and/or wasm');
      if (!(await originAllowed(req, owners, r.site))) return fail(403, 'This site id only works on its own domain.');
      const held = await leaseHold(env, r.site); // admin switches: global pause, stopped site
      if (held) return json(held);
      // A buyer's queue has no visitors of its own: its jobs run only through market claims.
      if (isBuyerSite(r.site)) return json({ lease: null, retryAfter: 3600, reason: 'Not a website.' } satisfies LeaseResponse);
      const agreed = Array.isArray(r.accept) ? r.accept : [];
      // Platform share (§3.4): 1 task in 100 for PageWatt's own public-data jobs, when the visitor was told.
      if (agreed.includes('platform') && r.site !== PLATFORM_SITE && Math.random() < PLATFORM_SHARE) {
        const p: LeaseResponse = await queue(env, PLATFORM_SITE).lease(r, { via: r.site, mode: 'platform' });
        if (p.lease !== null) return json(p);
      }
      const own = await queue(env, r.site).lease(r);
      if (own.lease !== null) return json(own);
      // PageWatt's own website: its readers take the demo sites' waiting work, which its banner listed (HELPS).
      for (const h of HELPS[r.site] ?? []) {
        const got: LeaseResponse = await queue(env, h).lease(r, { via: r.site, mode: 'platform', ownOnly: true });
        if (got.lease !== null) return json(got);
      }
      if (!agreed.length) return json(own);
      // Selling sites: buyers' work this site won in the current auction (SPEC §3.3, §7).
      if (agreed.includes('market')) {
        const sold = await marketLease(env, r).catch(() => null);
        if (sold) return json(sold);
      }
      // Donated to math research (spec math.ts): the platform's trial-factoring queue, when switched on.
      if (agreed.includes('math') && mathOn(env) && (await idleChoice(owners, r.site)) === 'math') {
        const got: LeaseResponse = await queue(env, MATH_SITE).lease(r, { via: r.site, mode: 'math' });
        if (got.lease !== null) return json(got);
      }
      // The site has nothing to do: its visitor helps elsewhere, as its owner chose and the visitor agreed.
      const accept = agreed.filter((k): k is 'exchange' => k === 'exchange');
      for (const c of (await elsewhere(env, owners, r.site, accept, r.device)).slice(0, 4)) {
        const got: LeaseResponse = await queue(env, c.site).lease(r, { via: r.site, mode: 'exchange' });
        if (got.lease !== null) return json(got);
      }
      return json(own);
    }
    // Private fleet devices (fleet.ts): a fleet token instead of a site id.
    if (req.method === 'POST' && parts.length === 3 && parts[1] === 'fleet') {
      const held = await leaseHold(env, 'fleet');
      if (held && parts[2] === 'lease') return json(held);
      return fleetDeviceRoutes(req, env, env.DB ? d1(env.DB) : null, parts, {
        market: r => marketLease(env, r, true),
        // Desktop workers: other sites' open jobs, credited to the site the member chose (else the fleet site).
        exchange: async (r, via) => {
          const list = (await directory(env).candidates(['exchange'], via)).filter(c =>
            r.device.backends.some(b => fitsDevice({ model: { dtype: c.model.dtype, bytes: c.model.bytes } } as JobSpec, b, r.device).ok));
          for (const c of list.slice(0, 4)) {
            const got: LeaseResponse = await queue(env, c.site).lease(r, { via, mode: 'exchange', device: true });
            if (got.lease !== null) return got;
          }
          return null;
        }
      });
    }
    if (req.method === 'POST' && parts.length === 2 && parts[1] === 'submit') {
      const r = await body<SubmitRequest>(req);
      if (!r || typeof r.site !== 'string' || !SITE_ID.test(r.site) || typeof r.lease !== 'string' || !Array.isArray(r.results)) return fail(400, 'site, lease and results are required');
      if (typeof r.contributor !== 'string' || !KEY.test(r.contributor)) return fail(400, 'contributor: invalid');
      return json(await queue(env, r.site).submit(r));
    }

    if (parts[1] === 'contact' && parts.length === 2 && env.DB) return contactRoute(req, d1(env.DB));
    if (parts[1] === 'speed' && parts.length === 2 && env.DB) return speedRoute(req, d1(env.DB)); // speed test results (bench.pagewatt.com)

    // ---- Accounts ----
    if (parts[1] === 'auth') {
      if (!owners) return parts[2] === 'providers' ? json({ email: false, github: false, google: false }) : fail(501, 'Accounts are not enabled on this platform.');
      return handleAuth(req, env, owners, parts);
    }
    if (parts[1] === 'me' && owners) {
      const me = await currentMember(req, owners);
      if (me?.restricted && !allowedWhileRestricted(req.method, parts)) return json({ error: ENROLL_FIRST, code: 'two_factor_required' }, 403);
    }
    if ((parts[1] === 'me' && parts[2] === 'money') || (parts[1] === 'admin' && (parts[2] === 'money' || parts[2] === 'disputes')))
      return owners ? payRoutes(req, env, owners, parts) : fail(501, 'Accounts are not enabled on this platform.');
    if (parts[1] === 'buy' || (parts[1] === 'me' && parts[2] === 'buyer') || (parts[1] === 'admin' && ['review', 'buyers', 'orders'].includes(parts[2] ?? '')))
      return owners ? buyRoutes(req, env, owners, parts) : fail(501, 'Accounts are not enabled on this platform.');
    if (parts[1] === 'me') return owners ? handleMe(req, env, owners, parts) : fail(501, 'Accounts are not enabled on this platform.');
    if (parts[1] === 'providers') return json(providers(env));
    if (parts[1] === 'impact') return impactRoutes(req, env, parts);
    if (parts[1] === 'project' && parts.length === 2 && req.method === 'GET' && env.DB) return json(await projectStats(d1(env.DB)), 200, { 'cache-control': 'public, max-age=600' });
    if (parts[1] === 'network' && parts.length === 2 && req.method === 'GET') return networkRoute(req, env);
    // Forget a contributor key: whoever holds the random key may delete its stats (docs/wipe/).
    if (parts[1] === 'contributors' && parts.length === 3 && req.method === 'DELETE') {
      const key = decodeURIComponent(parts[2]!);
      if (!KEY.test(key)) return fail(400, 'contributor: random key of 16–64 letters, digits, - or _');
      if (!env.DB) return fail(501, 'no database');
      await new Contributors(d1(env.DB)).forget([await whoOf(key)]);
      await d1(env.DB).run('DELETE FROM fleet_work WHERE contributor = ?', await sha256(key));
      return json({ ok: true });
    }
    if (parts[1] === 'market') return marketRoutes(req, env, parts);
    if (parts[1] === 'prompts') return promptRoutes(req, parts);
    if (parts[1] === 'models') return modelRoutes(req, env, parts);
    if (parts[1] === 'transcribe' && parts[2] === 'languages' && parts.length === 3 && req.method === 'GET') return json(transcribeLanguages());
    if (parts[1] === 'admin' && parts[2] === 'ledger' && req.method === 'GET') {
      if (!env.ADMIN_TOKEN || !(await sameSecret((req.headers.get('authorization') ?? '').replace(/^Bearer /, ''), env.ADMIN_TOKEN))) return fail(401, 'admin token required');
      if (!env.DB) return fail(501, 'no ledger');
      const ledger = new Ledger(d1(env.DB));
      const site = url.searchParams.get('site');
      return json({ audit: await ledger.audit(), ...(site ? { balance: await ledger.balance(siteAccount(site)), entries: await ledger.entries(siteAccount(site), 100) } : {}) });
    }
    if (parts[1] === 'admin') return adminRoutes(req, env, parts);

    // ---- Sites ----
    if (parts[1] !== 'sites' || !parts[2] || !SITE_ID.test(parts[2])) return fail(404, 'not found');
    const siteId = parts[2], s = queue(env, siteId);

    if (req.method === 'GET' && parts.length === 4 && parts[3] === 'info' && isBuyerSite(siteId)) return json({ jobs: [], elsewhere: [] });
    if (req.method === 'GET' && parts.length === 4 && parts[3] === 'info') {
      // What a visitor's consent covers: this site's jobs, and what its idle capacity may go to.
      const seen = new Set<string>();
      const other = (await elsewhere(env, owners, siteId, ['exchange'])).filter(c => {
        const k = `${c.kind}|${c.model.sha256}`; if (seen.has(k)) return false; seen.add(k); return true;
      }).map(c => ({ kind: c.kind as string, task: c.task, preset: c.preset as string | undefined, model: c.model.id, dtype: c.model.dtype, bytes: c.model.bytes }));
      // Buyers' jobs, when this site sells its idle capacity.
      if ((await sellReserve(env, siteId).catch(() => null)) !== null) {
        for (const w of await marketDO(env).openWork()) {
          const i = w.info;
          if (!i || seen.has(`market|${i.model.sha256}`)) continue;
          seen.add(`market|${i.model.sha256}`);
          other.push({ kind: 'market', task: i.task, preset: i.preset, model: i.model.id, dtype: i.model.dtype, bytes: i.model.bytes, ...(i.devices ? { devices: i.devices } : {}) });
        }
      }
      // Donated math work, when the owner chose it: the banner must say so before any of it runs.
      if (mathOn(env) && (await idleChoice(owners, siteId)) === 'math') {
        const m = factorSpec('trial-factor').model;
        other.push({ kind: 'math', task: 'trial-factor', preset: undefined, model: m.id, dtype: m.dtype, bytes: m.bytes });
      }
      // PageWatt's own website: the demo sites' work its readers may take, each job naming the site it is for.
      const helps = HELPS[siteId];
      const jobs = helps
        ? (await Promise.all(helps.map(async h => (await queue(env, h).info()).map(j => ({ ...j, for: new URL(OWN_PAGES[h]!.url).hostname }))))).flat()
        : await s.info();
      const reset = await consentReset(owners, siteId).catch(() => 0);
      return json({ jobs, elsewhere: other, ...(reset ? { consentReset: reset } : {}) });
    }
    // Encrypted jobs' evaluation keys (SPEC §6.6). Public by nature (rotation keys, no decryption), content-addressed.
    if (req.method === 'GET' && parts.length === 5 && parts[3] === 'fhe-keys') {
      if (!/^[0-9a-f]{64}$/.test(parts[4]!)) return fail(400, 'sha256 hex');
      const key = await s.fheKey(parts[4]!);
      return key === null ? fail(404, 'no such evaluation key') : new Response(key, { headers: { 'content-type': 'text/plain', 'cache-control': 'public, max-age=31536000, immutable', 'access-control-allow-origin': '*' } });
    }
    if (req.method === 'PUT' && parts.length === 4 && parts[3] === 'fhe-keys') {
      const who = await access(req, env, owners, siteId);
      if (!who) return fail(401, 'Use an API key for this site, or log in as a member of its organization.');
      if (who.kind === 'denied') return fail(403, who.error);
      const r = await body<{ key?: string }>(req);
      const out = await s.putFheKey(String(r?.key ?? ''));
      return 'errors' in out ? json(out, 422) : json(out, 201);
    }
    if (parts[3] !== 'jobs') return fail(404, 'not found');
    let id = parts[4];

    // Public reads. Job "latest": the site's current search index, for widgets that don't pin a job.
    if (req.method === 'GET' && id === 'latest') {
      if (isBuyerSite(siteId)) return fail(404, 'no search index here');
      const found = await s.latestSearch();
      if (!found) return fail(404, 'no search index yet');
      id = found;
    }
    if (req.method === 'GET' && id) {
      if (parts.length === 5) { const st = await s.status(id); return st ? json(st) : fail(404, 'job not found'); }
      if (parts.length === 6 && parts[5] === 'spec') { const sp = await s.spec(id); return sp ? json(sp) : fail(404, 'job not found'); }
      if (parts.length === 6 && parts[5] === 'catalog') return json(await s.catalog(id), 200, { 'cache-control': 'public, max-age=60' });
      if (parts.length === 6 && parts[5] === 'results') {
        if (url.searchParams.get('format') === 'jsonl') {
          // Every result, one JSON object per line ({seq, ref, output, …}): for downloads and scripts.
          const lines: string[] = [];
          for (let after = -1; lines.length < 200_000;) {
            const page = (await s.results(id, after, 1000)) as Array<{ seq: number }>;
            for (const r of page) lines.push(JSON.stringify(r));
            if (page.length < 1000) break;
            after = page[page.length - 1]!.seq;
          }
          return new Response(lines.join('\n') + (lines.length ? '\n' : ''), { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'content-disposition': `attachment; filename="${id}.jsonl"`, 'access-control-allow-origin': '*' } });
        }
        const after = Number(url.searchParams.get('after') ?? -1), limit = Number(url.searchParams.get('limit') ?? 500);
        if (!Number.isInteger(after) || !Number.isInteger(limit) || limit < 1) return fail(400, 'after/limit: integers');
        return json({ results: await s.results(id, after, limit) });
      }
      if (parts.length === 6 && parts[5] === 'results.jsonl') {
        // Every finished result, one JSON object per line, in input order.
        const lines: string[] = [];
        for (let after = -1; ;) {
          const page = (await s.results(id, after, 1000)) as Array<{ seq: number; ref: string; output: unknown; verified: boolean }>;
          for (const r of page) lines.push(JSON.stringify({ ref: r.ref, output: r.output, verified: r.verified }));
          if (page.length < 1000) break;
          after = page[page.length - 1]!.seq;
        }
        return new Response(lines.length ? lines.join('\n') + '\n' : '', { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'access-control-allow-origin': '*' } });
      }
      if (parts.length === 6 && parts[5] === 'alt-text') {
        // Image URL → alt text (or OCR text), for site owners to apply. Public, like the results.
        const spec = await s.spec(id);
        if (!spec || (spec.preset !== 'alt-text' && spec.preset !== 'ocr')) return fail(404, 'not an alt-text or OCR job');
        type R = Parameters<typeof altTextExport>[2][number];
        type S = Parameters<typeof altTextExport>[3][number];
        const results: R[] = [], sources: S[] = [];
        for (let after = -1; ;) {
          const page = (await s.results(id, after, 1000)) as R[], src = (await s.sources(id, after, 1000)) as S[];
          results.push(...page); sources.push(...src);
          if (page.length < 1000) break;
          after = page[page.length - 1]!.seq;
        }
        return json(altTextExport(id, spec as JobSpec, results, sources, (await s.skipped(id)) as Array<{ input: string; reason: string }>), 200, { 'access-control-allow-origin': '*' });
      }
      if (parts.length === 6 && parts[5] === 'transcript') {
        // Windows in order, joined per audio file. ?format=text|marked|json|srt|vtt, ?file= one file.
        const format = (url.searchParams.get('format') ?? 'text') as TranscriptFormat;
        if (!TRANSCRIPT_FORMATS.includes(format)) return fail(400, `format: ${TRANSCRIPT_FORMATS.join(', ')}`);
        const all: WindowResult[] = [];
        for (let after = -1; ;) {
          const page = (await s.results(id, after, 1000)) as Array<WindowResult & { seq: number }>;
          all.push(...page);
          if (page.length < 1000) break;
          after = page[page.length - 1]!.seq;
        }
        const out = renderTranscript(all, format, url.searchParams.get('file') ?? undefined);
        return new Response(out.body, { headers: { 'content-type': out.type, 'access-control-allow-origin': '*' } });
      }
      return fail(404, 'not found');
    }

    // Owner actions
    const who = await access(req, env, owners, siteId);
    if (!who) return fail(401, 'Use an API key for this site, log in as a member of its organization, or verify the domain first.');
    if (who.kind === 'denied') return fail(403, who.error);

    if (req.method === 'GET' && parts.length === 4) return json({ jobs: await s.jobs() });

    if (req.method === 'POST' && parts.length === 4) {
      const r = await body<CreateJobRequest>(req);
      if (!r || typeof r !== 'object') return fail(400, 'body: JSON job request, at most 8 MB');
      if (who.kind === 'owner' && !isFheJob(r.spec ?? {})) {
        const problems = ownerJobProblems(r, who.site.domain);
        if (problems.length) return json({ errors: problems }, 422);
        r.knownAnswers = undefined; // owners can't plant answers; they grow from agreeing results
      }
      // A model we did not pin ourselves is checked against Hugging Face (never trusted from the request).
      if (r.spec && typeof r.spec === 'object' && validateJob(r.spec).ok) {
        const problems = await modelProblems(r.spec);
        if (problems.length) return json({ errors: problems }, 422);
      }
      const out = await s.createJob(siteId, r);
      return 'errors' in out ? json(out, 422) : json(out, 201);
    }

    if (req.method === 'POST' && parts.length === 5 && id === 'from-sitemap') {
      const r = (await body<{ sitemap?: string; name?: string; watchHours?: number }>(req)) ?? {};
      const domain = who.kind === 'owner' ? who.site.domain : (r.sitemap ? new URL(r.sitemap).hostname : '');
      const sitemap = r.sitemap ?? `https://${domain}/sitemap.xml`;
      if (!domain || !isPublicUrl(sitemap)) return fail(400, 'sitemap: a public https URL');
      const spec = structuredClone(embedJob) as unknown as JobSpec;
      spec.name = typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 60) : 'search-index';
      spec.source = { type: 'sitemap', url: sitemap, extract: 'main-text' };
      spec.modes = ['own'];
      const out = await s.createSitemapJob(siteId, spec, sitemap, domain, r.watchHours ?? undefined);
      return 'errors' in out ? json(out, 422) : json(out, 201);
    }

    if (req.method === 'POST' && parts.length === 5 && id === 'prompt') {
      const r = (await body<{ draft?: unknown; template?: string; recipe?: string; sitemap?: string; watchHours?: number }>(req)) ?? {};
      let draft = readDraft(r.draft);
      if (!draft && r.template) draft = PROMPT_TEMPLATES.find(t => t.id === r.template)?.draft ?? null;
      if (!draft && r.recipe && env.DB && who.kind === 'owner') {
        const row = await d1(env.DB).first<{ draft: string }>('SELECT draft FROM recipes WHERE id = ? AND org = ?', r.recipe, who.site.org);
        draft = row ? readDraft(JSON.parse(row.draft)) : null;
      }
      if (!draft) return fail(400, 'Give a draft {name, prompt, output, …}, a template id, or a saved recipe id.');
      const domain = who.kind === 'owner' ? who.site.domain : (r.sitemap ? new URL(r.sitemap).hostname : '');
      const sitemap = r.sitemap ?? `https://${domain}/sitemap.xml`;
      if (!domain || !isPublicUrl(sitemap)) return fail(400, 'sitemap: a public https URL');
      const { spec, errors } = await promptSpecAsync(draft, { type: 'sitemap', url: sitemap, extract: 'main-text' });
      if (errors.length) return json({ errors }, 422);
      spec.modes = ['own', 'exchange'];
      const out = await s.createSitemapJob(siteId, spec, sitemap, domain, r.watchHours ?? undefined);
      return 'errors' in out ? json(out, 422) : json(out, 201);
    }

    if (req.method === 'POST' && parts.length === 5 && id === 'images') {
      // Image presets: alt text (short or detailed), OCR, image embeddings. From the sitemap's pages or a list.
      const r = (await body<ImageJobRequest>(req)) ?? {};
      const domain = who.kind === 'owner' ? who.site.domain : (r.sitemap ? new URL(r.sitemap).hostname : '');
      const plan = planImageJob(r, domain);
      if ('error' in plan) return fail(400, plan.error);
      if (plan.kind === 'list') {
        if (who.kind === 'owner') {
          const problems = ownerJobProblems(plan.job, who.site.domain);
          if (problems.length) return json({ errors: problems }, 422);
        }
        const out = await s.createJob(siteId, plan.job);
        return 'errors' in out ? json(out, 422) : json(out, 201);
      }
      if (!domain || (who.kind === 'owner' && !onDomain(plan.sitemap, domain))) return fail(400, `sitemap: an https URL on ${domain || 'your domain'}`);
      const out = await s.createSitemapJob(siteId, plan.spec, plan.sitemap, domain, undefined, { onlyMissingAlt: plan.onlyMissingAlt });
      return 'errors' in out ? json(out, 422) : json(out, 201);
    }

    if (req.method === 'POST' && parts.length === 5 && id === 'transcribe') {
      const r = (await body<{ language?: string; quality?: string; name?: string; feed?: string; max?: number; files?: Array<{ audio?: string; page?: string; title?: string }> }>(req)) ?? {};
      if (r.quality !== undefined && r.quality !== 'draft' && r.quality !== 'crowd') return fail(400, 'quality: draft or crowd');
      // Any language Whisper supports, by its code (en, zh, hi, es, fr, ar…); English runs on Moonshine.
      const preset = transcribePreset(r.language, r.quality === 'crowd' ? 'crowd' : 'draft');
      if (!preset) return fail(400, 'language: a Whisper language code such as en, zh, hi, es, fr, ar, bn, pt, ru, ur, id, de, ja (GET /v1/transcribe/languages)');
      // A podcast feed on the verified domain: its episodes' audio may be hosted anywhere public.
      let feedAudio = new Set<string>();
      if (typeof r.feed === 'string' && r.feed.trim()) {
        const domain = who.kind === 'owner' ? who.site.domain : '';
        if (!domain) return fail(400, 'feed: only for a verified site');
        const out = await feedEpisodes(r.feed.trim(), domain, Math.min(Math.max(Number(r.max) || 50, 1), 200));
        if ('error' in out) return fail(400, out.error);
        r.files = out.episodes.map((e, n) => ({ audio: e.audio, page: e.page ?? `${r.feed!.trim()}#episode-${n + 1}`, title: e.title }));
        feedAudio = new Set(out.episodes.map(e => e.audio));
      }
      if (!Array.isArray(r.files) || r.files.length === 0) return fail(400, 'files: [{audio, page?, title?}]');
      const spec = preset;
      spec.name = typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 60) : `transcripts-${spec.params?.language ?? 'en'}`;
      spec.source = { type: 'urls', urls: r.files.map(f => String(f.audio ?? '')), extract: 'audio' };
      spec.modes = ['own'];
      const job: CreateJobRequest = { spec, inputs: r.files.map(f => ({ ref: String(f.page || f.audio || ''), input: String(f.audio ?? ''), title: f.title, url: f.page })) };
      if (who.kind === 'owner') {
        const problems = ownerJobProblems(job, who.site.domain, feedAudio);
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

    if (req.method === 'DELETE' && parts.length === 5 && id) {
      const out = await s.deleteJob(id);
      return 'ok' in out ? json({ ok: true }) : fail(out.status, out.error);
    }
    if (req.method === 'POST' && parts.length === 6 && id) {
      const state = ({ pause: 'paused', resume: 'active', cancel: 'cancelled' } as const)[parts[5] as 'pause'];
      if (!state) return fail(404, 'action: pause, resume or cancel');
      return (await s.setJobState(id, state)) ? json({ ok: true }) : fail(409, 'job not found, still preparing, or already finished');
    }
    return fail(404, 'not found');
  },

  /**
   * Cron triggers (wrangler.jsonc): hourly billing (on Mondays at 00:xx UTC, payouts too), and the admin
   * console's daily rollups after midnight UTC.
   */
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    if (controller.cron === '20 0 * * *') { ctx.waitUntil(scheduledRollup(env)); return; } // Nightly publishing to the Internet Archive paused 18 Dec 2026 (owner's call): publishCauses runs only from the admin console.
    const at = new Date(controller.scheduledTime);
    ctx.waitUntil(checkBudget(env, Date.now(), fetch, (subject, text) => notifyAdmins(env, subject, text)).then(r => console.log('budget', JSON.stringify({ ...r, lines: undefined }))));
    ctx.waitUntil(retentionRun(env).then(r => console.log('retention', JSON.stringify(r))));
    ctx.waitUntil(news(env).then(r => console.log('news', JSON.stringify(r))));
    ctx.waitUntil(purgeDeleted(env).then(r => console.log('purge', JSON.stringify(r))));
    ctx.waitUntil(runBilling(env, { payouts: at.getUTCDay() === 1 && at.getUTCHours() === 0 }).then(r => console.log('billing', JSON.stringify(r))));
  }
} satisfies ExportedHandler<Env>;

/** Emails the platform admins (PLATFORM_ADMINS, else PROTECTED_ACCOUNTS: account ids, never addresses in config). */
async function notifyAdmins(env: Env, subject: string, text: string): Promise<boolean> {
  if (!env.DB) return false;
  let sent = false;
  const ids = (env.PLATFORM_ADMINS ?? env.PROTECTED_ACCOUNTS ?? '').split(',').map(x => x.trim()).filter(Boolean);
  for (const id of ids) {
    const row = await d1(env.DB).first<{ email: string }>('SELECT email FROM owners WHERE id = ?', id);
    if (row && await sendEmail(env, row.email, subject, text, `<pre>${text.replace(/[<&]/g, c => c === '<' ? '&lt;' : '&amp;')}</pre>`)) sent = true;
  }
  return sent;
}

/** Hourly: new accounts, websites and first orders, by email to the platform admins (news.ts). */
async function news(env: Env) {
  if (!env.DB) return null;
  const users = (env.PROTECTED_ACCOUNTS ?? '').split(',').map(x => x.trim()).filter(Boolean);
  return sendNews(d1(env.DB), Date.now(), { users, orgs: await ownOrgs(env) }, (subject, text) => notifyAdmins(env, subject, text));
}

// ---- Contributor impact (SPEC §3.1) ----
//   POST   /v1/impact          {keys}  private totals for the keys a browser made on each site
//   POST   /v1/impact/share    {keys}  makes a public page, returns its id
//   DELETE /v1/impact/share    {keys}  removes it
//   GET    /v1/impact/public/:id       totals of a public page
async function marketRoutes(req: Request, env: Env, parts: string[]): Promise<Response> {
  const m = marketDO(env);
  const [, , what, id] = parts; // v1 market what id
  if (!what && req.method === 'GET') {
    const book = await m.book();
    const last = book.last;
    // One market per (task, model): the clearing price per reference hour, in each market's unit.
    const markets = new Map<string, { market: string; model: string; task: string; unit: string; usdPerUnit: number | null; bids: number }>();
    for (const w of await m.openWork()) {
      const i = w.info;
      if (!i) continue;
      const e = markets.get(w.market) ?? { market: w.market, model: i.model.id, task: i.task, ...marketPrices(i as Pick<JobSpec, 'runtime' | 'task' | 'preset' | 'model'>, last), bids: 0 };
      e.bids++;
      markets.set(w.market, e);
    }
    return json({
      interval: 10, fee: book.fee, usdPerReferenceHour: last === null ? null : last / 1e6,
      markets: [...markets.values()],
      // standing: how many of a level's orders are PageWatt's own standing bids (house.ts), said as such.
      book: { bids: book.bids.map(b => ({ market: b.market, usdPerHour: b.price / 1e6, orders: b.n, standing: b.house ?? 0, wantSeconds: b.want === undefined ? null : Math.round(b.want / MILLI) })), asks: book.asks.map(a => ({ usdPerHour: a.price / 1e6, sellers: a.n, forecastSeconds: Math.round(a.supply / MILLI), auto: (a as { auto?: number }).auto ?? 0 })) },
      // Completed leases, newest first, as they happen (the last 40). standing: PageWatt's own order, for which no money is paid.
      latest: book.fills.map(f => ({ at: f.at, market: f.market, referenceSeconds: f.work / MILLI, usd: f.amount / 1e9, usdPerHour: f.price / 1e6, standing: f.own, by: f.by })),
      // PageWatt's own sites that sell: pages anyone can open to take part as a reader.
      // usdPerHour: the price the page asks now (automatic prices follow the market: auto).
      places: book.places.map(p => ({ ...OWN_PAGES[p.site]!, usdPerHour: p.reserve / 1e6, auto: (p as { auto?: boolean }).auto ?? false })),
      recent: book.recent.map(r => ({ interval: r.n, usdPerHour: r.price === null ? null : r.price / 1e6, tradedSeconds: r.volume / MILLI, demandSeconds: r.demand / MILLI, supplySeconds: r.supply / MILLI })),
      last24h: { referenceHours: book.day.work / 3.6e6, usd: book.day.amount / 1e9 },
      // Real trades, one row per hour and market (from the sales that become signed receipts), newest first.
      trades: book.trades.map(t => ({ hour: t.hour * 1000, market: t.market, referenceSeconds: t.work / MILLI, usd: t.amount / 1e9, usdPerHour: t.price / 1e6 }))
    }, 200, { 'cache-control': 'public, max-age=5' });
  }
  if (what === 'history' && req.method === 'GET') {
    // The market charts: accepted work per period over all markets.
    const range = new URL(req.url).searchParams.get('range') ?? '7d';
    if (!Object.hasOwn(RANGES, range)) return fail(400, `range: ${Object.keys(RANGES).join(', ')}`);
    const h = await m.history(range as Range), last = (await m.book()).last ?? null;
    return json({
      range, from: h.from * 1000, stepSeconds: h.step,
      // Price candles (since 22 December 2026), and the price of the last completed lease.
      // (absent for a moment after a deploy, while the market object still runs the previous version)
      candleSeconds: h.candles?.step ?? null,
      candles: (h.candles?.points ?? []).map(c => ({ at: c.at * 1000, open: c.open / 1e6, high: c.high / 1e6, low: c.low / 1e6, close: c.close / 1e6, referenceSeconds: c.work / MILLI })),
      lastUsdPerHour: last === null ? null : last / 1e6,
      // The price before the period shown: periods without trades are drawn at the last price.
      priorUsdPerHour: h.candles?.before == null ? null : h.candles.before / 1e6,
      points: h.points.map(p => ({
        at: p.at * 1000, referenceSeconds: p.work / MILLI, usd: p.amount / 1e9, usdPerHour: p.price / 1e6, minUsdPerHour: p.lo / 1e6, maxUsdPerHour: p.hi / 1e6,
        tasks: Object.fromEntries(Object.entries(p.tasks).map(([k, v]) => [k, v / MILLI])), computers: p.computers / MILLI, readers: (p.work - p.computers) / MILLI
      }))
    }, 200, { 'cache-control': `public, max-age=${range === '1d' ? 10 : 30}` });
  }
  if (what === 'key' && req.method === 'GET') {
    if (!env.RECEIPT_KEY) return fail(501, 'receipts are not signed on this platform');
    const { kty, crv, x, kid } = JSON.parse(env.RECEIPT_KEY) as JsonWebKey & { kid?: string };
    return json({ kty, crv, x, kid, use: 'sig', alg: 'EdDSA', key_ops: ['verify'] }, 200, { 'cache-control': 'public, max-age=3600' });
  }
  if (what === 'bids' && id && req.method === 'GET') {
    const b = await m.bid(id);
    return b ? json(b) : fail(404, 'bid not found');
  }
  // Placing and cancelling bids: admin only until buyer accounts and review exist (M5 part 2).
  const bearer = (req.headers.get('authorization') ?? '').replace(/^Bearer /, '');
  if (!env.ADMIN_TOKEN || !(await sameSecret(bearer, env.ADMIN_TOKEN))) return fail(401, 'admin token required');
  if (what === 'bids' && !id && req.method === 'GET') return json({ bids: await m.openWork() });
  if (what === 'bids' && !id && req.method === 'POST') {
    const r = await body<{ site?: string; job?: string; owner?: string; usdPerUnit?: number; usdPerHour?: number; budgetUsd?: number; deadline?: string }>(req);
    if (!r || typeof r.site !== 'string' || !SITE_ID.test(r.site) || typeof r.job !== 'string') return fail(400, 'site and job are required');
    const spec = await queue(env, r.site).spec(r.job);
    if (!spec) return fail(404, 'job not found');
    const seconds = unitSeconds(spec);
    if (seconds === null) return fail(422, 'This model has no reference speed yet, so it cannot be traded.');
    const price = typeof r.usdPerHour === 'number' ? Math.round(r.usdPerHour * 1e6) : typeof r.usdPerUnit === 'number' ? hourFromPerUnit(r.usdPerUnit, seconds) : NaN;
    if (!(price > 0)) return fail(400, 'usdPerUnit (per market unit) or usdPerHour (per reference hour): a positive price');
    if (typeof r.budgetUsd !== 'number' || !(r.budgetUsd > 0) || r.budgetUsd > 10_000) return fail(400, 'budgetUsd: 0 to 10,000');
    const deadline = r.deadline ? Date.parse(r.deadline) : null;
    if (deadline !== null && !(deadline > Date.now())) return fail(400, 'deadline: a future ISO date');
    const bid = await m.placeBid({
      owner: r.owner ?? 'admin', site: r.site, job: r.job, market: marketId(spec), price, budget: Math.round(r.budgetUsd * 1e9), deadline,
      info: { runtime: spec.runtime, task: spec.task, preset: spec.preset, model: { id: spec.model.id, sha256: spec.model.sha256, dtype: spec.model.dtype, bytes: spec.model.bytes } }
    });
    return json({ id: bid, usdPerHour: price / 1e6, ...marketPrices(spec, price) }, 201);
  }
  // Platform-run sites (the demo) have no owner to set a reserve in the dashboard.
  if (what === 'sellers' && id && SITE_ID.test(id) && req.method === 'PUT') {
    const reserve = (await body<{ usdPerHour?: number | null }>(req))?.usdPerHour;
    if (reserve !== null && (typeof reserve !== 'number' || !(reserve > 0))) return fail(400, 'usdPerHour: a positive price, or null');
    await m.setSeller(id, reserve === null ? null : Math.round(reserve * 1e6));
    if (reserve !== null) await syncSeller(env, id);
    sellCache.delete(id);
    return json({ ok: true, site: id, usdPerHour: reserve });
  }
  // The platform fee (a fraction of each sale, 0 to MAX_MARKET_FEE): PUT /v1/market/fee {fee}
  if (what === 'fee' && req.method === 'PUT') {
    const fee = (await body<{ fee?: number }>(req))?.fee;
    if (typeof fee !== 'number' || !(await m.setFee(fee))) return fail(400, 'fee: a fraction from 0 to 0.2 (0.001 = 0.1%)');
    return json({ ok: true, fee });
  }
  if (what === 'bids' && id && req.method === 'DELETE') return (await m.cancelBid(id)) ? json({ ok: true }) : fail(404, 'no open bid with that id');
  return fail(404, 'not found');
}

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
