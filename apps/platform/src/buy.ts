// Buyer routes (SPEC §8.1, M5 part 2).
//
// Signed orders (the signature is the authentication; no session or API key needed):
//   POST /v1/buy/orders          {order, signature}   order = the exact JSON text that was signed
//   GET  /v1/buy/orders/:id      an order's state, spend, progress and receipts (the id is the capability)
//   GET  /v1/buy/orders/:id/results[?after=&limit=|?format=jsonl]   its results, paged or as JSON Lines
//   POST /v1/buy/quote           {job, inputs? | from?, usdPerHour?} → work, market price, capacity, estimated cost and time
//   GET  /v1/buy/presets         job templates buyers can start from, with their market unit and price
// Buyer account of the session's current organization (dashboard session):
//   GET  /v1/me/buyer            profile, keys, orders                                       org.view
//   POST /v1/me/buyer            {name} become a buyer                                       market.spend
//   POST /v1/me/buyer/keys       {x, label} register a public key;  DELETE /v1/me/buyer/keys/:kid  market.spend
//   POST /v1/me/buyer/orders/:id/cancel                                                      market.spend
// The buyer profile, keys and orders belong to the organization (their "owner" column holds its id).
// Admin (admin token): review queue and kill switches
//   GET  /v1/admin/review        orders waiting for review, with their checks and a sample of inputs
//   GET  /v1/admin/buyers        PUT /v1/admin/buyers/:owner {state: new|trusted|blocked} (blocked kills their orders)
//   POST /v1/admin/orders/:id/(approve|reject|kill) {note?}

import { marketId, perUnitFromHour, referenceSpeed, sourceProblems, taskPrice, unitSeconds, validateJob, verifyOrder, workUnit, type JobSpec, type BuyOrder, type OrderSource } from '@pagewatt/spec';
import embedJob from '../../../packages/spec/examples/embed-minilm.job.json';
import { marketTranscribePresets } from './transcribe-presets.ts';
import crowdEn from '../../../packages/spec/examples/transcribe-crowd-en.job.json';
import { IMAGE_PRESETS } from './images.ts';
import { BUDGET_LIMIT, MAX_ORDER_INPUTS, Buyers, checkOrder, fetchPage, type Buyer, type FetchPage, type OrderRow, type OrderState } from './buyers.ts';
import { body, fail, json, sameSecret, type Env } from './http.ts';
import { d1 } from './db.ts';
import { can, currentMember, denied } from './iam.ts';
import { audit } from './org-routes.ts';
import { syncOwnPayer } from './direct-routes.ts';
import { payProblem } from './pay.ts';
import { promptSpec } from './prompts.ts';
import { modelProblems } from './models.ts';
import { PROMPT_TEMPLATES } from '@pagewatt/spec';
import type { Owners } from './owners.ts';

const queue = (env: Env, id: string) => env.SITES.get(env.SITES.idFromName(id));
const marketDO = (env: Env) => env.MARKET.get(env.MARKET.idFromName('global'));

const PRESETS: Array<{ id: string; label: string; job: JobSpec }> = [
  { id: 'embed', label: 'Search embeddings (text, MiniLM)', job: embedJob as unknown as JobSpec },
  // One per measured language (bench/RESULTS.md, "Languages"); other languages run on a site's own traffic only.
  ...marketTranscribePresets(),
  // Prompt over pages (preset "generate"): the built-in templates; the console lets buyers write their own prompt.
  ...PROMPT_TEMPLATES.map(t => ({ id: `prompt-${t.id}`, label: `Prompt: ${t.label} (Qwen2.5 0.5B, 1.5B on devices that fit)`, job: promptSpec(t.draft, { type: 'urls', urls: ['https://example.org/'] }).spec })),
  { id: 'alt-text', label: 'Alt text, short captions for public images (Florence-2)', job: IMAGE_PRESETS['alt-text']! },
  { id: 'alt-text-detailed', label: 'Alt text, detailed descriptions of public images (Florence-2)', job: IMAGE_PRESETS['alt-text-detailed']! },
  { id: 'ocr', label: 'OCR, text of public scanned pages (Florence-2)', job: IMAGE_PRESETS.ocr! },
  { id: 'image-embed', label: 'Image embeddings for visual search (CLIP)', job: IMAGE_PRESETS['image-embed']! },
  // Three browsers per window vote: priced at three times the work of one transcript (crowdFactor).
  { id: 'transcribe-en-crowd', label: 'Crowd-verified transcription, English (3 browsers vote, word confidence)', job: crowdEn as unknown as JobSpec }
];

const isAdmin = async (req: Request, env: Env) =>
  !!env.ADMIN_TOKEN && (await sameSecret((req.headers.get('authorization') ?? '').replace(/^Bearer /, ''), env.ADMIN_TOKEN));

/** What the market sees of an order's job. */
const bidInfo = (spec: JobSpec) => ({ runtime: spec.runtime, task: spec.task, preset: spec.preset, model: { id: spec.model.id, sha256: spec.model.sha256, dtype: spec.model.dtype, bytes: spec.model.bytes }, ...(spec.devices === 'computers' ? { devices: 'computers' as const } : {}) });

async function placeBid(env: Env, o: OrderRow, buyer: Buyer): Promise<string | null> {
  const spec = await queue(env, buyer.site).spec(o.job);
  if (!spec) return null;
  await queue(env, buyer.site).setJobState(o.job, 'active');
  await syncOwnPayer(env, o.owner);
  return marketDO(env).placeBid({ owner: `buyer:${o.owner}`, payer: o.owner, site: buyer.site, job: o.job, market: o.market, price: o.price, min: (JSON.parse(o.checks) as { min?: number }).min ?? null, budget: o.budget, deadline: o.deadline, info: bidInfo(spec) });
}

/** Stops an order: its bid (if any) and its job. */
async function stopOrder(env: Env, buyers: Buyers, o: OrderRow, state: OrderState, note?: string) {
  const b = await buyers.buyer(o.owner);
  if (o.bid) await marketDO(env).cancelBid(o.bid);
  if (b) await queue(env, b.site).setJobState(o.job, 'cancelled');
  await buyers.decide(o.id, state, { note: note ?? null });
}

/** An order for its buyer (or anyone holding its id): state, spend, progress, receipts. */
async function orderView(env: Env, buyers: Buyers, o: OrderRow, full = false) {
  const buyer = await buyers.buyer(o.owner);
  const [bid, status] = await Promise.all([
    o.bid ? marketDO(env).bid(o.bid) : Promise.resolve(null),
    buyer ? queue(env, buyer.site).status(o.job) : Promise.resolve(null)
  ]);
  const checks = JSON.parse(o.checks) as { flags: string[]; pages: unknown[]; personalData: unknown[]; min?: number };
  return {
    id: o.id, name: o.name, state: o.state, note: o.note, created: o.created, decided: o.decided,
    market: o.market, usdPerHour: o.price / 1e6, minUsdPerHour: checks.min === undefined ? null : checks.min / 1e6, nowUsdPerHour: bid && bid.state === 'open' ? bid.now / 1e6 : null, budgetUsd: o.budget / 1e9, deadline: o.deadline, inputs: o.inputs,
    bid: bid ? { id: bid.id, state: bid.state, spentUsd: bid.spent / 1e9 } : null,
    job: { site: buyer?.site, id: o.job, status, results: buyer ? `/v1/sites/${buyer.site}/jobs/${o.job}/results` : null },
    flags: checks.flags,
    receipts: bid?.receipts ?? [],
    ...(full ? { checks, sample: JSON.parse(o.sample) } : {})
  };
}

export async function buyRoutes(req: Request, env: Env, owners: Owners, parts: string[], fetchText: FetchPage = fetchPage): Promise<Response> {
  if (!env.DB) return fail(501, 'Buying is not enabled on this platform.');
  const buyers = new Buyers(d1(env.DB));
  const [, area, what, id, action] = parts;

  // ---- Signed orders ----
  if (area === 'buy') {
    if (what === 'presets' && req.method === 'GET') {
      const book = await marketDO(env).book();
      const last = book.last;
      return json({
        presets: PRESETS.map(p => {
          const s = unitSeconds(p.job);
          return { id: p.id, label: p.label, job: p.job, market: marketId(p.job), unit: workUnit(p.job).marketUnitLabel, unitSeconds: s,
            lastUsdPerUnit: s === null || last === null ? null : perUnitFromHour(last, s) };
        }),
        lastUsdPerHour: last === null ? null : last / 1e6
      }, 200, { 'cache-control': 'public, max-age=30' });
    }
    if (what === 'quote' && !id && req.method === 'POST') {
      // Before signing: the work, the price, the capacity on sale at that price, and what it would cost and take.
      const r = await body<{ job?: JobSpec; inputs?: Array<{ input: string }>; from?: OrderSource; usdPerHour?: number }>(req);
      if (!r?.job) return fail(400, 'Send {job, inputs? or from?, usdPerHour?}.');
      const v = validateJob(r.job);
      if (!v.ok) return json({ errors: v.errors.map(e => `job.${e}`) }, 422);
      if (r.from) { const p = sourceProblems(r.from); if (p.length) return json({ errors: p }, 422); }
      const ref = referenceSpeed(r.job);
      if (!ref) return json({ errors: ["job.model: no measured reference speed yet, so it can't be traded"] }, 422);
      const book = await marketDO(env).book();
      const last = book.last === null ? null : book.last / 1e6;
      const price = typeof r.usdPerHour === 'number' && r.usdPerHour > 0 ? r.usdPerHour : last;
      // Capacity: sellers' supply forecast (reference milliseconds per 10 s auction) at or below the price.
      const perInterval = price === null ? 0 : book.asks.filter(a => a.price / 1e6 <= price).reduce((s, a) => s + a.supply, 0);
      const capacityPerHour = perInterval / 1000 * 360;
      const inputs = Array.isArray(r.inputs) ? r.inputs.slice(0, MAX_ORDER_INPUTS) : [];
      const workSeconds = r.from ? null : inputs.reduce((s, x) => s + (taskPrice(r.job!, String(x?.input ?? '')) ?? 0), 0) / 1000;
      const seconds = unitSeconds(r.job);
      return json({
        market: marketId(r.job), unit: workUnit(r.job).marketUnitLabel, unitReferenceSeconds: seconds, measured: !ref.estimated,
        lastUsdPerHour: last, usdPerHour: price, usdPerUnit: price === null || seconds === null ? null : perUnitFromHour(Math.round(price * 1e6), seconds),
        sellers: book.asks.filter(a => price !== null && a.price / 1e6 <= price).reduce((s, a) => s + a.n, 0),
        capacityReferenceHoursPerHour: Math.round(capacityPerHour / 36) / 100,
        work: workSeconds === null ? null : { inputs: inputs.length, referenceHours: workSeconds / 3600 },
        estimate: workSeconds === null || price === null ? null : {
          costUsd: Math.round(workSeconds / 3600 * price * 1e6) / 1e6,
          hours: capacityPerHour > 0 ? Math.round(workSeconds / capacityPerHour * 100) / 100 : null
        },
        note: [r.from ? 'The work of a source is known once its pages are read: the order reports it as the crawl goes.' : '',
          capacityPerHour > 0 ? '' : 'No idle capacity on sale at this price right now: the order waits until sellers have visitors.',
          'Capacity is a forecast from recent idle requests; it varies through the day.'].filter(Boolean)
      }, 200, { 'cache-control': 'no-store' });
    }
    if (what === 'orders' && id && action === 'results' && req.method === 'GET') {
      // The order's results (the id is the capability): pages of {seq, ref, output, verified}, or all as JSON Lines.
      const o = await buyers.order(id);
      const b = o ? await buyers.buyer(o.owner) : null;
      if (!o || !b) return fail(404, 'order not found');
      const q = queue(env, b.site), url = new URL(req.url);
      if (url.searchParams.get('format') === 'jsonl') {
        const lines: string[] = [];
        for (let after = -1; lines.length < 200_000;) {
          const page = (await q.results(o.job, after, 1000)) as Array<{ seq: number }>;
          for (const r of page) lines.push(JSON.stringify(r));
          if (page.length < 1000) break;
          after = page[page.length - 1]!.seq;
        }
        return new Response(lines.join('\n') + (lines.length ? '\n' : ''), { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'content-disposition': `attachment; filename="pagewatt-${o.id}.jsonl"`, 'access-control-allow-origin': '*' } });
      }
      const after = Number(url.searchParams.get('after') ?? -1), limit = Number(url.searchParams.get('limit') ?? 500);
      if (!Number.isInteger(after) || !Number.isInteger(limit) || limit < 1) return fail(400, 'after/limit: integers');
      const results = (await q.results(o.job, after, Math.min(limit, 1000))) as Array<{ seq: number }>;
      const status = (await q.status(o.job)) as { state: string } | null;
      return json({ results, next: results.length ? results[results.length - 1]!.seq : after, finished: !!status && ['done', 'cancelled', 'failed'].includes(status.state) });
    }
    if (what === 'orders' && id && !action && req.method === 'GET') {
      const o = await buyers.order(id);
      return o ? json(await orderView(env, buyers, o)) : fail(404, 'order not found');
    }
    if (what === 'orders' && !id && req.method === 'POST') {
      const r = await body<{ order?: string; signature?: string }>(req);
      if (!r || typeof r.order !== 'string' || typeof r.signature !== 'string') return fail(400, 'Send {order: "<the signed JSON text>", signature: "<base64url>"}.');
      let o: BuyOrder;
      try { o = JSON.parse(r.order) as BuyOrder; } catch { return fail(400, 'order: not valid JSON'); }
      const key = typeof o?.kid === 'string' ? await buyers.key(o.kid) : null;
      if (!key) return fail(401, 'kid: no registered key with this id (register its public half in the dashboard, Buy compute)');
      if (!(await verifyOrder({ order: r.order, signature: r.signature }, key.x))) return fail(401, 'The signature does not match this order and key.');
      const buyer = await buyers.buyer(key.owner);
      if (!buyer || buyer.state === 'blocked') return fail(403, 'This buyer account cannot place orders.');
      if (await buyers.seen(r.order)) return fail(409, 'This signed order was already sent.');
      const unpaid = await payProblem(env, buyer.owner);
      if (unpaid) return fail(402, unpaid);

      const checks = await checkOrder(o, buyer.state, Date.now(), fetchText);
      // Any Hugging Face model: checked against Hugging Face (hashes, custom code, license for paid work).
      if (!checks.errors.length) checks.errors.push(...await modelProblems({ ...o.job, modes: ['market'] }));
      if (!checks.errors.length && referenceSpeed(o.job)?.estimated) checks.flags.push('model speed is estimated from early tasks, not measured');
      if (buyer.state !== 'trusted' && (await buyers.openBudget(buyer.owner)) + o.bid.budgetUsd * 1e9 > BUDGET_LIMIT.new * 1e9)
        checks.errors.push(`bid.budgetUsd: orders open in review or live may total at most $${BUDGET_LIMIT.new} until your account is trusted`);
      if (checks.errors.length || checks.price === null) return json({ errors: checks.errors.slice(0, 20) }, 422);

      // The job is created now (its inputs are kept there) but runs only once a bid is placed.
      const spec: JobSpec = { ...o.job, modes: ['market'] };
      // Inputs listed in the order, or read by the platform from its source (sitemap, URLs, list file).
      const created = o.from ? await queue(env, buyer.site).createSourceJob(buyer.site, spec, o.from)
        : await queue(env, buyer.site).createJob(buyer.site, { spec, inputs: o.inputs });
      if ('errors' in created) return json(created, 422);
      await queue(env, buyer.site).setJobState(created.id, 'paused');
      const review = buyer.state !== 'trusted' || checks.flags.length > 0;
      const row: OrderRow & { text: string } = {
        id: crypto.randomUUID(), owner: buyer.owner, kid: key.kid, sha256: '', signature: r.signature, text: r.order, job: created.id, bid: null,
        market: marketId(spec), name: spec.name, price: checks.price, budget: Math.round(o.bid.budgetUsd * 1e9),
        deadline: o.bid.deadline ? Date.parse(o.bid.deadline) : null, inputs: o.from ? 0 : o.inputs.length, state: review ? 'review' : 'live',
        checks: JSON.stringify({ flags: checks.flags, pages: checks.pages, personalData: checks.personalData, ...(checks.min ? { min: checks.min } : {}) }),
        sample: JSON.stringify(o.from ? [{ ref: 'from', input: JSON.stringify(o.from).slice(0, 400) }] : o.inputs.slice(0, 5).map(x => ({ ref: x.ref, input: x.input.slice(0, 400) }))),
        note: null, created: 0, decided: null
      };
      if (!(await buyers.addOrder(row))) {
        await queue(env, buyer.site).setJobState(created.id, 'cancelled');
        return fail(409, 'This signed order was already sent.');
      }
      if (!review) {
        const bid = await placeBid(env, row, buyer);
        await buyers.decide(row.id, 'live', { bid });
      }
      return json({
        id: row.id, state: row.state, job: created.id, flags: checks.flags,
        message: review ? (buyer.state === 'trusted' ? 'Waiting for review: something was flagged.' : 'Waiting for review: first orders of a new buyer are checked by a person.') : 'Live: your bid is in the market.'
      }, 201);
    }
    return fail(404, 'not found');
  }

  // ---- Buyer account ----
  if (area === 'me') {
    const member = await currentMember(req, owners);
    if (!member) return fail(401, 'Log in first.');
    const action = req.method === 'GET' ? 'org.view' : 'market.spend';
    if (!can(member, action)) return fail(403, denied(action));
    const owner = { id: member.org }; // the organization buys
    const log = (what: string, target: string, detail?: string) => audit(env, req, member, what, target, detail);
    // parts: v1 me buyer [what] [id] [action]
    const sub = parts[3], ref = parts[4], act = parts[5];
    const buyer = await buyers.buyer(owner.id);
    if (!sub && req.method === 'GET') {
      if (!buyer) return json({ buyer: null });
      const orders = await buyers.orders(owner.id, 50);
      return json({
        payProblem: await payProblem(env, owner.id),
        buyer: { name: buyer.name, state: buyer.state, site: buyer.site, created: buyer.created },
        limits: { openBudgetUsd: (await buyers.openBudget(owner.id)) / 1e9, maxOpenUsd: buyer.state === 'trusted' ? null : BUDGET_LIMIT.new, maxOrderUsd: BUDGET_LIMIT[buyer.state === 'trusted' ? 'trusted' : 'new'] },
        keys: (await buyers.keys(owner.id)).map(k => ({ kid: k.kid, label: k.label, created: k.created, revoked: k.revoked })),
        orders: await Promise.all(orders.map(o => orderView(env, buyers, o)))
      });
    }
    if (!sub && req.method === 'POST') {
      const out = await buyers.create(owner.id, (await body<{ name?: string }>(req))?.name);
      if ('error' in out) return fail(400, out.error);
      await log('buyer.create', out.name);
      return json({ ok: true }, 201);
    }
    if (!buyer) return fail(404, 'Become a buyer first.');
    if (sub === 'keys' && !ref && req.method === 'POST') {
      const r = await body<{ x?: string; label?: string }>(req);
      const out = await buyers.addKey(owner.id, r?.x, r?.label);
      if ('error' in out) return fail(400, out.error);
      await log('buyer.key.add', out.kid, r?.label);
      return json(out, 201);
    }
    if (sub === 'keys' && ref && req.method === 'DELETE') {
      await buyers.revokeKey(owner.id, ref);
      await log('buyer.key.revoke', ref);
      return json({ ok: true });
    }
    if (sub === 'orders' && ref && act === 'cancel' && req.method === 'POST') {
      const o = await buyers.order(ref);
      if (!o || o.owner !== owner.id) return fail(404, 'order not found');
      if (o.state !== 'review' && o.state !== 'live') return fail(409, 'This order is already closed.');
      await stopOrder(env, buyers, o, 'cancelled');
      await log('order.cancel', o.name, o.id);
      return json({ ok: true });
    }
    if (sub === 'orders' && ref && !act && req.method === 'GET') {
      const o = await buyers.order(ref);
      return o && o.owner === owner.id ? json(await orderView(env, buyers, o, true)) : fail(404, 'order not found');
    }
    return fail(404, 'not found');
  }

  // ---- Admin: review queue and kill switches ----
  if (!(await isAdmin(req, env))) return fail(401, 'admin token required');
  if (what === 'review' && req.method === 'GET')
    return json({ orders: await Promise.all((await buyers.inState('review')).map(async o => ({ buyer: { name: o.buyer, email: o.email, state: o.buyerState, owner: o.owner }, ...(await orderView(env, buyers, o, true)) }))) });
  if (what === 'buyers' && !id && req.method === 'GET') return json({ buyers: await buyers.all() });
  if (what === 'buyers' && id && req.method === 'PUT') {
    const state = (await body<{ state?: string }>(req))?.state;
    if (state !== 'new' && state !== 'trusted' && state !== 'blocked') return fail(400, 'state: new, trusted or blocked');
    if (!(await buyers.buyer(id))) return fail(404, 'buyer not found');
    await buyers.setState(id, state);
    let killed = 0;
    if (state === 'blocked') for (const o of await buyers.orders(id, 1000)) if (o.state === 'review' || o.state === 'live') { await stopOrder(env, buyers, o, 'killed', 'buyer blocked'); killed++; }
    return json({ ok: true, state, killed });
  }
  if (what === 'orders' && id && action) {
    const o = await buyers.order(id);
    if (!o) return fail(404, 'order not found');
    const note = (await body<{ note?: string }>(req))?.note?.slice(0, 500);
    if (action === 'approve' && req.method === 'POST') {
      if (o.state !== 'review') return fail(409, `The order is ${o.state}, not waiting for review.`);
      const buyer = await buyers.buyer(o.owner);
      if (!buyer || buyer.state === 'blocked') return fail(409, 'The buyer is blocked.');
      const unpaid = await payProblem(env, buyer.owner);
      if (unpaid) return fail(409, `The buyer cannot pay yet: ${unpaid}`);
      const bid = await placeBid(env, o, buyer);
      if (!bid) return fail(409, 'The job is gone.');
      await buyers.decide(o.id, 'live', { bid, note });
      return json({ ok: true, state: 'live', bid });
    }
    if ((action === 'reject' || action === 'kill') && req.method === 'POST') {
      if (action === 'reject' && o.state !== 'review') return fail(409, `The order is ${o.state}, not waiting for review.`);
      if (o.state !== 'review' && o.state !== 'live') return fail(409, 'The order is already closed.');
      await stopOrder(env, buyers, o, action === 'reject' ? 'rejected' : 'killed', note);
      return json({ ok: true, state: action === 'reject' ? 'rejected' : 'killed' });
    }
  }
  return fail(404, 'not found');
}
