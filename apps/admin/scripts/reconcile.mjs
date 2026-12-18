// M6 gate: every number on the admin console against D1 (own SQL) and Stripe (test mode, listed directly).
// Reads ADMIN_TOKEN and STRIPE_SECRET_KEY from apps/platform/.prod.vars without printing them.
// Run: node apps/admin/scripts/reconcile.mjs (from anywhere). Exits 1 on a mismatch.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PLATFORM = fileURLToPath(new URL('../../platform/', import.meta.url));
const WRANGLER = fileURLToPath(new URL('../../../node_modules/wrangler/bin/wrangler.js', import.meta.url));

const vars = Object.fromEntries(readFileSync(PLATFORM + '.prod.vars', 'utf8').split(/\r?\n/).filter(l => /^[A-Z_]+=/.test(l)).map(l => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1).replace(/^"|"$/g, '')]; }));
const API = 'https://api.pagewatt.com/v1/admin';
const admin = async p => { const r = await fetch(API + p, { headers: { authorization: `Bearer ${vars.ADMIN_TOKEN}` } }); if (!r.ok) throw new Error(`${p}: ${r.status} ${await r.text()}`); return r.json(); };
if (!vars.STRIPE_SECRET_KEY?.startsWith('sk_test_')) throw new Error('Stripe key is not a test key: stopping.');
const stripeAll = async (path, params = '') => {
  const out = []; let after = '';
  for (;;) {
    const r = await fetch(`https://api.stripe.com/v1/${path}?limit=100${params}${after}`, { headers: { authorization: `Bearer ${vars.STRIPE_SECRET_KEY}` } });
    const j = await r.json(); if (j.error) throw new Error(`${path}: ${j.error.message}`);
    out.push(...j.data); if (!j.has_more) return out; after = `&starting_after=${j.data[j.data.length - 1].id}`;
  }
};
const d1 = sqls => {
  // wrangler's own script through node: no shell, so the SQL needs no quoting.
  const raw = execFileSync(process.execPath, [WRANGLER, 'd1', 'execute', 'pagewatt', '--remote', '--json', '--command', sqls.join(';\n')], { cwd: PLATFORM, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64e6 });
  return JSON.parse(raw.slice(raw.indexOf('['))).map(r => r.results);
};

const rows = [];
const check = (area, what, console_, independent, tol = 1e-6) => {
  const a = Number(console_ ?? 0), b = Number(independent ?? 0);
  const ok = Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));
  rows.push({ area, what, console: +a.toFixed(6), independent: +b.toFixed(6), ok: ok ? 'ok' : 'MISMATCH' });
};
const note = (area, what, text) => rows.push({ area, what, console: '', independent: text, ok: 'note' });

const today = new Date().toISOString().slice(0, 10);
const since14 = new Date(Date.now() - 13 * 864e5).toISOString().slice(0, 10);
const d6 = new Date(Date.now() - 6 * 864e5).toISOString().slice(0, 10);
const [ov, work, net, mkt, hist, money, rec] = await Promise.all(['/overview', '/work?days=14', '/network', '/market', '/history?days=400', '/money', '/money/reconcile'].map(admin));

const [capToday, contrib, cap14, sites, buyers, review, usage, charges, transfers, owners, rollups, ledger, capAll, active, fleetCap] = d1([
  `SELECT kind, SUM(tasks) t, SUM(milli) m FROM capacity WHERE day = '${today}' GROUP BY kind`,
  `SELECT COUNT(DISTINCT who) u, SUM(visits) v FROM contributions WHERE day = '${today}' AND mode != 'cause'`,
  `SELECT kind, SUM(tasks) t, SUM(milli) m FROM capacity WHERE day >= '${since14}' GROUP BY kind`,
  `SELECT COUNT(*) total, SUM(verified) verified FROM sites`,
  `SELECT state, COUNT(*) n FROM buyers GROUP BY state`,
  `SELECT COUNT(*) n FROM orders WHERE state = 'review'`,
  `SELECT SUM(amount) a, SUM(fee) f, SUM(work) w, COUNT(*) n, MAX(hour) h FROM usage`,
  `SELECT id, payer, cents, refunded, state, stripe_id FROM charges`,
  `SELECT id, payee, cents, state, stripe_id FROM transfers`,
  `SELECT id, stripe_customer, stripe_account FROM owners`,
  `SELECT day, metric, dim, value FROM daily_rollup WHERE metric IN ('tasks','seconds') ORDER BY day`,
  `SELECT SUM(amount) total, COUNT(DISTINCT txn) txns FROM ledger`,
  `SELECT day, kind, SUM(tasks) t, SUM(milli) m FROM capacity WHERE kind IN ('own','bought','market','platform') GROUP BY day, kind`,
  `SELECT COUNT(DISTINCT CASE WHEN day >= '${today}' THEN site END) d1, COUNT(DISTINCT CASE WHEN day >= '${d6}' THEN site END) d7 FROM capacity WHERE day >= '${d6}' AND kind IN ('own','earned','platform','sold')`,
  `SELECT SUM(tasks) t FROM capacity WHERE kind = 'market' AND site LIKE 'fleet-%'`
]);
const k = (list, kind) => list.find(r => r.kind === kind) ?? { t: 0, m: 0 };

// ---- Overview: today ----
for (const [mode, kind] of [['own', 'own'], ['exchange', 'bought'], ['market', 'market'], ['platform', 'platform']]) {
  check('overview', `today ${mode} tasks`, ov.today.byMode[mode].tasks, k(capToday, kind).t);
  check('overview', `today ${mode} seconds`, ov.today.byMode[mode].seconds, k(capToday, kind).m / 1000);
}
check('overview', 'today tasks (sum of modes)', ov.today.tasks, ['own', 'bought', 'market', 'platform'].reduce((s, x) => s + k(capToday, x).t, 0));
check('overview', 'contributors today (unique keys)', ov.contributors.unique, contrib[0].u);
check('overview', 'visits with work today', ov.contributors.visits, contrib[0].v);
check('overview', 'orders waiting for review', ov.reviewWaiting, review[0].n);

// ---- Work: 14 days ----
const sumMode = m => work.byDay.reduce((s, d) => s + d.byMode[m].tasks, 0);
for (const [mode, kind] of [['own', 'own'], ['exchange', 'bought'], ['market', 'market'], ['platform', 'platform']]) check('work', `14 d ${mode} tasks`, sumMode(mode), k(cap14, kind).t);

// ---- Network ----
check('network', 'sites total', net.sites.total, sites[0].total);
check('network', 'sites verified', net.sites.verified, sites[0].verified);
check('network', 'active sites today', net.sites.active.d1, active[0].d1);
check('network', 'active sites 7 d', net.sites.active.d7, active[0].d7);
for (const b of buyers) check('network', `buyers ${b.state}`, net.buyers[b.state], b.n);

// ---- History: rollups against capacity recomputed per past day ----
const capDay = new Map();
for (const r of capAll) { const d = capDay.get(r.day) ?? { t: 0, m: 0 }; d.t += r.t; d.m += r.m; capDay.set(r.day, d); }
let histBad = 0, histDays = 0;
for (const row of hist.rows) {
  if (row.day >= today) continue;
  histDays++;
  const c = capDay.get(row.day) ?? { t: 0, m: 0 };
  if (Number(row.tasks ?? 0) !== c.t || Math.abs(Number(row.seconds ?? 0) - c.m / 1000) > 0.01) { histBad++; note('history', row.day, `rollup ${row.tasks} tasks / ${row.seconds} s, capacity now ${c.t} / ${c.m / 1000}`); }
}
check('history', `rolled-up days matching capacity (${histDays} days)`, histDays - histBad, histDays);

// ---- Market: the market's own records against the usage imported to D1 (billing) ----
const lastHourMs = usage[0].h ? usage[0].h * 1000 : 0;
const doUpTo = mkt.hours.filter(h => h.hour <= lastHourMs);
check('market', 'GMV in imported hours (USD)', doUpTo.reduce((s, h) => s + h.usd, 0), usage[0].a / 1e9, 1e-6);
check('market', 'fees in imported hours (USD)', doUpTo.reduce((s, h) => s + h.feeUsd, 0), usage[0].f / 1e9, 1e-6);
check('market', 'work in imported hours (ref s)', doUpTo.reduce((s, h) => s + h.referenceSeconds, 0), usage[0].w / 1000, 1e-6);
note('market', 'hours kept by the market / imported', `${mkt.hours.length} hours in the market's records; ${usage[0].n} usage rows; not yet imported: ${mkt.hours.filter(h => h.hour > lastHourMs).length} hour(s) (billing imports hourly)`);
check('market', 'GMV all time (console = market records)', mkt.money.gmvUsd, mkt.hours.reduce((s, h) => s + h.usd, 0), 1e-6);
check('market', 'fee all time', mkt.money.feesUsd, mkt.hours.reduce((s, h) => s + h.feeUsd, 0), 1e-6);
check('market', 'seller net = GMV − fees', mkt.money.sellersNetUsd, mkt.money.gmvUsd - mkt.money.feesUsd, 1e-9);
check('market', 'receipts signed + unsigned = total', mkt.money.receipts.signed + mkt.money.receipts.unsigned, mkt.money.receipts.total);
check('market', 'sum of seller gross = GMV', mkt.money.sellers.reduce((s, x) => s + x.grossUsd, 0), mkt.money.gmvUsd, 1e-6);

// ---- Credits ledger: double entry ----
check('ledger', 'all balances sum to zero', ledger[0].total, 0);

// ---- Money: D1 against Stripe, both directions ----
const ok = charges.filter(c => c.state === 'succeeded'), okT = transfers.filter(t => t.state === 'succeeded');
check('money', 'console charged (¢) = D1', rec.pagewatt.chargedCents, ok.reduce((s, c) => s + c.cents, 0), 0);
check('money', 'console refunded (¢) = D1', rec.pagewatt.refundedCents, ok.reduce((s, c) => s + c.refunded, 0), 0);
check('money', 'console transferred (¢) = D1', rec.pagewatt.transferredCents, okT.reduce((s, t) => s + t.cents, 0), 0);
note('money', 'console reconcile', rec.ok ? 'ok, no problems' : rec.problems.join('; '));

const [pis, trs, refunds, customers, invoices] = await Promise.all([stripeAll('payment_intents'), stripeAll('transfers'), stripeAll('refunds'), stripeAll('customers'), stripeAll('invoices')]);
const gateCustomers = new Set(customers.filter(c => c.metadata?.pagewatt === 'gate').map(c => c.id));
const prodCustomers = new Set(owners.map(o => o.stripe_customer).filter(Boolean)), prodAccounts = new Set(owners.map(o => o.stripe_account).filter(Boolean)), prodOwners = new Set(owners.map(o => o.id));
const byPi = new Map(ok.map(c => [c.stripe_id, c]));
const succeededPis = pis.filter(p => p.status === 'succeeded');
const ours = succeededPis.filter(p => byPi.has(p.id));
const strays = succeededPis.filter(p => !byPi.has(p.id));
check('stripe', 'succeeded payments known to PageWatt (count)', ours.length, ok.length, 0);
check('stripe', 'amount received on those (¢)', ours.reduce((s, p) => s + p.amount_received, 0), ok.reduce((s, c) => s + c.cents, 0), 0);
// Explained: gate-test customers, gate probe invoices (a charge id production never had), Stripe's own Connect demo.
const prodChargeIds = new Set(charges.map(c => c.id));
// Customers whose invoices carry a PageWatt charge id production never had (the gate's probe invoices).
const probeCustomers = new Map(invoices.filter(i => i.metadata?.pagewatt_charge && !prodChargeIds.has(i.metadata.pagewatt_charge)).map(i => [i.customer, i.metadata.pagewatt_charge]));
const why = p => gateCustomers.has(p.customer) ? 'gate customer'
  : probeCustomers.has(p.customer) && !prodCustomers.has(p.customer) ? `gate probe (${probeCustomers.get(p.customer)})`
  : /^Test payment from a customer to your platform/.test(p.description ?? '') ? 'Stripe Connect demo' : null;
const strayProd = strays.filter(p => !why(p));
const tally = {}; for (const p of strays) { const w = why(p) ?? 'UNEXPLAINED'; tally[w] = (tally[w] ?? 0) + 1; }
note('stripe', 'unrecorded payments, by origin', JSON.stringify(tally));
check('stripe', `unrecorded payments not from the gate test (of ${strays.length})`, strayProd.length, 0, 0);
check('stripe', 'unrecorded payments charging a production customer', strays.filter(p => prodCustomers.has(p.customer)).length, 0, 0);
if (strayProd.length) note('stripe', 'not from the gate', strayProd.map(p => `${p.id} ${p.amount_received}¢ ${p.customer}`).join(' | '));
const refundOurs = refunds.filter(r => r.status === 'succeeded' && byPi.has(r.payment_intent));
check('stripe', 'refunds on PageWatt charges (¢)', refundOurs.reduce((s, r) => s + r.amount, 0), ok.reduce((s, c) => s + c.refunded, 0), 0);
const byTr = new Map(okT.map(t => [t.stripe_id, t]));
const trOurs = trs.filter(t => byTr.has(t.id)), trStray = trs.filter(t => !byTr.has(t.id));
check('stripe', 'transfers known to PageWatt (count)', trOurs.length, okT.length, 0);
check('stripe', 'transferred, net of reversals (¢)', trOurs.reduce((s, t) => s + t.amount - (t.amount_reversed ?? 0), 0), okT.reduce((s, t) => s + t.cents, 0), 0);
// A transfer is PageWatt production money only if its payee is a production owner (gate payees are throwaway ids).
const trWhy = t => t.metadata?.pagewatt_transfer ? (prodOwners.has(t.metadata.payee) ? null : 'gate payee') : t.source_transaction ? 'Stripe Connect demo' : null;
const trProd = trStray.filter(t => !trWhy(t));
const ttally = {}; for (const t of trStray) { const w = trWhy(t) ?? 'UNEXPLAINED'; ttally[w] = (ttally[w] ?? 0) + 1; }
note('stripe', 'unrecorded transfers, by origin', JSON.stringify(ttally));
check('stripe', `unrecorded transfers paying a production owner (of ${trStray.length})`, trProd.length, 0, 0);
check('money', 'charged ≤ usage (¢)', Math.min(ok.reduce((s, c) => s + c.cents, 0), usage[0].a / 1e7), ok.reduce((s, c) => s + c.cents, 0), 0);
note('money', 'admin money view', JSON.stringify(money.totals ?? money).slice(0, 300));


for (const r of rows) console.log(`${r.ok.padEnd(8)} ${r.area.padEnd(9)} ${r.what.padEnd(52)} ${String(r.console).padStart(14)}  ${String(r.independent).slice(0, 400)}`);
const bad = rows.filter(r => r.ok === 'MISMATCH');
console.log(bad.length ? `${bad.length} mismatch(es)` : `All ${rows.filter(r => r.ok === 'ok').length} checks match.`);
process.exitCode = bad.length ? 1 : 0;
