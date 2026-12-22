// The site side of the market (SPEC §3.3, §7.2): sell idle capacity, earnings and receipts, and
// speedrun bids on the site's own jobs. Data comes from GET /api/me/sites/:id/market.

import { term } from './glossary.ts';
import { perUnitFromHour, unitSeconds, workUnit, type JobSpec } from '@pagewatt/spec';
import type { Ui } from './buy.ts';

export interface Speedrun { id: string; job: string; state: string; usdPerHour: number; unit: string | null; usdPerUnit: number | null; budgetUsd: number; spentUsd: number; deadline: number | null; created: number }
interface Totals { referenceHours: number; usd: number; feeUsd: number; netUsd: number }
export interface SiteMarket {
  sell: { usdPerHour: number | null; auto?: boolean; maxUsdPerHour?: number | null; askUsdPerHour?: number | null };
  fee: number;
  lastUsdPerHour: number | null;
  markets: Array<{ market: string; model: string; task: string; unit: string; unitSeconds: number | null; bids: number }>;
  earnings: { today: Totals; week: Totals; all: Totals; pending: Totals };
  receipts: Array<{ receipt: { hour: number; market: string; bid: string; buyer: string; seller: string; work: number; amount: number; fee: number }; signature: string | null }>;
  speedruns: Speedrun[];
  limits: { speedrunOpenUsd: number; speedrunMaxUsd: number };
  settlement: 'direct' | 'stripe';
}

const usd = (n: number | null | undefined, digits = 2) => n === null || n === undefined ? '—'
  : `$${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: Math.max(digits, n !== 0 && Math.abs(n) < 0.01 ? 6 : 2) })}`;
const hours = (h: number) => h.toLocaleString('en-US', { maximumFractionDigits: h < 1 ? 4 : 2 });
const BID: Record<string, string> = { open: 'in the market', done: 'closed: no work left', spent: 'budget used up', expired: 'deadline passed', cancelled: 'cancelled' };

/** A market id (task@sha256) for people: the model's name when an open market knows it. */
function marketName(m: SiteMarket, id: string) {
  const known = m.markets.find(x => x.market === id);
  const [task, hash] = id.split('@');
  return known ? `${known.task} · ${known.model}` : `${task} · ${(hash ?? '').slice(0, 8)}`;
}

// ---- Sell idle capacity ----

export function sellCard(ui: Ui, m: SiteMarket): string {
  const { esc } = ui;
  const reserve = m.sell.usdPerHour;
  const perUnit = (hourly: number) => m.markets.filter(x => x.unitSeconds !== null)
    .map(x => `${usd(perUnitFromHour(hourly * 1e6, x.unitSeconds!), 4)} per ${esc(x.unit)} <span class="muted">(${esc(x.task)}, ${esc(x.model)})</span>`);
  const equivalents = reserve === null ? [] : perUnit(reserve);
  return `
    <div class="card">
      <h2>Sell idle capacity</h2>
      <p class="muted small">When your own jobs are done, readers who agreed can work on paying customers' jobs on public data.
      You earn the clearing price${m.fee ? ` minus the platform fee (${(m.fee * 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}%)` : ', paid to you directly by each buyer'}. Selling comes first;
      what no buyer takes goes to your choice above (bank or stop). Readers are told about it in the consent banner.</p>
      <p>${reserve === null ? '<span class="badge">not selling</span>' : m.sell.auto
        ? `<span class="badge ok">selling</span> at an automatic price${m.sell.askUsdPerHour != null ? ` (<b>${usd(m.sell.askUsdPerHour, 3)}</b> now)` : ''}, between <b>${usd(reserve, 2)}</b> and ${m.sell.maxUsdPerHour != null ? `<b>${usd(m.sell.maxUsdPerHour, 2)}</b>` : 'no maximum'} per ${term('reference-hour', 'reference hour')}`
        : `<span class="badge ok">selling</span> at <b>${usd(reserve, 2)}</b> or more per ${term('reference-hour', 'reference hour')}`}</p>
      ${equivalents.length ? `<p class="small muted">In the markets open now, that is:<br>${equivalents.join('<br>')}</p>` : ''}
      <p class="small">Last ${term('clearing-price', 'clearing price')}: ${m.lastUsdPerHour === null ? '<span class="muted">no trade yet since the market last started</span>'
        : `<b>${usd(m.lastUsdPerHour, 2)}</b> per reference hour`}</p>
      <form class="row" id="sell-form">
        <label>${m.sell.auto ? 'Minimum price' : 'Lowest price'} <input type="number" name="price" min="0.001" max="100" step="0.001" required value="${reserve ?? m.lastUsdPerHour ?? 0.04}" class="w-price"> USD per ${term('reference-hour', 'reference hour')}</label>
        <label class="small"><input type="checkbox" name="auto" ${m.sell.auto ? 'checked' : ''}> Automatic price</label>
        <label class="small">up to <input type="number" name="max" min="0.001" max="100" step="0.001" value="${m.sell.maxUsdPerHour ?? ''}" placeholder="no maximum" class="w-price"> USD</label>
        <button class="primary">${reserve === null ? 'Start selling' : 'Save'}</button>
        ${reserve === null ? '' : '<button type="button" class="danger" id="sell-stop">Stop selling</button>'}
      </form>
      <div id="sell-msg"></div>
      <p class="small muted">A reference hour is a standard unit of GPU work: what a typical laptop graphics chip does in an hour; faster devices do more in an hour.
      Your price is a floor: you are paid the clearing price, never less than it.
      With an automatic price, the price entered is a minimum and the site may also set a maximum. The price starts 5% below the recent market price
      and moves after each auction: up toward the best open bid when all the capacity offered was sold, and down toward the bids waiting below it when
      nothing was sold. It never leaves the range and is never above the best bid the site can serve.</p>
    </div>`;
}

// ---- Earnings ----

export function earningsCard(ui: Ui, m: SiteMarket): string {
  const { esc, when } = ui;
  const e = m.earnings;
  // Columns for the fee only where one was ever taken (none with direct payments).
  const fees = e.all.feeUsd > 0 || m.receipts.some(r => r.receipt.fee > 0);
  const head = fees ? '<th>Gross</th><th>Fee</th><th>Net</th>' : '<th>Earned</th>';
  const row = (label: string, t: Totals) => `<tr><td>${label}</td><td>${hours(t.referenceHours)} h</td>${fees ? `<td>${usd(t.usd)}</td><td>${usd(t.feeUsd)}</td>` : ''}<td><b>${usd(t.netUsd)}</b></td></tr>`;
  return `
    <div class="card">
      <h2>Earnings</h2>
      ${e.all.usd === 0 ? '<p class="muted small">Nothing sold yet.</p>' : `
      <table><tr><th></th><th>Work</th>${head}</tr>
        ${row('Today (UTC)', e.today)}${row('Last 7 days', e.week)}${row('All time', e.all)}</table>
      ${e.pending.usd > 0 ? `<p class="small muted">Includes ${usd(e.pending.usd)} from the last hour or so: its receipt is written about an hour after the hour ends.</p>` : ''}`}
      <p class="small"><b>Payment:</b> <span class="muted">${m.settlement === 'direct' ? 'buyers pay you directly. Your payment details and the amount each buyer owes are in <a href="/billing" data-nav>Billing</a>.'
        : 'set up in <a href="/billing" data-nav>Billing</a>: sent every Monday through Stripe for paid work past the dispute window.'}</span></p>
      <h2 style="margin-top:14px">Receipts</h2>
      <p class="small muted">One per hour and buyer, signed by PageWatt (Ed25519). Check them against the public key at
      <a href="https://api.pagewatt.com/v1/market/key" target="_blank" rel="noopener">api.pagewatt.com/v1/market/key</a>
      (<code>verifyReceipt</code> in <code>@pagewatt/spec</code>).
      ${m.receipts.length ? '<button id="receipts-download">Download as JSON</button>' : ''}</p>
      ${m.receipts.length ? `<table><tr><th>Hour</th><th>Market</th><th>Work</th>${head}<th>Signed</th></tr>
        ${m.receipts.map(({ receipt: r, signature }) => `<tr><td>${when(r.hour * 1000)}</td><td class="small">${esc(marketName(m, r.market))}</td>
          <td>${(r.work / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })} s</td>${fees ? `<td>${usd(r.amount / 1e9, 6)}</td><td>${usd(r.fee / 1e9, 6)}</td>` : ''}
          <td>${usd((r.amount - r.fee) / 1e9, 6)}</td><td>${signature ? 'yes' : '<span class="muted">soon</span>'}</td></tr>`).join('')}</table>`
        : '<p class="muted small">None yet.</p>'}
    </div>`;
}

export function bindSell(ui: Ui, site: string, m: SiteMarket, reload: () => void) {
  const msg = (html: string) => { const el = document.getElementById('sell-msg'); if (el) el.innerHTML = html; };
  const form = document.getElementById('sell-form') as HTMLFormElement | null;
  if (form) form.onsubmit = async e => {
    e.preventDefault();
    const price = Number((form.elements.namedItem('price') as HTMLInputElement).value);
    const auto = (form.elements.namedItem('auto') as HTMLInputElement).checked, maxText = (form.elements.namedItem('max') as HTMLInputElement).value;
    const maxUsdPerHour = auto && maxText ? Number(maxText) : null;
    if (maxUsdPerHour !== null && !(maxUsdPerHour > price)) { msg('<div class="error">The maximum must be above the minimum.</div>'); return; }
    try { await ui.api('PUT', `/me/sites/${site}/sell`, { usdPerHour: price, auto, maxUsdPerHour }); reload(); }
    catch (x) { msg(`<div class="error">${ui.esc((x as Error).message)}</div>`); }
  };
  const stop = document.getElementById('sell-stop');
  if (stop) stop.onclick = async () => {
    if (!confirm('Stop selling? Your readers will no longer process paying customers\' jobs. Existing earnings are not affected.')) return;
    try { await ui.api('PUT', `/me/sites/${site}/sell`, { usdPerHour: null }); reload(); }
    catch (x) { msg(`<div class="error">${ui.esc((x as Error).message)}</div>`); }
  };
  const dl = document.getElementById('receipts-download');
  if (dl) dl.onclick = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(m.receipts, null, 2)], { type: 'application/json' }));
    a.download = `pagewatt-receipts-${site}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
}

// ---- Speedrun bids (Workload table) ----

/** The progress line of a job's speed-up bid, if it has one. */
export function speedrunLine(ui: Ui, s: Speedrun | undefined): string {
  if (!s) return '';
  const unit = s.usdPerUnit !== null ? ` (${usd(s.usdPerUnit, 4)} per ${ui.esc(s.unit)})` : '';
  return `<div class="small">Speed-up: ${ui.esc(BID[s.state] ?? s.state)} · up to ${usd(s.usdPerHour)} per reference hour${unit}
    · ${usd(s.spentUsd)} of ${usd(s.budgetUsd)} spent${s.deadline && s.state === 'open' ? ` · until ${ui.when(s.deadline)}` : ''}</div>`;
}

/** The Speed up / Stop speed-up button of a job. */
export function speedrunAction(ui: Ui, job: { id: string; state: string }, s: Speedrun | undefined): string {
  if (s?.state === 'open') return `<button data-act="speedrun-cancel" data-job="${ui.esc(job.id)}">Stop speed-up</button>`;
  return job.state === 'active' ? `<button data-act="speedrun" data-job="${ui.esc(job.id)}" title="Pay other sites' idle readers to help with this job">Speed up</button>` : '';
}

/** Opens the speed-up form for a job in `where`. */
export async function speedrunForm(ui: Ui, where: HTMLElement, site: string, job: { id: string; name: string }, m: SiteMarket, reload: () => void) {
  const { esc } = ui;
  const spec = await ui.api<JobSpec>('GET', `/sites/${site}/jobs/${job.id}/spec`);
  const seconds = unitSeconds(spec), unit = workUnit(spec).marketUnitLabel;
  const room = Math.max(0, m.limits.speedrunMaxUsd - m.limits.speedrunOpenUsd);
  const last = m.lastUsdPerHour;
  const start = Math.max(last ?? 0, m.sell.usdPerHour ?? 0, 0.05);
  where.innerHTML = `
    <div class="notice">
      <p><b>Speed up ${esc(job.name)}</b></p>
      <p class="small">Other sites' idle readers who agreed to work for paying customers take part of this job, at the market's clearing
      price, up to your limit. You pay only for accepted work, never more than your budget. Your own readers keep working on it as before.</p>
      ${seconds === null ? '<div class="error">This job\'s model has no measured reference speed yet, so it can\'t be traded.</div>' : `
      <form id="speedrun-form">
        <div class="row">
          <label>Up to <input type="number" name="price" min="0.001" step="0.001" required value="${start}" class="w-price"></label>
          <select name="per"><option value="hour">USD per reference hour</option><option value="unit">USD per ${esc(unit)}</option></select> ${term('market-unit', 'units?')}
          <span class="small muted" id="speedrun-eq"></span>
        </div>
        <div class="row">
          <label>Budget <input type="number" name="budget" min="0.01" max="${room}" step="0.01" required value="${Math.min(5, room)}" class="w-budget"> USD</label>
          <label>Until <input type="date" name="deadline"> <span class="small muted">(optional)</span></label>
        </div>
        <div class="row"><button class="primary" ${room < 0.01 ? 'disabled' : ''}>Place the bid</button> <button type="button" id="speedrun-close">Close</button></div>
      </form>
      <p class="small muted">Last clearing price: ${last === null ? 'no trade yet since the market last started' : `${usd(last)} per reference hour (${usd(perUnitFromHour(last * 1e6, seconds), 4)} per ${esc(unit)})`}.
      ${m.settlement === 'direct' ? 'The work is paid directly to the sites that did it, from <a href="/billing" data-nav>Billing</a>.' : ''} Open speed-ups may total ${usd(m.limits.speedrunMaxUsd)} per site (${usd(room)} left).</p>
      <div id="speedrun-msg"></div>`}
    </div>`;
  document.getElementById('speedrun-close')?.addEventListener('click', () => { where.innerHTML = ''; });
  const form = document.getElementById('speedrun-form') as HTMLFormElement | null;
  if (!form || seconds === null) return;
  const field = (n: string) => form.elements.namedItem(n) as HTMLInputElement;
  const eq = () => {
    const p = Number(field('price').value), perUnit = field('per').value === 'unit';
    document.getElementById('speedrun-eq')!.textContent = !(p > 0) ? ''
      : perUnit ? `= ${usd(p * 3600 / seconds, 4)} per reference hour` : `= ${usd(perUnitFromHour(p * 1e6, seconds), 4)} per ${unit}`;
  };
  form.oninput = eq; eq();
  form.onsubmit = async e => {
    e.preventDefault();
    const p = Number(field('price').value), d = field('deadline').value;
    const body = {
      ...(field('per').value === 'unit' ? { usdPerUnit: p } : { usdPerHour: p }),
      budgetUsd: Number(field('budget').value),
      ...(d ? { deadline: new Date(`${d}T23:59:59`).toISOString() } : {})
    };
    try { await ui.api('POST', `/me/sites/${site}/jobs/${job.id}/speedrun`, body); reload(); }
    catch (x) { document.getElementById('speedrun-msg')!.innerHTML = `<div class="error">${esc((x as Error).message)}</div>`; }
  };
}
